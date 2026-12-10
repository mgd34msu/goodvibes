/**
 * harness-agent-runner.ts
 *
 * Executes a spawned GoodVibes `AgentRecord` (contract unit, planner, or
 * delegated fleet subagent) directly on a locally installed hosted CLI harness
 * (`claude-code`, `codex`, `antigravity`, `opencode`, `acp`) via
 * `HostedHarnessManager`.
 *
 * - Honors `record.harness`, then `agents.harness` (`'inherit'` follows
 *   `provider.harness`), falling back to `'native'`.
 * - Runs inside `record.workingDirectory` (which is already the isolated git
 *   worktree when launched by `OrchestrationEngine`).
 * - Composes read-only / tool-scope policy checks AHEAD of `HostedHarnessManager`'s
 *   `defaultApprovalRouter` (never bypassing `PermissionManager`, `never-run`,
 *   or `acpKind`).
 * - Streams live progress, tool activity (`AGENT_AWAITING_TOOL`), conversation
 *   snapshots, usage, cooperative cancellation, deduplicated steers, `resumeSteer`
 *   wakes, and contract verification nudges (`COMMUNICATION_CONSUMED`) on the
 *   live hosted CLI session.
 */
import type { ConfigManager } from '../config/manager.js';
import type { AgentWorkerHarnessSetting } from '../config/schema-domain-features.js';
import { ConversationManager } from '../core/conversation.js';
import { effectiveApprovalKind } from '../harnesses/approval-router.js';
import {
  HOSTED_HARNESS_SELECTION_IDS,
  assertProviderCompatibleWithHarness,
  canonicalizeHarnessProviderId,
  resolveHarnessForProvider,
  type HostedHarnessApprovalRequest,
  type HostedHarnessEvent,
  type HostedHarnessId,
  type HostedHarnessManager,
  type HostedHarnessPermissionMode,
  type HostedHarnessSelectionId,
  type HostedHarnessSession,
  type ProviderHarnessRoutingMap,
} from '../harnesses/index.js';
import { splitModelRegistryKey } from '../providers/registry-helpers.js';
import { emitAgentAwaitingTool, emitCommunicationConsumed } from '../runtime/emitters/index.js';
import { moveAgentRun, type AgentRecord } from '../tools/agent/record.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import type { AgentMessage } from './message-bus-core.js';
import type { AgentOrchestratorRunContext } from './orchestrator-run-context.js';
import { holdContractCompletion, reportContractTurnEnd } from './orchestrator-runner-contract.js';
import { finishCancelledRun } from './orchestrator-runner-finish.js';
import { setAgentProgress } from './orchestrator-utils.js';
import { formatTurnLimitError, resolveTurnBudget, TURN_BUDGET_EXHAUSTED } from './turn-budget.js';

const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'delete',
  'patch',
  'notebook_edit',
  'multi_edit',
  'precision_write',
  'precision_edit',
]);

const EXEC_TOOL_NAMES: ReadonlySet<string> = new Set([
  'exec',
  'repl',
  'bash',
  'shell',
  'precision_exec',
]);

/** Generous per-prompt turn cap for hosted CLI fleet workers when `agents.maxTurns` is 0 (unlimited). */
const DEFAULT_HOSTED_FLEET_MAX_TURNS = 200;

/** Cap the contract correction/steer follow-up loop so a stuck check cannot loop forever. */
const MAX_HOSTED_FOLLOWUP_ROUNDS = 12;

/** Strictly local read-only tool names (explicitly excludes network fetch / mutation tools). */
const STRICT_READ_ONLY_HARNESS_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view_file',
  'glob',
  'grep',
  'find',
  'find_by_name',
  'ls',
  'list_dir',
  'search',
  'grep_search',
]);

const HARNESS_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'read_file',
  'view_file',
]);

const HARNESS_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'multiedit',
  'multi_edit',
  'write_file',
  'filechange',
  'file_change',
  'patch',
  'apply_patch',
  'notebook_edit',
  'notebookedit',
]);

