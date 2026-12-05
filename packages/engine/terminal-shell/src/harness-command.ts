/**
 * `/harness` slash command shared between `goodvibes` (TUI) and
 * `goodvibes-agent` (Agent), built with `defineCommand`.
 *
 * Allows interactive users to discover installed vendor CLI harnesses
 * (`claude`, `codex`, `agy`, `opencode`, `claude-code-acp`) read-only, start
 * and attach to a ToS-safe hosted CLI harness session, send/steer prompts,
 * interrupt turns, stop sessions, and route Claude `canUseTool` / Codex
 * `requestApproval` / ACP `request_permission` requests interactively through
 * GoodVibes's active permission mode (`ask-me`, `jev-decides`, `yolo`, `plan`).
 */
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import {
  HostedHarnessManager,
  createHostedHarnessApprovalHandler,
  discoverHostedHarnesses,
  type HostedHarnessApprovalRequest,
  type HostedHarnessEvent,
  type HostedHarnessId,
  type HostedHarnessPermissionMode,
  type HostedHarnessSession,
} from '@goodvibes/engine/platform/platform/harnesses';
import type {
  PermissionCategory,
  PermissionManager,
  PermissionPromptRequest,
  PermissionRequestHandler,
} from '@goodvibes/engine/platform/platform/permissions';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils/native-error-summary';
import { defineCommand, type DescribedCommand } from './command-actions/index.js';
import type { ActionValues } from './command-actions/types.js';

export interface HarnessCommandContext {
  readonly workingDirectory?: string | undefined;
  readonly platform?: {
    readonly configManager?: Pick<ConfigManager, 'get'> | undefined;
    readonly permissionManager?: Pick<PermissionManager, 'getMode' | 'checkDetailed'> | undefined;
    readonly hostedHarnesses?: HostedHarnessManager | undefined;
  } | undefined;
  readonly requestPermission?: PermissionRequestHandler | undefined;
  readonly print: (text: string) => void;
  readonly renderRequest?: (() => void) | undefined;
}

const HARNESS_TERMINAL_ONLY = 'Interactive hosted CLI harness sessions stream output and tool approvals directly in the terminal.';

const HARNESS_CHOICES = [
  { value: 'claude-code', label: 'Claude Code (official Agent SDK)' },
  { value: 'codex', label: 'Codex CLI (codex app-server)' },
  { value: 'antigravity', label: 'Antigravity (agy acp)' },
  { value: 'opencode', label: 'OpenCode (opencode acp)' },
  { value: 'acp', label: 'Claude Code ACP bridge (claude-code-acp)' },
] as const;

function mapApprovalCategory(request: HostedHarnessApprovalRequest): PermissionCategory {
  switch (request.kind) {
    case 'command':
      return 'execute';
    case 'file-change':
      return 'write';
    case 'permissions':
      return 'execute';
    case 'tool':
    default:
      return 'write';
  }
}

function buildInteractivePermissionPrompt(request: HostedHarnessApprovalRequest): PermissionPromptRequest {
  const category = mapApprovalCategory(request);
  return {
    callId: request.requestId,
    tool: `${request.harnessId}:${request.toolName}`,
    args: {
      ...request.input,
      harness: request.harnessId,
      summary: request.summary,
    },
    category,
    workingDirectory: request.cwd,
    analysis: {
      classification: `hosted-harness:${request.kind}`,
      riskLevel: request.kind === 'command' || request.kind === 'permissions' ? 'high' : 'medium',
      summary: request.summary,
      reasons: [
        `Hosted ${request.harnessId} CLI requested ${request.toolName}.`,
        ...(request.reason ? [request.reason] : []),
      ],
      targetKind: request.kind === 'command' ? 'command' : request.kind === 'file-change' ? 'path' : 'generic',
      surface: request.kind === 'command' ? 'shell' : request.kind === 'file-change' ? 'filesystem' : 'generic',
      blastRadius: 'project',
    },
  };
}

function readConfiguredPermissionMode(
  ctx: HarnessCommandContext,
): HostedHarnessPermissionMode {
  const direct = ctx.platform?.permissionManager?.getMode();
  if (direct) return direct;
  const raw = ctx.platform?.configManager?.get('permissions.mode');
  if (
    raw === 'ask-me'
    || raw === 'jev-decides'
    || raw === 'yolo'
    || raw === 'plan'
    || raw === 'just-vibes'
  ) {
    return raw;
  }
  return 'ask-me';
}

function isHarnessId(value: string): value is HostedHarnessId {
  return value === 'claude-code'
    || value === 'codex'
    || value === 'antigravity'
    || value === 'opencode'
    || value === 'acp';
}