function isHostedHarnessSelection(value: unknown): value is HostedHarnessSelectionId {
  return typeof value === 'string' && (HOSTED_HARNESS_SELECTION_IDS as readonly string[]).includes(value);
}

/**
 * Resolve which execution harness should run `record`:
 * 1. Explicit `record.harness` override (validated for cross-provider safety)
 * 2. Per-provider routing map `provider.harnesses[provider]` (concurrent multi-harness)
 * 3. Legacy `agents.harness` / `provider.harness` ONLY when compatible with `record`'s provider
 * 4. `'native'` (GoodVibes Native)
 */
export function resolveWorkerHarness(
  record: Pick<AgentRecord, 'harness' | 'provider' | 'model'>,
  configManager?: Pick<ConfigManager, 'get'> | null,
): HostedHarnessSelectionId {
  const explicitHarness = record.harness && isHostedHarnessSelection(record.harness)
    ? record.harness
    : undefined;
  const providerHarnesses = configManager?.get('provider.harnesses') as ProviderHarnessRoutingMap | undefined;
  const legacyAgentsHarness = configManager?.get('agents.harness') as AgentWorkerHarnessSetting | undefined;
  const legacySessionHarness = configManager?.get('provider.harness') as string | undefined;

  return resolveHarnessForProvider({
    ...(record.provider !== undefined ? { provider: record.provider } : {}),
    ...(record.model !== undefined ? { model: record.model } : {}),
    ...(explicitHarness !== undefined ? { explicitHarness } : {}),
    ...(providerHarnesses !== undefined ? { providerHarnesses } : {}),
    ...(legacyAgentsHarness !== undefined ? { legacyAgentsHarness } : {}),
    ...(legacySessionHarness !== undefined ? { legacySessionHarness } : {}),
  });
}

/** True when `record.tools` grants no write or shell-execution capability (fail-closed on empty tools). */
export function isReadOnlyAgentRecord(record: Pick<AgentRecord, 'tools' | 'contractRole'>): boolean {
  if (record.contractRole === 'planner') return true;
  if (record.tools.length === 0) return true;
  return !record.tools.some((tool) => WRITE_TOOL_NAMES.has(tool) || EXEC_TOOL_NAMES.has(tool));
}

function recordAllowsExec(record: Pick<AgentRecord, 'tools' | 'contractRole'>): boolean {
  if (record.contractRole === 'planner') return false;
  return record.tools.some((tool) => EXEC_TOOL_NAMES.has(tool));
}

function recordAllowsWrite(record: Pick<AgentRecord, 'tools' | 'contractRole'>): boolean {
  if (record.contractRole === 'planner') return false;
  return record.tools.some((tool) => WRITE_TOOL_NAMES.has(tool) || EXEC_TOOL_NAMES.has(tool));
}

const SAFE_HOSTED_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

/**
 * Resolve a model id to pass to a hosted CLI harness, or `undefined` to let
 * the CLI use its own configured subscription default model.
 *
 * Prevents forwarding foreign-provider models, conflicting provider/model
 * pairs, CLI flags (`--bare`, etc.), gateway/cloud-delimited model IDs
 * (`/` or `@` syntax, e.g. `openrouter:openai/gpt-5-codex` or Vertex `@` dates),
 * or synthetic `'default'` placeholders to vendor CLIs.
 */
export function resolveModelForHostedHarness(
  harnessId: HostedHarnessId,
  record: Pick<AgentRecord, 'model' | 'provider'>,
): string | undefined {
  const rawModel = record.model?.trim();
  if (!rawModel) return undefined;
  const separatorIndex = rawModel.indexOf(':');
  const parsed = separatorIndex > 0 && separatorIndex < rawModel.length - 1
    ? splitModelRegistryKey(rawModel)
    : { providerId: undefined, resolvedModelId: rawModel };
  const explicitProvider = canonicalizeHarnessProviderId(record.provider);
  const prefixProvider = canonicalizeHarnessProviderId(parsed.providerId);
  // Never forward a model when explicit provider and model prefix disagree.
  if (explicitProvider && prefixProvider && explicitProvider !== prefixProvider) {
    return undefined;
  }
  const providerId = explicitProvider ?? prefixProvider;
  const bareModel = parsed.resolvedModelId.trim();
  if (!bareModel) return undefined;
  const lowerBare = bareModel.toLowerCase();
  if (
    lowerBare === 'default'
    || bareModel.includes('/')
    || bareModel.includes('@')
    || !SAFE_HOSTED_MODEL_ID_RE.test(bareModel)
  ) {
    return undefined;
  }

  switch (harnessId) {
    case 'claude-code':
      if (
        (!providerId || providerId === 'anthropic')
        && /^(?:claude|sonnet|opus|haiku)(?:[-._]|$)/i.test(lowerBare)
      ) {
        return bareModel;
      }
      return undefined;
    case 'codex':
      if (
        (!providerId || providerId === 'openai')
        && (/^(?:gpt-|o[1-9](?:[-._]|$)|chatgpt-)/i.test(lowerBare) || lowerBare.includes('codex'))
      ) {
        return bareModel;
      }
      return undefined;
    case 'antigravity':
      if (
        (!providerId || providerId === 'google')
        && /^gemini(?:[-._]|$)/i.test(lowerBare)
      ) {
        return bareModel;
      }
      return undefined;
    case 'muse':
      if (
        (!providerId || providerId === 'meta')
        && /^muse(?:[-._]|$)/i.test(lowerBare)
      ) {
        return bareModel;
      }
      return undefined;
    case 'opencode':
    case 'acp':
      return undefined;
  }
}

/** Build the complete worker prompt handed to a hosted CLI harness. */
export function buildHostedWorkerPrompt(
  record: AgentRecord,
  resumeSteer?: AgentRecord['resumeSteer'],
): string {
  const sections: string[] = [];

  if (record.systemPromptAddendum && record.systemPromptAddendum.trim().length > 0) {
    sections.push(record.systemPromptAddendum.trim());
  }

  sections.push(record.task.trim());

  if (record.context && record.context.trim().length > 0) {
    sections.push(`## Context\n${record.context.trim()}`);
  }
  if (record.successCriteria && record.successCriteria.length > 0) {
    sections.push(
      `## Success Criteria\n${record.successCriteria.map((criterion) => `- ${criterion}`).join('\n')}`,
    );
  }
  if (record.requiredEvidence && record.requiredEvidence.length > 0) {
    sections.push(
      `## Required Evidence\n${record.requiredEvidence.map((item) => `- ${item}`).join('\n')}`,
    );
  }
  if (record.writeScope && record.writeScope.length > 0) {
    sections.push(
      `## Write Scope\nLimit edits to these paths:\n${record.writeScope.map((scope) => `- ${scope}`).join('\n')}`,
    );
  }
  if (isReadOnlyAgentRecord(record)) {
    sections.push('## Read-Only Constraint\nThis worker is strictly read-only. Do not modify files or execute mutating shell commands.');
  }
  if (resumeSteer) {
    if (resumeSteer.priorSummary && resumeSteer.priorSummary.trim().length > 0) {
      sections.push(`## Prior Run Summary\n${resumeSteer.priorSummary.trim()}`);
    }
    if (resumeSteer.steer && resumeSteer.steer.trim().length > 0) {
      sections.push(`## Updated Direction\n${resumeSteer.steer.trim()}`);
    }
  }

  return sections.join('\n\n');
}

/**
 * Build a hard policy-deny check composed ahead of `HostedHarnessManager`'s
 * `defaultApprovalRouter` so read-only and tool-scoped workers cannot exceed
 * their capability ceiling (respecting authoritative `request.acpKind`) while
 * EVERY allowed tool still passes through GoodVibes's `PermissionManager` and
 * `never-run` checks.
 */