function resolveTargetSession(
  manager: HostedHarnessManager,
  explicitId: string,
  activeSessionId: string | null,
): HostedHarnessSession | null {
  if (explicitId) {
    return manager.get(explicitId);
  }
  if (activeSessionId) {
    const active = manager.get(activeSessionId);
    if (active) {
      const snap = active.snapshot();
      if (snap.state !== 'stopped' && snap.state !== 'failed') return active;
    }
  }
  const live = manager.list().filter((snap) => snap.state !== 'stopped' && snap.state !== 'failed');
  const latest = live[live.length - 1];
  return latest ? manager.get(latest.id) : null;
}

/**
 * Create the shared `/harness` slash command for `goodvibes` (TUI) and
 * `goodvibes-agent` (Agent).
 */
export function createHarnessCommand<Ctx extends HarnessCommandContext>(
  injectedManager?: HostedHarnessManager,
): DescribedCommand<Ctx> {
  let fallbackManager: HostedHarnessManager | null = injectedManager ?? null;
  let activeSessionId: string | null = null;

  const getManager = (ctx: Ctx): HostedHarnessManager => {
    if (injectedManager) return injectedManager;
    if (ctx.platform?.hostedHarnesses) return ctx.platform.hostedHarnesses;
    fallbackManager ??= new HostedHarnessManager();
    return fallbackManager;
  };

  const renderEvent = (ctx: Ctx, event: HostedHarnessEvent): void => {
    switch (event.type) {
      case 'tool.started':
        ctx.print(`[harness:${event.harnessId}] tool ${event.toolName}${event.summary ? `: ${event.summary}` : ''}`);
        ctx.renderRequest?.();
        break;
      case 'approval.requested':
        ctx.print(`[harness:${event.harnessId}] approval requested: ${event.request.summary}`);
        ctx.renderRequest?.();
        break;
      case 'rate.limited':
        ctx.print(`[harness:${event.harnessId}] rate limited: ${event.message}`);
        ctx.renderRequest?.();
        break;
      case 'session.error':
        ctx.print(`[harness:${event.harnessId}] error (${event.stage}): ${event.message}`);
        ctx.renderRequest?.();
        break;
      case 'turn.completed':
        if (event.output.trim()) {
          ctx.print(`[harness:${event.harnessId}]\n${event.output}`);
          ctx.renderRequest?.();
        }
        break;
      default:
        break;
    }
  };

  return defineCommand<Ctx>({
    name: 'harness',
    title: 'Hosted CLI harnesses',
    summary: 'Discover and host official Claude Code, Codex CLI, Antigravity, and OpenCode sessions interactively.',
    group: 'Agents and work',
    report: 'harness.list',
    leadingFlagsOnly: true,
    actions: [
      {
        id: 'harness.list',
        label: 'List installed CLI harnesses and active sessions',
        word: 'list',
        inputs: [],
        sentence: 'List locally installed vendor CLI harnesses and active hosted sessions.',
        done: 'Listed installed CLI harnesses and active sessions.',
        touches: 'reads',
        lasts: 'not-a-change',
        risk: 'none',
        readsOnlyThisMachine: true,
        operator: { terminalOnly: HARNESS_TERMINAL_ONLY },
        example: {},
        async run(_values: ActionValues, ctx: Ctx) {
          const manager = getManager(ctx);
          const discovered = manager.discover();
          const sessions = manager.list();
          const lines: string[] = ['Installed CLI harnesses (read-only discovery):'];
          if (discovered.length === 0) {
            lines.push('  (none found in PATH or standard install directories: claude, codex, agy, opencode)');
          } else {
            for (const entry of discovered) {
              const note = entry.setupNote ? ` — ${entry.setupNote}` : '';
              lines.push(`  ${entry.id.padEnd(13)} ${entry.title.padEnd(18)} [${entry.transport}]  ${entry.binaryPath}${note}`);
            }
          }
          lines.push('');
          lines.push(`Hosted harness sessions (${sessions.length}):`);
          if (sessions.length === 0) {
            lines.push('  (none running — start one with /harness start <claude-code|codex|antigravity|opencode>)');
          } else {
            for (const snap of sessions) {
              const activeMark = snap.id === activeSessionId ? '*' : ' ';
              const errNote = snap.error ? ` [error: ${snap.error.message}]` : '';
              lines.push(` ${activeMark} ${snap.id}  ${snap.harnessId.padEnd(12)} ${snap.state.padEnd(17)} turns=${snap.turnCount}${errNote}`);
            }
          }
          ctx.print(lines.join('\n'));
          ctx.renderRequest?.();
        },
      },
      {
        id: 'harness.start',
        label: 'Start a hosted CLI harness session',
        word: 'start',
        inputs: [
          {
            id: 'harness',
            label: 'Harness',
            help: 'Which installed vendor CLI harness to host.',
            kind: 'choice',
            required: true,
            choices: [...HARNESS_CHOICES],
            typed: { position: 1 },
          },
          {
            id: 'maxTurns',
            label: 'Turn cap',
            help: 'Optional maximum number of turns for this hosted session.',
            kind: 'text',
            required: { default: '', defaultMeans: 'the default turn cap' },
            freeTextReason: 'a positive integer turn limit for the hosted session',
            typed: { flag: '--max-turns' },
          },
          {
            id: 'prompt',
            label: 'Opening prompt',
            help: 'Optional initial prompt to send once the harness is ready.',
            kind: 'text',
            required: { default: '', defaultMeans: 'start idle and wait for /harness send' },
            freeTextReason: 'your opening prompt for the hosted CLI harness',
            typed: { flag: '--prompt', untilNextFlag: true },
          },
        ],
        sentence: 'Start an interactive {harness} hosted CLI harness session in this workspace {lasts}.',
        done: 'Started hosted {harness} session {lasts}.',
        touches: 'this-machine',
        lasts: 'session',
        risk: 'none',
        operator: { terminalOnly: HARNESS_TERMINAL_ONLY },
        example: { harness: 'codex' },
        async run(values: ActionValues, ctx: Ctx) {
          const rawHarness = String(values['harness'] ?? '').trim().toLowerCase();
          if (!isHarnessId(rawHarness)) {
            ctx.print(`Unknown harness "${rawHarness}". Choose one of: claude-code, codex, antigravity, opencode, acp.`);
            ctx.renderRequest?.();
            return;
          }
          const rawMaxTurns = String(values['maxTurns'] ?? '').trim();
          const parsedMaxTurns = rawMaxTurns ? Number.parseInt(rawMaxTurns, 10) : undefined;
          if (rawMaxTurns && (!Number.isFinite(parsedMaxTurns) || (parsedMaxTurns ?? 0) < 1)) {
            ctx.print(`Invalid --max-turns value "${rawMaxTurns}". Provide a positive integer.`);
            ctx.renderRequest?.();
            return;
          }
          const openingPrompt = String(values['prompt'] ?? '').trim();
          const cwd = ctx.workingDirectory ?? process.cwd();
          const manager = getManager(ctx);
          const permManager = ctx.platform?.permissionManager;
          const activeMode: HostedHarnessPermissionMode = readConfiguredPermissionMode(ctx);

          const approvalHandler = createHostedHarnessApprovalHandler({
            mode: 'interactive',
            getPermissionMode: () => readConfiguredPermissionMode(ctx),
            ...(permManager
              ? {
                  evaluateAutonomous: async (request) => {
                    const result = await permManager.checkDetailed(
                      request.toolName,
                      { ...request.input, harnessId: request.harnessId, summary: request.summary },
                    );
                    const detail = result.detail ?? result.userReason ?? result.analysis.summary;
                    if (result.approved) {
                      return { action: 'allow', ...(detail !== undefined ? { reason: detail } : {}) };
                    }
                    if (result.sourceLayer === 'user_prompt' || result.reasonCode === 'jev_defer') {
                      return { action: 'ask', ...(detail !== undefined ? { reason: detail } : {}) };
                    }
                    return { action: 'deny', reason: detail ?? 'Refused by GoodVibes permission policy.' };
                  },
                }
              : {}),
            ...(ctx.requestPermission
              ? {
                  askUser: async (request, signal) => {
                    const decision = await ctx.requestPermission!(
                      buildInteractivePermissionPrompt(request),
                      { signal },
                    );
                    return {
                      approved: decision.approved,
                      scope: decision.remember ? 'session' : 'once',
                      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
                    };
                  },
                }
              : {}),
          });

          try {
            const session = await manager.start({
              harness: rawHarness,
              cwd,
              approvalMode: 'interactive',
              permissionMode: activeMode,
              approvalHandler,
              ...(parsedMaxTurns !== undefined ? { maxTurns: parsedMaxTurns } : {}),
              onEvent: (event) => renderEvent(ctx, event),
            });
            activeSessionId = session.id;
            const snap = session.snapshot();
            ctx.print(
              `Started hosted ${snap.harnessId} session ${snap.id} (${snap.transport}, mode=${activeMode}, binary=${snap.binaryPath}).`,
            );
            ctx.renderRequest?.();
            if (openingPrompt) {
              const result = await session.prompt(openingPrompt);
              if (!result.output.trim()) {
                ctx.print(`[harness:${snap.harnessId}] turn completed (${result.stopReason ?? 'done'}).`);
                ctx.renderRequest?.();
              }
            }
          } catch (error) {
            ctx.print(`Could not start ${rawHarness} harness: ${summarizeError(error)}`);
            ctx.renderRequest?.();
          }
        },
      },
      {
        id: 'harness.send',
        label: 'Send a prompt to a hosted harness',
        word: 'send',
        inputs: [
          {
            id: 'session',
            label: 'Session id',
            help: 'Optional hosted harness session id (defaults to the active session).',
            kind: 'text',
            required: { default: '', defaultMeans: 'the active hosted harness session' },
            freeTextReason: 'a hosted harness session id',
            typed: { flag: '--session' },
          },
          {
            id: 'message',
            label: 'Prompt',
            help: 'The prompt or steering instruction to send to the hosted harness.',
            kind: 'text',
            required: true,
            freeTextReason: 'your prompt or steering instruction for the hosted CLI harness',
            typed: { tail: true },
          },
        ],
        sentence: 'Send "{message}" to the hosted CLI harness session {lasts}.',
        done: 'Sent prompt to hosted CLI harness {lasts}.',
        touches: 'this-machine',
        lasts: 'session',
        risk: 'none',
        operator: { terminalOnly: HARNESS_TERMINAL_ONLY },
        example: { message: 'Summarize the repository layout' },
        async run(values: ActionValues, ctx: Ctx) {
          const manager = getManager(ctx);
          const sessionId = String(values['session'] ?? '').trim();
          const message = String(values['message'] ?? '').trim();
          const target = resolveTargetSession(manager, sessionId, activeSessionId);
          if (!target) {
            ctx.print('No live hosted harness session. Start one with /harness start <claude-code|codex|antigravity|opencode>.');
            ctx.renderRequest?.();
            return;
          }
          activeSessionId = target.id;
          try {
            const result = await target.prompt(message);
            if (!result.output.trim()) {
              ctx.print(`[harness:${target.harnessId}] turn completed (${result.stopReason ?? 'done'}).`);
              ctx.renderRequest?.();
            }
          } catch (error) {
            ctx.print(`Hosted harness prompt failed: ${summarizeError(error)}`);
            ctx.renderRequest?.();
          }
        },
      },
      {
        id: 'harness.interrupt',
        label: 'Interrupt the active hosted harness turn',
        word: 'interrupt',
        inputs: [
          {
            id: 'session',
            label: 'Session id',
            help: 'Optional hosted harness session id (defaults to the active session).',
            kind: 'text',
            required: { default: '', defaultMeans: 'the active hosted harness session' },
            freeTextReason: 'a hosted harness session id',
            typed: { flag: '--session' },
          },
        ],
        sentence: 'Interrupt the active turn on the hosted CLI harness session {lasts}.',
        done: 'Interrupted hosted CLI harness turn {lasts}.',
        touches: 'this-machine',
        lasts: 'session',
        risk: 'none',
        operator: { terminalOnly: HARNESS_TERMINAL_ONLY },
        example: {},
        async run(values: ActionValues, ctx: Ctx) {
          const manager = getManager(ctx);
          const sessionId = String(values['session'] ?? '').trim();
          const target = resolveTargetSession(manager, sessionId, activeSessionId);
          if (!target) {
            ctx.print('No live hosted harness session to interrupt.');
            ctx.renderRequest?.();
            return;
          }
          const ok = await target.interrupt();
          ctx.print(ok ? `Interrupted turn on ${target.id}.` : `No active turn was running on ${target.id}.`);
          ctx.renderRequest?.();
        },
      },
      {
        id: 'harness.stop',
        label: 'Stop a hosted CLI harness session',
        word: 'stop',
        inputs: [
          {
            id: 'session',
            label: 'Session id',
            help: 'Optional hosted harness session id, or "all" to stop every session.',
            kind: 'text',
            required: { default: '', defaultMeans: 'the active hosted harness session' },
            freeTextReason: 'a hosted harness session id, or all',
            typed: { flag: '--session' },
          },
        ],
        sentence: 'Stop the hosted CLI harness session and terminate its subprocess {lasts}.',
        done: 'Stopped hosted CLI harness session {lasts}.',
        touches: 'this-machine',
        lasts: 'session',
        risk: 'none',
        operator: { terminalOnly: HARNESS_TERMINAL_ONLY },
        example: {},
        async run(values: ActionValues, ctx: Ctx) {
          const manager = getManager(ctx);
          const sessionId = String(values['session'] ?? '').trim();
          if (sessionId.toLowerCase() === 'all') {
            await manager.stopAll();
            activeSessionId = null;
            ctx.print('Stopped all hosted CLI harness sessions.');
            ctx.renderRequest?.();
            return;
          }
          const target = resolveTargetSession(manager, sessionId, activeSessionId);
          if (!target) {
            ctx.print('No live hosted harness session to stop.');
            ctx.renderRequest?.();
            return;
          }
          await manager.stop(target.id);
          if (activeSessionId === target.id) {
            activeSessionId = null;
          }
          ctx.print(`Stopped hosted CLI harness session ${target.id}.`);
          ctx.renderRequest?.();
        },
      },
    ],
  });
}

export { discoverHostedHarnesses };