function createWorkerCapabilityPolicyDeny(
  record: Pick<AgentRecord, 'tools' | 'contractRole'>,
): ((request: HostedHarnessApprovalRequest) => string | undefined) | undefined {
  const readOnly = isReadOnlyAgentRecord(record);
  const allowExec = recordAllowsExec(record);
  const allowWrite = recordAllowsWrite(record);
  if (!readOnly && allowExec && allowWrite) {
    return undefined;
  }

  return (request: HostedHarnessApprovalRequest): string | undefined => {
    const kind = effectiveApprovalKind(request);
    if (readOnly) {
      if (kind === 'command' || kind === 'file-change' || kind === 'permissions') {
        return `Read-only agent cannot perform ${kind} (${request.toolName}).`;
      }
      const normalizedTool = request.toolName.trim().toLowerCase();
      if (!STRICT_READ_ONLY_HARNESS_TOOLS.has(normalizedTool)) {
        return `Read-only agent cannot invoke non-read tool (${request.toolName}).`;
      }
      return undefined;
    }
    if (!allowExec && (kind === 'command' || kind === 'permissions')) {
      return `Worker tool ceiling does not permit shell execution (${request.toolName}).`;
    }
    if (!allowWrite && kind === 'file-change') {
      return `Worker tool ceiling does not permit file edits (${request.toolName}).`;
    }
    return undefined;
  };
}

function resolveWorkerPermissionMode(
  record: AgentRecord,
  configManager?: Pick<ConfigManager, 'get'> | null,
): HostedHarnessPermissionMode {
  if (isReadOnlyAgentRecord(record)) {
    return 'plan';
  }
  const configured = configManager?.get('permissions.mode');
  if (
    configured === 'ask-me'
    || configured === 'jev-decides'
    || configured === 'yolo'
    || configured === 'plan'
    || configured === 'just-vibes'
  ) {
    return configured;
  }
  return 'jev-decides';
}

function takePendingSteers(
  context: AgentOrchestratorRunContext,
  record: AgentRecord,
  injectedMessageIds: Set<string>,
): { readonly messages: AgentMessage[]; readonly promptText: string } | null {
  const pending = context.messageBus
    .getMessages(record.id)
    .filter((msg) => msg.from !== record.id && !injectedMessageIds.has(msg.id));
  if (pending.length === 0) return null;

  const taken: AgentMessage[] = [];
  const texts: string[] = [];
  for (const msg of pending) {
    injectedMessageIds.add(msg.id);
    context.messageBus.markTaken?.(msg.id, msg);
    taken.push(msg);
    const body = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (body.length > 0) {
      texts.push(body);
    }
  }
  if (texts.length === 0) {
    for (const msg of taken) {
      context.messageBus.markDelivered?.(record.id, msg.id);
    }
    return null;
  }
  return { messages: taken, promptText: texts.join('\n\n') };
}

function isRunCancelled(aborted: boolean, record: AgentRecord, signal: AbortSignal | undefined): boolean {
  return aborted || (record as { status: string }).status === 'cancelled' || signal?.aborted === true;
}

/**
 * Execute `record` on a hosted CLI harness (`claude-code`, `codex`,
 * `antigravity`, `opencode`, `acp`) via `HostedHarnessManager`.
 */
export async function runHostedHarnessAgentTask(
  context: AgentOrchestratorRunContext,
  record: AgentRecord,
  harnessId: HostedHarnessId,
  hostedHarnesses: HostedHarnessManager,
): Promise<void> {
  // Enforce hard cross-provider compatibility BEFORE transitioning record status to 'running'.
  assertProviderCompatibleWithHarness(harnessId, record.provider, record.model);

  const signal = context.getCancellationSignal?.(record.id);

  // Already cancelled before start (mirroring orchestrator-runner.ts): do not double-emit AGENT_CANCELLED.
  if (record.status !== 'running' && !moveAgentRun(record, 'running')) {
    return;
  }

  // Consume wake steer once at run start.
  const resumeSteer = record.resumeSteer;
  record.resumeSteer = undefined;

  // Stamp the actual execution harness and compatible model on the record so
  // Fleet / ps / TUI / WebUI accurately report what ran this worker.
  const harnessModel = resolveModelForHostedHarness(harnessId, record);
  record.harness = harnessId;
  record.provider = harnessId;
  record.model = harnessModel;

  setAgentProgress(record, `Starting ${harnessId}…`, 'operator');
  context.emitAgentStarted(record.id);
  context.emitAgentProgress(record.id, record.progress ?? '', 'operator');

  const conversation = new ConversationManager();
  context.registerConversationSource?.(
    record.id,
    (last) => (last === undefined ? conversation.getMessageSnapshot() : conversation.getRecentMessageSnapshot(last)),
  );

  const permissionMode = resolveWorkerPermissionMode(record, context.configManager);
  const capabilityPolicyDeny = createWorkerCapabilityPolicyDeny(record);
  const configuredMaxTurns = context.configManager?.get('agents.maxTurns') as number | undefined;
  const configuredMaxTurnsCap = context.configManager?.get('agents.maxTurnsCap') as number | undefined;
  const resolvedBudget = resolveTurnBudget({
    configDefault: typeof configuredMaxTurns === 'number' ? configuredMaxTurns : 0,
    policyCap: typeof configuredMaxTurnsCap === 'number' ? configuredMaxTurnsCap : 0,
    spawnOverride: record.maxTurns,
  });
  const maxTurns = resolvedBudget.limit > 0 ? resolvedBudget.limit : DEFAULT_HOSTED_FLEET_MAX_TURNS;

  const initialPrompt = buildHostedWorkerPrompt(record, resumeSteer);
  let session: HostedHarnessSession | null = null;
  let sessionStopped = false;
  let unsubscribeEvents: (() => void) | null = null;
  let aborted = signal?.aborted === true;

  const stopSessionOnce = async (): Promise<void> => {
    if (sessionStopped || !session) return;
    sessionStopped = true;
    const sid = session.id;
    await hostedHarnesses.stop(sid).catch(() => {});
  };

  const onAbort = (): void => {
    aborted = true;
    if (session) {
      // Escalate directly to stop() on cancellation so hung CLI children terminate promptly.
      void stopSessionOnce();
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const usage = record.usage ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    llmCallCount: 0,
    turnCount: 0,
    reasoningSummaryCount: 0,
  };
  record.usage = usage;

  let roundNumber = 0;
  let lastOutput = '';
  let inFlightBusSteers: AgentMessage[] = [];

  try {
    if (isRunCancelled(aborted, record, signal)) {
      await finishCancelledRun(context, record, null, new Set(), 0);
      return;
    }

    session = await hostedHarnesses.start({
      harness: harnessId,
      cwd: context.workingDirectory,
      title: `${record.template} (${record.id})`,
      approvalMode: 'autonomous',
      permissionMode,
      maxTurns,
      skipFleetAdmission: true,
      ownerAgentId: record.id,
      ...(harnessModel !== undefined ? { model: harnessModel } : {}),
      ...(capabilityPolicyDeny !== undefined ? { checkPolicyDeny: capabilityPolicyDeny } : {}),
    });

    if (isRunCancelled(aborted, record, signal)) {
      await stopSessionOnce();
      await finishCancelledRun(context, record, null, new Set(), 0);
      return;
    }

    const executedToolsThisRound: Array<{
      readonly name: string;
      readonly summary: string;
      readonly ok: boolean;
    }> = [];

    unsubscribeEvents = session.subscribe((event: HostedHarnessEvent) => {
      switch (event.type) {
        case 'tool.started': {
          record.toolCallCount += 1;
          const callId = event.toolCallId ?? `harness-tool-${record.toolCallCount}`;
          record.activeCall = {
            id: callId,
            name: event.toolName,
            arguments: event.summary ? { summary: event.summary } : {},
          };
          if (context.runtimeBus) {
            emitAgentAwaitingTool(context.runtimeBus, context.emitterContext(record.id), {
              agentId: record.id,
              callId,
              tool: event.toolName,
            });
          }
          const label = event.summary ? `${event.toolName}: ${event.summary.slice(0, 120)}` : event.toolName;
          setAgentProgress(record, `${harnessId} · ${label}`, 'operator');
          context.emitAgentProgress(record.id, record.progress ?? '', 'operator');
          break;
        }
        case 'tool.completed': {
          if (!event.toolCallId || record.activeCall?.id === event.toolCallId) {
            record.activeCall = undefined;
          }
          executedToolsThisRound.push({
            name: event.toolName,
            summary: event.summary ?? '',
            ok: event.ok,
          });
          const lower = event.toolName.toLowerCase();
          if (event.ok) {
            if (HARNESS_READ_TOOL_NAMES.has(lower)) {
              record.filesRead = (record.filesRead ?? 0) + 1;
            } else if (HARNESS_WRITE_TOOL_NAMES.has(lower)) {
              record.filesChanged = (record.filesChanged ?? 0) + 1;
            }
          }
          context.onToolExecuted?.(
            `${harnessId}:${event.toolName}`,
            event.summary ? { summary: event.summary } : {},
            event.ok,
          );
          break;
        }
        case 'text.delta': {
          const tail = event.text.trim().slice(-140);
          if (tail.length > 0) {
            setAgentProgress(record, `${harnessId} · ${tail}`, 'operator');
            context.emitAgentProgress(record.id, record.progress ?? '', 'operator');
          }
          break;
        }
        case 'usage.updated': {
          if (typeof event.inputTokens === 'number') usage.inputTokens += event.inputTokens;
          if (typeof event.outputTokens === 'number') usage.outputTokens += event.outputTokens;
          if (typeof event.cacheReadTokens === 'number') usage.cacheReadTokens += event.cacheReadTokens;
          break;
        }
        default:
          break;
      }
    });

    const injectedMessageIds = new Set<string>();
    const nudgeIdsAwaitingTurn: string[] = [];
    let nextPrompt: string | null = initialPrompt;
    let budgetExhausted = false;

    while (nextPrompt !== null) {
      if (isRunCancelled(aborted, record, signal)) {
        await stopSessionOnce();
        await finishCancelledRun(context, record, null, new Set(), roundNumber);
        return;
      }

      roundNumber += 1;
      executedToolsThisRound.length = 0;
      conversation.addUserMessage(nextPrompt);
      setAgentProgress(record, `Turn ${roundNumber} · Running on ${harnessId}…`, 'operator');
      context.emitAgentProgress(record.id, record.progress ?? '', 'operator');

      const result = await session.prompt(nextPrompt);
      record.activeCall = undefined;
      usage.llmCallCount += 1;
      usage.turnCount += 1;

      // Confirm bus steers & contract nudges were actually consumed once prompt() settled.
      if (inFlightBusSteers.length > 0) {
        const delivered = inFlightBusSteers;
        inFlightBusSteers = [];
        for (const msg of delivered) {
          context.messageBus.markDelivered?.(record.id, msg.id);
          if (context.runtimeBus) {
            emitCommunicationConsumed(context.runtimeBus, context.emitterContext(record.id), {
              messageId: msg.id,
              agentId: record.id,
              turn: roundNumber,
            });
          }
        }
      }
      if (nudgeIdsAwaitingTurn.length > 0) {
        for (const nudgeId of nudgeIdsAwaitingTurn.splice(0)) {
          context.messageBus.markDelivered?.(record.id, nudgeId);
          if (context.runtimeBus) {
            emitCommunicationConsumed(context.runtimeBus, context.emitterContext(record.id), {
              messageId: nudgeId,
              agentId: record.id,
              turn: roundNumber,
            });
          }
        }
      }

      if (isRunCancelled(aborted, record, signal)) {
        await stopSessionOnce();
        await finishCancelledRun(context, record, null, new Set(), roundNumber);
        return;
      }

      const output = result.output ?? '';
      lastOutput = output;
      if (output.length > 0) {
        conversation.addAssistantMessage(output);
      }

      reportContractTurnEnd(
        context,
        record,
        roundNumber,
        {
          content: output,
          toolCalls: executedToolsThisRound.map((tool, index) => ({
            id: `harness-${roundNumber}-${index}`,
            name: tool.name,
            arguments: tool.summary ? { summary: tool.summary } : {},
          })),
          stopReason: 'completed',
          usage: {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
          },
        },
        executedToolsThisRound.map((tool, index) => ({
          callId: `harness-${roundNumber}-${index}`,
          success: tool.ok,
          ...(tool.ok ? { output: tool.summary } : { error: tool.summary || 'Tool failed' }),
        })),
      );

      // Drain unread steers ONLY when we still have follow-up round budget.
      if (roundNumber < MAX_HOSTED_FOLLOWUP_ROUNDS) {
        const taken = takePendingSteers(context, record, injectedMessageIds);
        if (taken) {
          inFlightBusSteers = taken.messages;
          nextPrompt = taken.promptText;
          continue;
        }
      }

      // Run GoodVibes's contract verification hold/nudge loop if this agent owns a contract unit.
      let nudgeMessage: string | undefined;
      const held = await holdContractCompletion(
        context,
        record,
        conversation,
        roundNumber,
        nudgeIdsAwaitingTurn,
        output,
        (message) => {
          nudgeMessage = message;
        },
      );
      if (held) {
        if (nudgeMessage && roundNumber < MAX_HOSTED_FOLLOWUP_ROUNDS) {
          nextPrompt = nudgeMessage;
          continue;
        }
        // Never mark rejected work 'completed' when the follow-up cap is exhausted.
        budgetExhausted = true;
        nextPrompt = null;
        break;
      }

      nextPrompt = null;
    }

    // Stop child CLI and settle BEFORE emitting any terminal state so worktree
    // merge/cleanup never races a still-running CLI process.
    await stopSessionOnce();
    if (context.beforeRunSettlement) {
      await context.beforeRunSettlement();
    }

    if (isRunCancelled(aborted, record, signal)) {
      await finishCancelledRun(context, record, null, new Set(), roundNumber);
      return;
    }

    const durationMs = Math.max(0, Date.now() - record.startedAt);
    record.fullOutput = lastOutput;

    if (budgetExhausted) {
      const limitMessage = formatTurnLimitError(MAX_HOSTED_FOLLOWUP_ROUNDS);
      if (!moveAgentRun(record, 'failed')) return;
      record.failureReason = TURN_BUDGET_EXHAUSTED;
      record.turnBudget = { limit: MAX_HOSTED_FOLLOWUP_ROUNDS, source: 'default' };
      record.error = limitMessage;
      record.completedAt = Date.now();
      setAgentProgress(record, `Failed on ${harnessId}: ${limitMessage}`, 'operator');
      context.emitAgentProgress(record.id, record.progress ?? '', 'operator');
      context.emitAgentFailedEvent(record.id, limitMessage, durationMs);
      return;
    }

    if (!moveAgentRun(record, 'completed')) return;
    record.completedAt = Date.now();
    setAgentProgress(record, `Completed on ${harnessId}`, 'operator');
    context.emitAgentProgress(record.id, record.progress ?? '', 'operator');
    context.emitAgentCompletedEvent(
      record.id,
      durationMs,
      lastOutput,
      record.toolCallCount,
      record.usage,
    );
  } catch (error) {
    record.activeCall = undefined;
    if (inFlightBusSteers.length > 0) {
      context.messageBus.releaseTaken?.(inFlightBusSteers.map((msg) => msg.id));
      inFlightBusSteers = [];
    }
    await stopSessionOnce();
    if (isRunCancelled(aborted, record, signal)) {
      await finishCancelledRun(context, record, null, new Set(), roundNumber);
      return;
    }
    const message = summarizeError(error);
    const durationMs = Math.max(0, Date.now() - record.startedAt);
    if (lastOutput.length > 0) {
      record.fullOutput = lastOutput;
    }
    if (!moveAgentRun(record, 'failed')) return;
    record.error = message;
    record.completedAt = Date.now();
    setAgentProgress(record, `Failed on ${harnessId}: ${message}`, 'operator');
    context.emitAgentProgress(record.id, record.progress ?? '', 'operator');
    context.emitAgentFailedEvent(record.id, message, durationMs);
    logger.warn('Hosted harness agent run failed', {
      agentId: record.id,
      harnessId,
      error: message,
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    unsubscribeEvents?.();
    await stopSessionOnce();
    context.releaseConversationSource?.(record.id);
  }
}
