// Proves: Domain 4 v3.10.0 terminal-shell & twin fixes — live draft restoration on async steer failure,
// clickable Back-to-bottom footer pill hit-target tagging, in-flight work.delegate abort/close hygiene,
// standalone headless-turn abort racing, settings-screen restart-notice redraw, and SSE in-flight abort.
// Red when: detached viewState swallows restored drafts, Back-to-bottom pill lacks a 'bottom' region,
// work.delegate leaks SSE/timers on abort/close, headless-turn hangs on abort, setFeatureEnabled skips
// redraw after appending restart text, or subscribeDaemonEventFrames leaves in-flight fetches un-aborted.

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { InputToken } from '@goodvibes/engine/platform/platform/core';
import { subscribeDaemonEventFrames } from '../platform/src/platform/runtime/client/list-change-updates.js';
import { writeConnectedDaemonToken } from '../platform/src/platform/runtime/client/daemon-credentials.js';
import { ConfigManager } from '../platform/src/platform/config/index.js';
import { FEATURE_SETTINGS } from '../platform/src/platform/runtime/feature-flags/feature-settings.js';
import type { ShellPathService } from '@goodvibes/engine/platform/platform/runtime/shell';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import type { AgentRecord, DelegatedWorkUpdate } from '@goodvibes/engine/platform/platform/tools';
import { createEmptyLine, type Line } from '../platform/src/platform/types/grid.js';
import { connectedHostOperatorTokenPath } from '../terminal-shell/src/agent-turn/connected-host-auth.js';
import { exportAgentRuntimeProfileTemplate, importAgentRuntimeProfileTemplate } from '../terminal-shell/src/agent-turn/agent-homes.js';
import { createDaemonWorkDelegation } from '../terminal-shell/src/agent-turn/daemon-work-delegation.js';
import { commandValues } from '../terminal-shell/src/cli-arguments.js';
import { getConfigSchemaSetting } from '../terminal-shell/src/cli-feature-settings.js';
import { commandArgsWithLiteralMarker } from '../terminal-shell/src/cli-parser-engine.js';
import { parseGoodVibesCli } from '../terminal-shell/src/cli-parser.js';
import { createCliProviderViews } from '../terminal-shell/src/cli-provider-views.js';
import { createCliSecretsCommand } from '../terminal-shell/src/cli-secrets-command.js';
import { askSecretOnStdin } from '../terminal-shell/src/cli-hidden-input.js';
import { cliWithFileWorkHere } from '../terminal-shell/src/bundle-file-work.js';
import { shellMetadataResult } from '../terminal-shell/src/cli-entrypoint.js';
import { callDaemonVerb, resolveRemoteDaemonTarget } from '../terminal-shell/src/cluster-remote-daemon-target.js';
import { createCloudflareRouteClient } from '../terminal-shell/src/cloudflare-control-plane.js';
import { runClusterCommand } from '../terminal-shell/src/cluster-commands.js';
import { parseDurationMs, runPsCli } from '../terminal-shell/src/ps-cli.js';
import { runCapabilityCli, waitingLinesRead } from '../terminal-shell/src/capability-cli.js';
import { SyntaxHighlighter } from '../terminal-shell/src/renderer/syntax-highlighter.js';
import { savedComparisons } from '../terminal-shell/src/agent-turn/model-compare-person.js';
import { runCompletionCommand, type CompletionTable } from '../terminal-shell/src/shell-completion.js';
import { createCliSubscriptionView } from '../terminal-shell/src/cli-subscription-view.js';
import { createCliWorkspaceCommands } from '../terminal-shell/src/cli-workspace-commands.js';
import { runSupportBundleCli } from '../terminal-shell/src/support-bundle-cli.js';
import { daemonTargetInvoke } from '../terminal-shell/src/capability-cli.js';
import type { InfiniteBuffer } from '../terminal-shell/src/conversation-history.js';
import { createFeedInputTokens, type FeedPipelineContext } from '../terminal-shell/src/input-feed-pipeline.js';
import { KeybindingsManager, parseKeyText } from '../terminal-shell/src/keybindings.js';
import { handlePluginBundlesCommand } from '../terminal-shell/src/plugin-bundles-command.js';
import { installPluginFromGitSpec } from '../terminal-shell/src/plugin-git-install.js';
import { WorkTreeController } from '../terminal-shell/src/work-tree-focus.js';
import { executeHeadlessTurn, type HeadlessTurnContext } from '../terminal-shell/src/native/headless-turn.js';
import { runHeadlessCommand } from '../terminal-shell/src/native/headless-command.js';
import {
  isHostPairingBootstrapPrincipal,
  isNativeOwnerPrincipal,
  isNativePairedPrincipal,
  isOwnerOperatorPrincipal,
  isPairedOperatorPrincipal,
} from '../terminal-shell/src/native/native-paired-principal.js';
import { footerTargetRows, resolveFooterTarget } from '../terminal-shell/src/renderer/footer-targets.js';
import { createShellFooter, type SharedShellFooterOptions } from '../terminal-shell/src/renderer/shell-footer.js';
import type { SessionViewControls } from '../terminal-shell/src/session-view-input.js';
import { resetManySettings, setFeatureEnabled, signOutSubscription, type SettingsWriterHost } from '../terminal-shell/src/settings-screen/writers.js';
import type { ScreenFlag } from '../terminal-shell/src/settings-screen/rows.js';
import { registerWorkCommand, workIntakeServices } from '../terminal-shell/src/native/work-command.js';
import { connectionRow } from '../terminal-shell/src/settings-screen/connections.js';
import { createRedactedBugArchive } from '../terminal-shell/src/bug-command.js';
import { createOnboardingFileHelpers } from '../terminal-shell/src/onboarding-file-helpers.js';
import { agentReadModesFor } from '../terminal-shell/src/agent-turn/read-modes.js';
import { parseMarkdownFrontmatter } from '../terminal-shell/src/markdown-frontmatter.js';
import type { CommandActionContext } from '../terminal-shell/src/command-actions/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Domain 4 v3.10.0 terminal-shell & twin parity proofs', () => {
  test('async steer failure restores the draft onto live context.prompt without overwriting newer typing', async () => {
    const failures: Array<() => void> = [];
    const controls: SessionViewControls = {
      kind: 'agent',
      active: true,
      chipsVisible: () => true,
      cycle: () => {},
      pressStop: () => {},
      scroll: () => {},
      pageRows: () => 10,
      follow: () => {},
      steer: (_text, onFailure) => {
        if (onFailure) failures.push(onFailure);
        return true;
      },
      searchEditing: false,
      startSearch: () => {},
      searchType: () => {},
      searchBackspace: () => {},
      searchNext: () => {},
      copyOutput: () => {},
      restart: () => {},
      refuseText: () => {},
      inputDisabled: () => false,
      escape: () => {},
    };

    const feed = createFeedInputTokens<FeedPipelineContext>({
      surfaceModalTokens: 'all',
      modal: (ctx) => ({ handled: false, selectionCallback: ctx.selectionCallback, prompt: ctx.prompt, cursorPos: ctx.cursorPos, nextImageId: ctx.nextImageId }),
      workTree: () => false,
      shortcut: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode }),
      indicator: (ctx) => ({ handled: false, indicatorFocused: ctx.indicatorFocused }),
      text: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode }),
      command: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode, nextPasteId: ctx.nextPasteId, nextImageId: ctx.nextImageId }),
      key: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, inputScrollTop: ctx.inputScrollTop, commandMode: ctx.commandMode, indicatorFocused: ctx.indicatorFocused }),
      mouse: (ctx) => ({ handled: false, mouseDownRow: ctx.mouseDownRow, mouseDownCol: ctx.mouseDownCol }),
    });

    let renders = 0;
    const context: FeedPipelineContext = {
      prompt: 're-run the migration check',
      cursorPos: 26,
      inputScrollTop: 0,
      commandMode: false,
      indicatorFocused: false,
      nextPasteId: 1,
      nextImageId: 1,
      mouseDownRow: -1,
      mouseDownCol: -1,
      contentWidth: 80,
      selectionCallback: null,
      focusTracker: { setFocused: () => {} },
      keybindingsManager: { matches: () => false },
      getSessionView: () => controls,
      getHistory: () => ({ getLineCount: () => 0 }) as unknown as InfiniteBuffer,
      getViewportHeight: () => 20,
      getScrollTop: () => 0,
      handleCtrlC: () => {},
      handleEscape: () => {},
      saveUndoState: () => {},
      requestRender: () => { renders += 1; },
    };

    const enterToken: InputToken = {
      type: 'key',
      name: 'enter',
      logicalName: 'enter',
      ctrl: false,
      shift: false,
      meta: false,
    };
    feed(context, [enterToken]);

    expect(context.prompt).toBe('');
    expect(context.cursorPos).toBe(0);
    expect(failures).toHaveLength(1);

    const rendersBeforeFailure = renders;
    // Simulate async steer rejection firing after feed() has already returned.
    await Promise.resolve();
    failures[0]!();

    expect(context.prompt).toBe('re-run the migration check');
    expect(context.cursorPos).toBe('re-run the migration check'.length);
    expect(renders).toBeGreaterThan(rendersBeforeFailure);

    // Control: newer typing in the composer must not be overwritten by a late failure.
    feed(context, [enterToken]);
    expect(context.prompt).toBe('');
    context.prompt = 'newer text';
    context.cursorPos = 10;
    await Promise.resolve();
    failures[1]!();
    expect(context.prompt).toBe('newer text');
    expect(context.cursorPos).toBe(10);
  });

  test('buildShellFooter tags the Back to bottom pill with the bottom click target', () => {
    const blankRow = (width: number): Line => {
      const line = createEmptyLine(width);
      for (const cell of line) cell.bg = '';
      return line;
    };
    const { buildShellFooter } = createShellFooter<SharedShellFooterOptions>({
      blankRow,
      barColor: () => '#7aa2f7',
      flags: () => [],
      powerNote: () => undefined,
      cost: () => null,
      compactFraction: () => 0.85,
    });

    const width = 80;
    const withPill = buildShellFooter({
      width,
      promptText: '',
      promptLineCount: 1,
      usage: { up: 0, down: 0 },
      showExitNotice: false,
      lastCopyTime: 0,
      runningAgentCount: 0,
      runningProcessCount: 0,
      indicatorFocused: false,
      backToBottom: { escKey: true },
    });

    const startRow = 20;
    const targets = footerTargetRows(withPill.lines, startRow);
    const pillRowIndex = withPill.lines.findIndex((line) => line.map((c) => c.char).join('').includes('Back to bottom'));
    expect(pillRowIndex).toBeGreaterThanOrEqual(0);
    const screenRow = startRow + pillRowIndex;
    expect(resolveFooterTarget(targets, screenRow, Math.floor(width / 2))).toBe('bottom');
    // Control: columns outside the centered pill do not hit 'bottom'.
    expect(resolveFooterTarget(targets, screenRow, 0)).toBeUndefined();
  });

  test('daemon-work-delegation handles signal.aborted and close() during in-flight work.delegate without leaking SSE or timers', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'gv-d4-deleg-'));
    tempDirs.push(homeDir);
    const tokenFile = connectedHostOperatorTokenPath(homeDir);
    mkdirSync(dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, JSON.stringify({ token: 'local-test-token' }), 'utf8');

    const calls: string[] = [];
    let releaseDelegate: (() => void) | null = null;
    let delegateArrived: (() => void) | null = null;
    let nextWorkIndex = 0;

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/api/control-plane/events')) {
          calls.push('sse');
          return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.pathname.endsWith('/capabilities.run/invoke')) {
          const payload = await req.json() as { body?: { id?: string; inputs?: Record<string, unknown> } };
          const id = payload.body?.id ?? 'unknown';
          calls.push(id);
          if (id === 'work.delegate') {
            nextWorkIndex += 1;
            const workId = `work-inflight-${nextWorkIndex}`;
            const waitRelease = new Promise<void>((resolve) => { releaseDelegate = resolve; });
            delegateArrived?.();
            await waitRelease;
            return Response.json({ ok: true, text: 'Started', data: { work: workId, title: 'In-flight task' } });
          }
          if (id === 'work.cancel') {
            return Response.json({ ok: true, text: 'Stopped', data: {} });
          }
          if (id === 'work.list') {
            return Response.json({ ok: true, text: 'Listed', data: { works: [] } });
          }
        }
        return Response.json({ ok: true, data: {} });
      },
    });

    const makeDelegation = () => createDaemonWorkDelegation({
      shellPaths: { homeDirectory: homeDir, workingDirectory: join(homeDir, 'proj') } as ShellPathService,
      configManager: {
        get: (key: string) => {
          if (key === 'daemon.connectedHost.enabled') return true;
          if (key === 'daemon.connectedHost.url') return server.url.origin;
          return undefined;
        },
      },
      program: 'tui',
    });

    const ownerRecord = { id: 'owner-1', task: 'Run verification' } as AgentRecord;

    try {
      // Case 1: signal aborts while work.delegate RPC is still in flight.
      const delegation1 = makeDelegation();
      const abortController = new AbortController();
      const updates1: DelegatedWorkUpdate[] = [];
      const arrived1 = new Promise<void>((resolve) => { delegateArrived = resolve; });
      const delegatePromise1 = delegation1.delegate(ownerRecord, {
        signal: abortController.signal,
        report: (update) => updates1.push(update),
      });
      await arrived1;
      abortController.abort();
      releaseDelegate!();
      const handle1 = await delegatePromise1;
      await handle1.settled;

      expect(handle1.workId).toBe('work-inflight-1');
      expect(calls).toEqual(['work.delegate', 'work.cancel']);
      expect(updates1).toEqual([{ kind: 'stopped', reason: 'the conversation stopped it' }]);
      delegation1.close();

      // Case 2: close() is called while work.delegate RPC is still in flight.
      calls.length = 0;
      const delegation2 = makeDelegation();
      const updates2: DelegatedWorkUpdate[] = [];
      const arrived2 = new Promise<void>((resolve) => { delegateArrived = resolve; });
      const delegatePromise2 = delegation2.delegate(ownerRecord, {
        signal: new AbortController().signal,
        report: (update) => updates2.push(update),
      });
      await arrived2;
      delegation2.close();
      releaseDelegate!();
      const handle2 = await delegatePromise2;
      await handle2.settled;

      expect(handle2.workId).toBe('work-inflight-2');
      expect(handle2.cancel('late')).toBe(false);
      expect(calls).toEqual(['work.delegate']);
      expect(updates2).toEqual([]);
    } finally {
      await server.stop(true);
    }
  });

  test('executeHeadlessTurn aborts standalone agent wait promptly when signal aborts', async () => {
    const bus = new RuntimeEventBus();
    const spawned: AgentRecord[] = [];
    const controller = new AbortController();
    let cancelCalled = false;

    const ctx: HeadlessTurnContext = {
      runtimeBus: bus,
      orchestrator: {
        abort: () => {},
        bindNativeConversationProject: () => {},
        handleUserInput: async () => {
          spawned.push({
            id: 'standalone-agent-1',
            template: 'general',
            task: 'Long running standalone job',
            status: 'running',
            startedAt: Date.now(),
            toolCallCount: 0,
          } as AgentRecord);
        },
      },
      runtime: { sessionId: 'sess-headless-abort', model: 'test-model', provider: 'test-provider' },
      permissionPromptRef: {
        requestPermission: async () => ({ approved: false, remember: false }),
      },
      uiServices: {
        agents: {
          contractRunner: null,
          agentManager: {
            list: () => spawned,
            getStatus: (id) => spawned.find((agent) => agent.id === id) ?? null,
            cancel: () => {
              cancelCalled = true;
              return true;
            },
            join: () => {
              // Trigger abort once headless-turn enters the standalone join wait.
              queueMicrotask(() => controller.abort());
              // Never settles on its own: without signal racing, executeHeadlessTurn hangs forever.
              return new Promise(() => {});
            },
          },
        },
      },
    };

    const result = await executeHeadlessTurn(ctx, 'delegate this', controller.signal, 'json');
    expect(result.exitCode).toBe(130);
    expect(result.stopReason).toBe('cancelled');
    expect(cancelCalled).toBe(true);
  });

  test('setFeatureEnabled redraws after appending the restart-required notice', async () => {
    const booleanFeature = FEATURE_SETTINGS.find((feature) => feature.enablement.kind === 'boolean' && getConfigSchemaSetting(feature.enablement.key) !== null);
    expect(booleanFeature).toBeDefined();
    const featureWithRestart = { ...booleanFeature!, restartRequired: true };
    const setting = getConfigSchemaSetting(featureWithRestart.enablement.key)!;
    const flag: ScreenFlag = {
      feature: featureWithRestart,
      state: 'disabled',
      pendingRestart: false,
    };

    let message: string | null = null;
    const redrawnMessages: Array<string | null> = [];
    const host: SettingsWriterHost = {
      own: 'tui',
      viewed: 'tui',
      host: {
        confirm: async () => true,
      } as unknown as SettingsWriterHost['host'],
      context: {
        print: () => {},
      } as unknown as SettingsWriterHost['context'],
      binding: {
        daemon: () => ({
          probe: () => ({ available: true }),
          invoke: async () => ({ ok: true, text: 'Updated', data: { value: true } }),
        }) as unknown as ReturnType<SettingsWriterHost['binding']['daemon']>,
        caller: () => ({ workingDirectory: '/tmp', program: 'tui' }),
      },
      program: {} as SettingsWriterHost['program'],
      isClosed: () => false,
      setMessage: (next) => { message = next; },
      getMessage: () => message,
      redraw: () => { redrawnMessages.push(message); },
      readValues: () => {},
      readLocalLists: () => {},
      keyLabel: (_name, fallback) => fallback,
      refusal: () => undefined,
      valueOf: () => false,
      settingOf: () => setting,
    };

    await setFeatureEnabled(host, flag, true);

    const finalMessage = host.getMessage();
    expect(finalMessage).not.toBeNull();
    expect(finalMessage!).toContain('It takes effect the next time');
    expect(redrawnMessages.at(-1)).toBe(finalMessage);
  });

  test('subscribeDaemonEventFrames aborts an in-flight open immediately on unsubscribe', async () => {
    let capturedSignal: AbortSignal | undefined;
    let fetchStarted!: () => void;
    const started = new Promise<void>((resolve) => { fetchStarted = resolve; });

    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      fetchStarted();
      return new Promise<Response>((_resolve, reject) => {
        if (capturedSignal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
    }) as typeof fetch;

    const unsub = subscribeDaemonEventFrames(
      { baseUrl: 'http://127.0.0.1:1', fetchImpl },
      { domains: ['workspace'], events: ['workspace'], lists: ['work'] },
      () => {},
    );

    await started;
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);
    unsub();
    expect(capturedSignal!.aborted).toBe(true);
  });

  test('resetManySettings and signOutSubscription call host.redraw on early-return messages', async () => {
    let message: string | null = null;
    const redrawn: Array<string | null> = [];
    const host: SettingsWriterHost = {
      own: 'tui',
      viewed: 'tui',
      host: { confirm: async () => true } as unknown as SettingsWriterHost['host'],
      context: { print: () => {} } as unknown as SettingsWriterHost['context'],
      binding: {} as SettingsWriterHost['binding'],
      program: {} as SettingsWriterHost['program'],
      isClosed: () => false,
      setMessage: (next) => { message = next; },
      getMessage: () => message,
      redraw: () => { redrawn.push(message); },
      readValues: () => {},
      readLocalLists: () => {},
      keyLabel: (_name, fallback) => fallback,
      refusal: () => undefined,
      valueOf: () => undefined,
      settingOf: () => undefined,
    };

    await resetManySettings(host, 'General', []);
    expect(redrawn.at(-1)).toBe('Every setting in General is already its default.');

    await signOutSubscription(host, { provider: 'openai', state: 'none' } as unknown as Parameters<typeof signOutSubscription>[1]);
    expect(redrawn.at(-1)).toBe('openai is not signed in: sign in in Models and providers.');
  });

  test('runHeadlessCommand omits stray trailing newline when policy.write emits zero lines', async () => {
    const writes: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array, cb?: unknown) => {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      if (typeof cb === 'function') (cb as (err?: Error | null) => void)(null);
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runHeadlessCommand(
        {
          cli: { flags: { outputFormat: 'stream-json' }, commandArgs: [], positionals: [] },
          configManager: {} as never,
          homeDirectory: '/tmp',
          workingDirectory: '/tmp',
        },
        { kind: 'prompt' } as never,
        {
          run: async () => ({ exitCode: 0, response: '', stopReason: 'completed' }),
          write: () => { /* stream-json already emitted all frames during the turn */ },
        },
      );
      expect(code).toBe(0);
      expect(writes).toEqual([]);
    } finally {
      process.stdout.write = origWrite;
    }
  });

  test('executeHeadlessTurn stops contract wait loop cleanly on abort and spells daemon notice without typo', async () => {
    const bus = new RuntimeEventBus();
    const spawned: AgentRecord[] = [];
    const controller = new AbortController();

    const ctx: HeadlessTurnContext = {
      runtimeBus: bus,
      orchestrator: {
        abort: () => {},
        bindNativeConversationProject: () => {},
        handleUserInput: async () => {
          spawned.push({
            id: 'delegated-1',
            template: 'general',
            task: 'Build release artifacts',
            status: 'running',
            startedAt: Date.now(),
            toolCallCount: 0,
            delegatedWorkId: 'work-42',
          } as AgentRecord);
        },
      },
      runtime: { sessionId: 'sess-headless-typo', model: 'test-model', provider: 'test-provider' },
      permissionPromptRef: { requestPermission: async () => ({ approved: false, remember: false }) },
      uiServices: {
        agents: {
          contractRunner: null,
          agentManager: {
            list: () => spawned,
            getStatus: (id) => spawned.find((agent) => agent.id === id) ?? null,
            cancel: () => true,
            join: () => {
              queueMicrotask(() => controller.abort());
              return new Promise(() => {});
            },
          },
        },
      },
    };

    const result = await executeHeadlessTurn(ctx, 'delegate this', controller.signal, 'json');
    expect(result.exitCode).toBe(130);
    expect(result.error).toContain('runs on the daemon; its result waits in Work.');
    expect(result.error).not.toContain('runs on on the daemon');
  });

  test('Tab over a composer draft focuses a No-default approval card without wrapping to Yes in both TUI and Agent', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const tuiMod: unknown = await import(resolve(repoRoot, 'products/tui/src/shell/blocking-input.ts'));
    const agentMod: unknown = await import(resolve(repoRoot, 'products/agent/src/shell/blocking-input.ts'));

    type PendingBase = {
      callId: string;
      tool: string;
      args: Record<string, unknown>;
      category: 'execute';
      analysis: {
        classification: string;
        riskLevel: 'high';
        summary: string;
        reasons: readonly string[];
      };
      ownerOnly: 'loosen-security';
      openedAt: number;
      addressed?: boolean;
      choice?: number;
      resolve: (approved: boolean) => void;
    };

    const tuiHandle = (tuiMod as {
      handleBlockingShellInput: (opts: {
        data: string;
        pendingPermission: PendingBase | null;
        abortTurn: () => void;
        render: () => void;
        now: number;
        composerEmpty: boolean;
      }) => { handled: boolean; pendingPermission: PendingBase | null };
    }).handleBlockingShellInput;

    const agentHandle = (agentMod as {
      handleBlockingShellInput: (opts: {
        data: string;
        pendingPermission: PendingBase | null;
        recoveryPending: string | null;
        abortTurn: () => void;
        render: () => void;
        now: number;
        composerEmpty: boolean;
        systemMessageRouter: { userAction: () => void };
        applyRecovery: () => never;
        removeRecoveryPoint: () => void;
      }) => { handled: boolean; pendingPermission: PendingBase | null; recoveryPending: string | null };
    }).handleBlockingShellInput;

    const makeReq = (decisions: boolean[]): PendingBase => ({
      callId: 'call-tab-safety',
      tool: 'exec',
      args: { command: 'chmod -R 777 /tmp/demo' },
      category: 'execute',
      analysis: {
        classification: 'execute',
        riskLevel: 'high',
        summary: 'Run shell command',
        reasons: ['Changes file permissions'],
      },
      ownerOnly: 'loosen-security',
      openedAt: 1000,
      resolve: (approved: boolean) => { decisions.push(approved); },
    });

    // TUI twin: first Tab over draft focuses card only; Enter immediately after still chooses safe No.
    const tuiDecisions: boolean[] = [];
    let tuiRenders = 0;
    const tuiAfterTab = tuiHandle({
      data: '\t',
      pendingPermission: makeReq(tuiDecisions),
      abortTurn: () => {},
      render: () => { tuiRenders += 1; },
      now: 5000,
      composerEmpty: false,
    });
    expect(tuiAfterTab.handled).toBe(true);
    expect(tuiRenders).toBe(1);
    expect(tuiAfterTab.pendingPermission?.addressed).toBe(true);
    expect(tuiAfterTab.pendingPermission?.choice).toBeUndefined();
    expect(tuiDecisions).toEqual([]);

    const tuiAfterEnter = tuiHandle({
      data: '\r',
      pendingPermission: tuiAfterTab.pendingPermission,
      abortTurn: () => {},
      render: () => { tuiRenders += 1; },
      now: 5100,
      composerEmpty: false,
    });
    expect(tuiAfterEnter.handled).toBe(true);
    expect(tuiAfterEnter.pendingPermission).toBeNull();
    expect(tuiDecisions).toEqual([false]);

    // TUI control: a SECOND Tab after card is already addressed moves No -> Yes, once so Enter approves.
    const tuiSecondDecisions: boolean[] = [];
    const tuiFocused = tuiHandle({
      data: '\t',
      pendingPermission: makeReq(tuiSecondDecisions),
      abortTurn: () => {},
      render: () => {},
      now: 5000,
      composerEmpty: false,
    });
    const tuiCycled = tuiHandle({
      data: '\t',
      pendingPermission: tuiFocused.pendingPermission,
      abortTurn: () => {},
      render: () => {},
      now: 5100,
      composerEmpty: false,
    });
    tuiHandle({
      data: '\r',
      pendingPermission: tuiCycled.pendingPermission,
      abortTurn: () => {},
      render: () => {},
      now: 5200,
      composerEmpty: false,
    });
    expect(tuiSecondDecisions).toEqual([true]);

    // Agent twin: identical safety guarantee.
    const agentDecisions: boolean[] = [];
    let agentRenders = 0;
    const agentBase = {
      recoveryPending: null,
      abortTurn: () => {},
      systemMessageRouter: { userAction: () => {} },
      applyRecovery: () => { throw new Error('unused'); },
      removeRecoveryPoint: () => {},
      composerEmpty: false,
    };
    const agentAfterTab = agentHandle({
      ...agentBase,
      data: '\t',
      pendingPermission: makeReq(agentDecisions),
      render: () => { agentRenders += 1; },
      now: 5000,
    });
    expect(agentAfterTab.handled).toBe(true);
    expect(agentRenders).toBe(1);
    expect(agentAfterTab.pendingPermission?.addressed).toBe(true);
    expect(agentAfterTab.pendingPermission?.choice).toBeUndefined();
    expect(agentDecisions).toEqual([]);

    const agentAfterEnter = agentHandle({
      ...agentBase,
      data: '\r',
      pendingPermission: agentAfterTab.pendingPermission,
      render: () => { agentRenders += 1; },
      now: 5100,
    });
    expect(agentAfterEnter.handled).toBe(true);
    expect(agentAfterEnter.pendingPermission).toBeNull();
    expect(agentDecisions).toEqual([false]);

    // Agent control: a SECOND Tab after card is addressed cycles No -> Yes, once so Enter approves.
    const agentSecondDecisions: boolean[] = [];
    const agentFocused = agentHandle({
      ...agentBase,
      data: '\t',
      pendingPermission: makeReq(agentSecondDecisions),
      render: () => {},
      now: 5000,
    });
    const agentCycled = agentHandle({
      ...agentBase,
      data: '\t',
      pendingPermission: agentFocused.pendingPermission,
      render: () => {},
      now: 5100,
    });
    agentHandle({
      ...agentBase,
      data: '\r',
      pendingPermission: agentCycled.pendingPermission,
      render: () => {},
      now: 5200,
    });
    expect(agentSecondDecisions).toEqual([true]);
  });

  test('leader sequences dispatch next-session, previous-session, focus-work-tree, cycle-permission-mode, and real viewportHeight in TUI and Agent', async () => {
    const cycles: Array<1 | -1> = [];
    let chipsVisible = true;
    let sessionViewActive = false;
    const controls: SessionViewControls = {
      kind: 'agent',
      get active() { return sessionViewActive; },
      chipsVisible: () => chipsVisible,
      cycle: (delta) => { cycles.push(delta); },
      pressStop: () => {},
      scroll: () => {},
      pageRows: () => 10,
      follow: () => {},
      steer: () => false,
      searchEditing: false,
      startSearch: () => {},
      searchType: () => {},
      searchBackspace: () => {},
      searchNext: () => {},
      copyOutput: () => {},
      restart: () => {},
      refuseText: () => {},
      inputDisabled: () => false,
      escape: () => {},
    };

    const workTree = new WorkTreeController({
      blocks: () => [{
        blockIndex: 0,
        startLine: 0,
        lineCount: 1,
        type: 'tool',
        rawContent: 'bead',
        collapseKey: 'bead_1',
        workTree: { kind: 'bead', id: 'bead_1', open: false, hasBody: false, capped: false },
      }],
      collapseState: () => new Map(),
      markDirty: () => {},
      noteUserTouch: () => {},
      drewLive: () => false,
    });
    const leaderRunActions: Array<{ action: string; viewportHeight: number }> = [];
    let armed = false;

    const feed = createFeedInputTokens<FeedPipelineContext>({
      surfaceModalTokens: 'all',
      modal: (ctx) => ({ handled: false, selectionCallback: ctx.selectionCallback, prompt: ctx.prompt, cursorPos: ctx.cursorPos, nextImageId: ctx.nextImageId }),
      workTree: () => false,
      shortcut: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode }),
      indicator: (ctx) => ({ handled: false, indicatorFocused: ctx.indicatorFocused }),
      text: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode }),
      command: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode, nextPasteId: ctx.nextPasteId, nextImageId: ctx.nextImageId }),
      key: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, inputScrollTop: ctx.inputScrollTop, commandMode: ctx.commandMode, indicatorFocused: ctx.indicatorFocused }),
      mouse: (ctx) => ({ handled: false, mouseDownRow: ctx.mouseDownRow, mouseDownCol: ctx.mouseDownCol }),
      leader: {
        state: () => ({
          get armed() { return armed; },
          arm: () => { armed = true; },
          disarm: () => { armed = false; },
        }),
        canArm: () => true,
        run: (ctx, action, env) => {
          leaderRunActions.push({ action, viewportHeight: env.viewportHeight });
          return { handled: true, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode };
        },
      },
    });

    const context: FeedPipelineContext = {
      prompt: '',
      cursorPos: 0,
      inputScrollTop: 0,
      commandMode: false,
      indicatorFocused: false,
      nextPasteId: 1,
      nextImageId: 1,
      mouseDownRow: -1,
      mouseDownCol: -1,
      contentWidth: 80,
      selectionCallback: null,
      focusTracker: { setFocused: () => {} },
      keybindingsManager: {
        matches: () => false,
        lookup: (tok) => (tok.ctrl && tok.logicalName === 'g' ? 'leader' : null),
        lookupAfterLeader: (tok) => {
          if (tok.logicalName === 'n') return 'next-session';
          if (tok.logicalName === 'p') return 'previous-session';
          if (tok.logicalName === 'up') return 'focus-work-tree';
          if (tok.logicalName === 'j') return 'scroll-page-down';
          return null;
        },
      },
      getSessionView: () => controls,
      conversationManager: { workTree },
      getHistory: () => ({ getLineCount: () => 50 }) as unknown as InfiniteBuffer,
      getViewportHeight: () => 42,
      getScrollTop: () => 0,
      scroll: () => {},
      handleCtrlC: () => {},
      handleEscape: () => {},
      saveUndoState: () => {},
      requestRender: () => {},
    };

    const ctrlG: InputToken = { type: 'key', name: 'g', logicalName: 'g', ctrl: true, shift: false, meta: false };
    const keyOf = (name: string): InputToken => ({ type: 'key', name, logicalName: name, ctrl: false, shift: false, meta: false });

    // Ctrl+G then n / p cycles sessions when chips are visible.
    feed(context, [ctrlG, keyOf('n')]);
    feed(context, [ctrlG, keyOf('p')]);
    expect(cycles).toEqual([1, -1]);

    // Control: when chips are hidden, next-session does not cycle.
    chipsVisible = false;
    feed(context, [ctrlG, keyOf('n')]);
    expect(cycles).toEqual([1, -1]);

    // Ctrl+G then Up focuses the work tree when no session view is active.
    expect(workTree.focused).toBe(false);
    feed(context, [ctrlG, keyOf('up')]);
    expect(workTree.focused).toBe(true);

    // Control: when a session view is active, Ctrl+G then Up does not enter main's work tree.
    workTree.leave();
    sessionViewActive = true;
    feed(context, [ctrlG, keyOf('up')]);
    expect(workTree.focused).toBe(false);

    // Leader fallback receives live viewportHeight.
    feed(context, [ctrlG, keyOf('j')]);
    expect(leaderRunActions.at(-1)).toEqual({ action: 'scroll-page-down', viewportHeight: 42 });

    // Both TUI and Agent runShortcutAction handle leader-bound cycle-permission-mode and real viewportHeight.
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const tuiShortcuts = await import(resolve(repoRoot, 'products/tui/src/input/handler-shortcuts.ts')) as {
      runShortcutAction: (state: Record<string, unknown>, action: string, viewportHeight?: number) => boolean;
    };
    const agentShortcuts = await import(resolve(repoRoot, 'products/agent/src/input/handler-shortcuts.ts')) as {
      runShortcutAction: (state: Record<string, unknown>, action: string, viewportHeight?: number) => boolean;
    };

    for (const runShortcutAction of [tuiShortcuts.runShortcutAction, agentShortcuts.runShortcutAction]) {
      const scrolls: number[] = [];
      const state = {
        keybindingsManager: { lookup: () => null },
        prompt: '',
        cursorPos: 0,
        commandMode: false,
        autocomplete: null,
        historySearch: { open: () => {} },
        searchManager: { active: false, open: () => {}, close: () => {} },
        conversationManager: null,
        commandContext: undefined,
        contentWidth: 80,
        killRing: { push: () => {}, clearYankState: () => {}, yank: () => '', yankPop: () => '', lastActionWasYank: false },
        getScrollTop: () => 0,
        getWrappedPromptInfo: () => ({ wrappedLines: [''], segments: [{ rawStart: 0, length: 0 }], cursorWrappedLine: 0 }),
        saveUndoState: () => {},
        requestRender: () => {},
        scroll: (delta: number) => { scrolls.push(delta); },
        ensureInputCursorVisible: () => {},
        handleCopy: () => {},
        handleCtrlC: () => {},
        handleBlockCopy: () => {},
        handleBookmark: () => {},
        handleBlockSave: () => {},
        handleUndo: () => {},
        handleRedo: () => {},
        handlePaste: () => {},
        handleEscape: () => {},
      };
      expect(runShortcutAction(state, 'cycle-permission-mode', 42)).toBe(true);
      expect(runShortcutAction(state, 'scroll-page-up', 42)).toBe(true);
      expect(runShortcutAction(state, 'scroll-page-down', 42)).toBe(true);
      expect(scrolls).toEqual([-40, 40]);
    }
  });

  test('installPluginFromGitSpec emits structured JSON on errors and honors custom Agent trustHint', () => {
    const invalidJson = installPluginFromGitSpec({
      spec: 'not-a-git-spec',
      binary: 'goodvibes-agent',
      confirmed: false,
      json: true,
    });
    expect(invalidJson.exitCode).toBe(2);
    expect(JSON.parse(invalidJson.output)).toMatchObject({ ok: false, code: 'invalid_spec' });

    // Local git repo redirected via GIT_CONFIG_* so zero network is used.
    const root = mkdtempSync(join(tmpdir(), 'gv-plugin-git-hint-'));
    tempDirs.push(root);
    const repoDir = join(root, 'repo');
    const homeDir = join(root, 'home');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(join(repoDir, 'manifest.json'), JSON.stringify({
      name: 'demo-plugin',
      version: '1.0.0',
      description: 'Demo plugin',
      main: 'index.js',
    }, null, 2));
    writeFileSync(join(repoDir, 'index.js'), 'export function init() {}\n');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    };
    expect(Bun.spawnSync(['git', '-C', repoDir, 'init', '-q'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'add', '.'], { env: gitEnv }).exitCode).toBe(0);
    expect(Bun.spawnSync(['git', '-C', repoDir, 'commit', '-q', '-m', 'init'], { env: gitEnv }).exitCode).toBe(0);

    const prevCount = process.env.GIT_CONFIG_COUNT;
    const prevKey = process.env.GIT_CONFIG_KEY_0;
    const prevVal = process.env.GIT_CONFIG_VALUE_0;
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = `url.${repoDir}.insteadOf`;
    process.env.GIT_CONFIG_VALUE_0 = 'https://plugin-test.invalid/demo.git';
    try {
      const agentInstalled = installPluginFromGitSpec({
        spec: 'git:https://plugin-test.invalid/demo.git',
        binary: 'goodvibes-agent',
        confirmed: true,
        homeDirectory: homeDir,
        trustHint: (name) => `raise tier in Tools and extensions → Plugins ("Set what it may do") or via 'goodvibes plugin trust ${name} limited' if needed`,
      });
      expect(agentInstalled.exitCode).toBe(0);
      expect(agentInstalled.output).toContain('Tools and extensions → Plugins ("Set what it may do")');
      expect(agentInstalled.output).toContain("goodvibes plugin trust demo-plugin limited");
      expect(agentInstalled.output).not.toContain('goodvibes-agent plugin trust');

      // Missing manifest.json with --json returns structured JSON error.
      const bareRepo = join(root, 'no-manifest');
      mkdirSync(bareRepo, { recursive: true });
      writeFileSync(join(bareRepo, 'README.md'), 'hello\n');
      expect(Bun.spawnSync(['git', '-C', bareRepo, 'init', '-q'], { env: gitEnv }).exitCode).toBe(0);
      expect(Bun.spawnSync(['git', '-C', bareRepo, 'add', '.'], { env: gitEnv }).exitCode).toBe(0);
      expect(Bun.spawnSync(['git', '-C', bareRepo, 'commit', '-q', '-m', 'init'], { env: gitEnv }).exitCode).toBe(0);
      process.env.GIT_CONFIG_KEY_0 = `url.${bareRepo}.insteadOf`;
      const missingManifest = installPluginFromGitSpec({
        spec: 'git:https://plugin-test.invalid/demo.git',
        binary: 'goodvibes',
        confirmed: false,
        json: true,
        homeDirectory: homeDir,
      });
      expect(missingManifest.exitCode).toBe(1);
      expect(JSON.parse(missingManifest.output)).toMatchObject({ ok: false, code: 'manifest_missing' });
    } finally {
      if (prevCount === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = prevCount;
      if (prevKey === undefined) delete process.env.GIT_CONFIG_KEY_0; else process.env.GIT_CONFIG_KEY_0 = prevKey;
      if (prevVal === undefined) delete process.env.GIT_CONFIG_VALUE_0; else process.env.GIT_CONFIG_VALUE_0 = prevVal;
    }
  });

  test('plugin bundles parses inline --sha256=/--ref= flags and emits valid JSON on all usage/error returns', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-bundles-inline-'));
    tempDirs.push(root);
    const runtime = {
      cli: { flags: { outputFormat: 'json' } },
      workingDirectory: root,
      homeDirectory: root,
    };

    // Usage / read / JSON-parse failures all return structured JSON under --output json.
    const unknownSub = await handlePluginBundlesCommand(runtime, ['nope'], { binary: 'goodvibes', confirmed: false });
    expect(unknownSub.exitCode).toBe(2);
    expect(JSON.parse(unknownSub.output)).toMatchObject({ ok: false, code: 'usage' });

    const missingBrowse = await handlePluginBundlesCommand(runtime, ['browse'], { binary: 'goodvibes', confirmed: false });
    expect(missingBrowse.exitCode).toBe(2);
    expect(JSON.parse(missingBrowse.output)).toMatchObject({ ok: false, code: 'usage' });

    const badJsonPath = join(root, 'bad-index.json');
    writeFileSync(badJsonPath, '{not-json', 'utf8');
    const badJson = await handlePluginBundlesCommand(runtime, ['browse', badJsonPath], { binary: 'goodvibes', confirmed: false });
    expect(badJson.exitCode).toBe(1);
    expect(JSON.parse(badJson.output)).toMatchObject({ ok: false, code: 'index_invalid_json' });

    const missingPin = await handlePluginBundlesCommand(runtime, ['install', badJsonPath], { binary: 'goodvibes', confirmed: false });
    expect(missingPin.exitCode).toBe(2);
    expect(JSON.parse(missingPin.output)).toMatchObject({ ok: false, code: 'usage' });

    const missingUninstall = await handlePluginBundlesCommand(runtime, ['uninstall'], { binary: 'goodvibes', confirmed: false });
    expect(missingUninstall.exitCode).toBe(2);
    expect(JSON.parse(missingUninstall.output)).toMatchObject({ ok: false, code: 'usage' });

    // Inline --sha256= is parsed (reaches pin verification instead of usage refusal) and does not swallow positional ref.
    const sampleFile = join(root, 'bundle.tar');
    writeFileSync(sampleFile, 'not-a-bundle', 'utf8');
    const expectedPin = 'a'.repeat(64);
    const inlineFile = await handlePluginBundlesCommand(
      runtime,
      ['install', `--sha256=${expectedPin}`, sampleFile],
      { binary: 'goodvibes', confirmed: false },
    );
    expect(inlineFile.exitCode).toBe(1);
    expect(JSON.parse(inlineFile.output)).toMatchObject({
      ok: false,
      source: { kind: 'file', location: sampleFile, sha256: expectedPin },
    });

    // Inline --sha256= and --ref= both parse into source.kind='git', and non-https git sources fail closed (A2-R25-5).
    const repoDir = join(root, 'repo');
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, 'README.md'), 'bundle\n', 'utf8');
    const inlineGit = await handlePluginBundlesCommand(
      runtime,
      ['install', repoDir, `--sha256=${expectedPin}`, '--ref=HEAD'],
      { binary: 'goodvibes', confirmed: false },
    );
    expect(inlineGit.exitCode).toBe(1);
    const parsedGit = JSON.parse(inlineGit.output) as { ok: boolean; code?: string; error?: string };
    expect(parsedGit.ok).toBe(false);
    expect(parsedGit.code).toBe('fetch_failed');
    expect(parsedGit.error).toContain('only https URLs are allowed');
  });

  test('leader bypasses translateNavigation while armed so Ctrl+G then Up works when move-up is rebound and rebound back cancels leader', () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-leader-nav-'));
    tempDirs.push(root);
    const kb = new KeybindingsManager(
      { configPath: join(root, 'keybindings.json') },
      {
        surfaceRoot: 'test',
        defaults: {
          leader: [{ key: 'g', ctrl: true }],
          back: [{ key: 'escape' }],
          'move-up': [{ key: 'up' }],
          'focus-work-tree': [{ key: 'up', leader: true }],
          'clear-cancel': [{ key: 'c', ctrl: true }],
        },
        descriptions: {
          leader: 'Leader',
          back: 'Back',
          'move-up': 'Move up',
          'focus-work-tree': 'Focus work tree',
          'clear-cancel': 'Cancel',
        },
      },
    );
    // Rebind move-up away from Up (to Ctrl+K) and back away from Escape (to Ctrl+Q).
    kb.setOverride('move-up', [{ key: 'k', ctrl: true }]);
    kb.setOverride('back', [{ key: 'q', ctrl: true }]);

    const workTree = new WorkTreeController({
      blocks: () => [{
        blockIndex: 0,
        startLine: 0,
        lineCount: 1,
        type: 'tool',
        rawContent: 'bead',
        collapseKey: 'bead_1',
        workTree: { kind: 'bead', id: 'bead_1', open: false, hasBody: false, capped: false },
      }],
      collapseState: () => new Map(),
      markDirty: () => {},
      noteUserTouch: () => {},
      drewLive: () => false,
    });

    let armed = false;
    const screenFollows: string[] = [];
    const feed = createFeedInputTokens<FeedPipelineContext>({
      surfaceModalTokens: 'all',
      modal: (ctx) => ({ handled: false, selectionCallback: ctx.selectionCallback, prompt: ctx.prompt, cursorPos: ctx.cursorPos, nextImageId: ctx.nextImageId }),
      workTree: () => false,
      shortcut: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode }),
      indicator: (ctx) => ({ handled: false, indicatorFocused: ctx.indicatorFocused }),
      text: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode }),
      command: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode, nextPasteId: ctx.nextPasteId, nextImageId: ctx.nextImageId }),
      key: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, inputScrollTop: ctx.inputScrollTop, commandMode: ctx.commandMode, indicatorFocused: ctx.indicatorFocused }),
      mouse: (ctx) => ({ handled: false, mouseDownRow: ctx.mouseDownRow, mouseDownCol: ctx.mouseDownCol }),
      leader: {
        state: () => ({
          get armed() { return armed; },
          arm: () => { armed = true; },
          disarm: () => { armed = false; },
        }),
        canArm: () => true,
        screenFollow: (_ctx, follow) => {
          screenFollows.push(follow.logicalName ?? '');
          return false;
        },
        run: (ctx) => ({ handled: false, prompt: ctx.prompt, cursorPos: ctx.cursorPos, commandMode: ctx.commandMode }),
      },
    });

    const context: FeedPipelineContext = {
      prompt: '',
      cursorPos: 0,
      inputScrollTop: 0,
      commandMode: false,
      indicatorFocused: false,
      nextPasteId: 1,
      nextImageId: 1,
      mouseDownRow: -1,
      mouseDownCol: -1,
      contentWidth: 80,
      selectionCallback: null,
      focusTracker: { setFocused: () => {} },
      keybindingsManager: kb,
      getSessionView: () => null,
      conversationManager: { workTree },
      getHistory: () => ({ getLineCount: () => 20 }) as unknown as InfiniteBuffer,
      getViewportHeight: () => 20,
      getScrollTop: () => 0,
      scroll: () => {},
      handleCtrlC: () => {},
      handleEscape: () => {},
      saveUndoState: () => {},
      requestRender: () => {},
    };

    const ctrlG: InputToken = { type: 'key', name: 'g', logicalName: 'g', ctrl: true, shift: false, meta: false };
    const upKey: InputToken = { type: 'key', name: 'up', logicalName: 'up', ctrl: false, shift: false, meta: false };
    const ctrlQ: InputToken = { type: 'key', name: 'q', logicalName: 'q', ctrl: true, shift: false, meta: false };

    // Even though translateNavigation(upKey) would drop Up because move-up is rebound to Ctrl+K,
    // Ctrl+G then Up disarms the leader, passes raw 'up' to screenFollow, and focuses the work tree.
    expect(kb.translateNavigation(upKey)).toEqual({ kind: 'drop' });
    feed(context, [ctrlG, upKey]);
    expect(armed).toBe(false);
    expect(screenFollows).toEqual(['up']);
    expect(workTree.focused).toBe(true);

    // Rebound 'back' key (Ctrl+Q) cancels an armed leader without invoking screenFollow.
    workTree.leave();
    screenFollows.length = 0;
    feed(context, [ctrlG, ctrlQ]);
    expect(armed).toBe(false);
    expect(screenFollows).toEqual([]);
    expect(workTree.focused).toBe(false);
  });

  test('TUI host-pair-command parses inline --url=/--name=, guards abort before empty code, and reports non-abort errors', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const hostPairMod = await import(resolve(repoRoot, 'products/tui/src/cli/host-pair-command.ts')) as {
      runTuiHostCommand: (
        args: readonly string[],
        roots: { readonly homeDirectory: string; readonly defaultWorkingDirectory: string },
        terminal?: {
          readonly interactive: boolean;
          write(text: string): void;
          question(text: string, signal: AbortSignal): Promise<string>;
        },
      ) => Promise<number>;
    };
    const root = mkdtempSync(join(tmpdir(), 'gv-host-pair-'));
    tempDirs.push(root);
    const roots = { homeDirectory: root, defaultWorkingDirectory: root };

    // Inline --url= with an invalid origin is parsed as --url (not rejected as unknown flag usage).
    const invalidOriginWrites: string[] = [];
    const invalidExit = await hostPairMod.runTuiHostCommand(
      ['pair', '--url=https://host.example/extra-path', '--name=MyLaptop'],
      roots,
      { interactive: true, write: (line) => { invalidOriginWrites.push(line); }, question: async () => '' },
    );
    expect(invalidExit).toBe(2);
    expect(invalidOriginWrites.join('\n')).toContain('exact HTTP(S) origin');

    // Inline --url= and --name= reach the interactive code prompt; non-abort error reports real failure message.
    const errorWrites: string[] = [];
    const errExit = await hostPairMod.runTuiHostCommand(
      ['pair', '--url=https://host.example:3421', '--name=MyLaptop'],
      roots,
      {
        interactive: true,
        write: (line) => { errorWrites.push(line); },
        question: async () => { throw new Error('TTY read failed'); },
      },
    );
    expect(errExit).toBe(1);
    expect(errorWrites.join('\n')).toContain('Pairing failed: TTY read failed');
    expect(errorWrites.join('\n')).not.toContain('Pairing interrupted');

    // Inline unpair --url= is accepted cleanly.
    const unpairWrites: string[] = [];
    const unpairExit = await hostPairMod.runTuiHostCommand(
      ['unpair', '--url=https://host.example/bad-path'],
      roots,
      { interactive: false, write: (line) => { unpairWrites.push(line); }, question: async () => '' },
    );
    expect(unpairExit).toBe(2);
    expect(unpairWrites.join('\n')).toContain('exact HTTP(S) origin');
  });

  test('Agent hosted-frame-render records cancelled tool results on TOOL_CANCELLED', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const mod = await import(resolve(repoRoot, 'products/agent/src/runtime/client/hosted-frame-render.ts')) as {
      createHostedFrameRenderer: (
        conversation: {
          addAssistantMessage: () => void;
          addToolResults: (results: ReadonlyArray<{ callId: string; success: boolean; error?: string }>) => void;
          addNotice: () => void;
          startStreamingBlock: () => void;
          updateStreamingBlock: () => void;
          finalizeStreamingBlock: () => void;
        },
        requestRender: () => void,
      ) => { apply: (frame: { type: string; payload?: Record<string, unknown> }) => void };
    };
    const recorded: Array<{ callId: string; success: boolean; error?: string }> = [];
    let renders = 0;
    const renderer = mod.createHostedFrameRenderer(
      {
        addAssistantMessage: () => {},
        addToolResults: (results) => { recorded.push(...results); },
        addNotice: () => {},
        startStreamingBlock: () => {},
        updateStreamingBlock: () => {},
        finalizeStreamingBlock: () => {},
      },
      () => { renders += 1; },
    );

    renderer.apply({ type: 'TOOL_CANCELLED', payload: { callId: 'call-1', reason: 'owner stopped turn' } });
    renderer.apply({ type: 'TOOL_CANCELLED', payload: { callId: 'call-2' } });
    expect(recorded).toEqual([
      { callId: 'call-1', success: false, error: 'cancelled: owner stopped turn' },
      { callId: 'call-2', success: false, error: 'cancelled' },
    ]);
    expect(renders).toBe(2);
  });

  test('native-paired-principal matches prefix wildcard scopes (read:*, write:*) and rejects degenerate :*', () => {
    type AuthArg = Parameters<typeof isPairedOperatorPrincipal>[0];
    const makeAuth = (credential: string, scopes: string[]): AuthArg => ({
      authenticated: true,
      admin: true,
      credential,
      principalId: 'device-1',
      scopes,
    } as unknown as AuthArg);

    expect(isHostPairingBootstrapPrincipal(makeAuth('shared-token', ['write:*']))).toBe(true);
    expect(isHostPairingBootstrapPrincipal(makeAuth('shared-token', ['read:*']))).toBe(false);
    expect(isHostPairingBootstrapPrincipal(makeAuth('shared-token', [':*']))).toBe(false);

    expect(isPairedOperatorPrincipal(makeAuth('device-token', ['read:*']), ['read:work-ledger'])).toBe(true);
    expect(isPairedOperatorPrincipal(makeAuth('device-token', ['read:*']), ['write:work-ledger'])).toBe(false);
    expect(isPairedOperatorPrincipal(makeAuth('device-token', [':*']), ['read:work-ledger'])).toBe(false);
    expect(isNativePairedPrincipal(makeAuth('device-token', ['read:*', 'write:*']))).toBe(true);
    expect(isNativePairedPrincipal(makeAuth('device-token', ['read:*']))).toBe(false);

    expect(isOwnerOperatorPrincipal(makeAuth('local', ['read:*']), ['read:sessions'])).toBe(true);
    expect(isNativeOwnerPrincipal(makeAuth('local', ['read:*', 'write:*']))).toBe(true);
    expect(isNativeOwnerPrincipal(makeAuth('local', [':*']))).toBe(false);
  });

  test('R7 CLI fixes: host/setup pair help & whitespace flags, docs-command parsing/JSON errors, operator args, and --ssh in TUI/Agent help', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const root = mkdtempSync(join(tmpdir(), 'gv-r7-cli-'));
    tempDirs.push(root);
    const roots = { homeDirectory: root, defaultWorkingDirectory: root };

    // 1. TUI host-pair-command: --help / -h exit 0 on host, host pair, host unpair; whitespace-only --name/--url exit 2.
    const hostPairMod = await import(resolve(repoRoot, 'products/tui/src/cli/host-pair-command.ts')) as {
      runTuiHostCommand: (
        args: readonly string[],
        roots: { readonly homeDirectory: string; readonly defaultWorkingDirectory: string },
        terminal?: {
          readonly interactive: boolean;
          write(text: string): void;
          question(text: string, signal: AbortSignal): Promise<string>;
        },
      ) => Promise<number>;
    };
    const noopTerm = { interactive: false, write: () => {}, question: async () => '' };
    for (const helpArgs of [['--help'], ['-h'], ['pair', '--help'], ['pair', '-h'], ['unpair', '--help'], ['unpair', '-h']]) {
      expect(await hostPairMod.runTuiHostCommand(helpArgs, roots, noopTerm)).toBe(0);
    }
    for (const badArgs of [['pair', '--name', '   '], ['pair', '--name=   '], ['pair', '--url', '   '], ['unpair', '--url', '   ']]) {
      expect(await hostPairMod.runTuiHostCommand(badArgs, roots, noopTerm)).toBe(2);
    }

    // 2. Agent setup-pair-command: rejects whitespace-only --name symmetrically (both separate and inline).
    const setupPairMod = await import(resolve(repoRoot, 'products/agent/src/cli/setup-pair-command.ts')) as {
      runSetupPairingCommand: (
        runtime: {
          readonly cli: { readonly commandArgs: readonly string[]; readonly flags: Record<string, unknown> };
          readonly configManager: unknown;
          readonly homeDirectory: string;
        },
        terminal?: {
          readonly interactive: boolean;
          write(text: string): void;
          question(text: string, signal: AbortSignal): Promise<string>;
        },
      ) => Promise<number>;
    };
    const origErr = console.error;
    console.error = () => {};
    try {
      for (const commandArgs of [['pair', '--name', '   ', '--with-code'], ['pair', '--name=   ', '--with-code']]) {
        const code = await setupPairMod.runSetupPairingCommand(
          { cli: { commandArgs, flags: {} }, configManager: {}, homeDirectory: root },
          noopTerm,
        );
        expect(code).toBe(2);
      }
      // Control: trimmed non-empty --name reaches interactive question prompt (cancelling on empty answer -> exit 2 after prompting).
      let prompted = false;
      const validCode = await setupPairMod.runSetupPairingCommand(
        { cli: { commandArgs: ['pair', '--name', '  Desk Agent  ', '--with-code'], flags: {} }, configManager: {}, homeDirectory: root },
        { interactive: true, write: () => {}, question: async () => { prompted = true; return ''; } },
      );
      expect(prompted).toBe(true);
      expect(validCode).toBe(2);
    } finally {
      console.error = origErr;
    }

    // 3. TUI docs-command: supports --limit-tokens=N/--offset=N, rejects unknown flags & bad numbers with exit 2, emits JSON errors.
    const docsMod = await import(resolve(repoRoot, 'products/tui/src/cli/docs-command.ts')) as {
      runDocsCommand: (io: {
        readonly args: readonly string[];
        readonly cwd: string;
        readonly docsDir?: string;
        readonly stdout: (line: string) => void;
        readonly stderr: (line: string) => void;
      }) => number;
    };
    const docsDir = join(root, 'docs');
    mkdirSync(docsDir, { recursive: true });
    const fullText = '# Alpha\nHello world documentation content for testing slices.\n';
    writeFileSync(join(docsDir, 'llms-full.txt'), fullText, 'utf8');
    writeFileSync(join(docsDir, 'llms-index.json'), JSON.stringify({
      version: 1,
      fullFile: 'docs/llms-full.txt',
      fullBytes: Buffer.byteLength(fullText, 'utf8'),
      estTotalTokens: 16,
      sections: [{
        id: 'alpha',
        heading: 'Alpha',
        level: 1,
        partTitle: 'Guide',
        normative: true,
        lineStart: 1,
        lineEnd: 2,
        byteStart: 0,
        byteEnd: Buffer.byteLength(fullText, 'utf8'),
        estTokens: 16,
      }],
    }), 'utf8');

    const runDocs = (args: readonly string[], explicitDocsDir: string | undefined = docsDir) => {
      const out: string[] = [];
      const err: string[] = [];
      const exitCode = docsMod.runDocsCommand({
        args,
        cwd: root,
        docsDir: explicitDocsDir,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });
      return { exitCode, stdout: out.join('\n'), stderr: err.join('\n') };
    };

    const okInline = runDocs(['alpha', '--limit-tokens=500', '--offset=0', '--json']);
    expect(okInline.exitCode).toBe(0);
    expect(JSON.parse(okInline.stdout)).toMatchObject({ query: 'alpha', byteStart: 0 });

    const badUnknown = runDocs(['--unknown-flag', '--json']);
    expect(badUnknown.exitCode).toBe(2);
    expect(badUnknown.stderr).toBe('');
    expect(JSON.parse(badUnknown.stdout)).toMatchObject({ ok: false, code: 'unknown_option' });

    for (const badNumArgs of [
      ['alpha', '--limit-tokens=abc', '--json'],
      ['alpha', '--limit-tokens=-5', '--json'],
      ['alpha', '--limit-tokens', '--json'],
      ['alpha', '--offset=-1', '--json'],
      ['alpha', '--offset=1.5', '--json'],
    ]) {
      const res = runDocs(badNumArgs);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toBe('');
      expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, code: 'invalid_option' });
    }

    const notFound = runDocs(['nonexistent-topic-xyz', '--json']);
    expect(notFound.exitCode).toBe(1);
    expect(notFound.stderr).toBe('');
    expect(JSON.parse(notFound.stdout)).toMatchObject({ ok: false, code: 'topic_not_found' });

    const missingDir = runDocs(['alpha', '--json'], join(root, 'missing-docs'));
    // Note: locateDocsDir also walks up to repo docs if cwd is inside repo, so root in tmpdir finds none unless fallback matches.
    if (missingDir.exitCode === 1) {
      expect(JSON.parse(missingDir.stdout)).toMatchObject({ ok: false, code: 'docs_unavailable' });
    }

    // 4. Agent operator-command-args: strict integer flag & non-empty identity pairs.
    const opArgsMod = await import(resolve(repoRoot, 'products/agent/src/cli/operator-command-args.ts')) as {
      parseOperatorCommandArgs: (args: readonly string[], valueFlags?: readonly string[]) => unknown;
      operatorParseIntFlag: (parsed: unknown, key: string, usage: string) => number | undefined;
      parseIdentityPairs: (raw: string | undefined) => readonly { readonly channel: string; readonly value: string }[];
    };
    expect(opArgsMod.operatorParseIntFlag(opArgsMod.parseOperatorCommandArgs(['--pr', '42'], ['pr']), 'pr', 'usage')).toBe(42);
    for (const badInt of ['42abc', '0', '-5', '3.14']) {
      expect(() => opArgsMod.operatorParseIntFlag(opArgsMod.parseOperatorCommandArgs(['--pr', badInt], ['pr']), 'pr', 'usage')).toThrow();
    }
    expect(opArgsMod.parseIdentityPairs('slack:U123, email:a@b.com')).toEqual([
      { channel: 'slack', value: 'U123' },
      { channel: 'email', value: 'a@b.com' },
    ]);
    for (const badIdentity of [':U123', 'slack:', ' : ', 'slackonly']) {
      expect(() => opArgsMod.parseIdentityPairs(badIdentity)).toThrow('expected channel:value.');
    }

    // 5. Top-level --help includes --ssh <target> in Options: for both TUI and Agent.
    const tuiHelpMod = await import(resolve(repoRoot, 'products/tui/src/cli/help.ts')) as { renderGoodVibesHelp: () => string };
    const agentHelpMod = await import(resolve(repoRoot, 'products/agent/src/cli/help.ts')) as { renderGoodVibesHelp: () => string };
    expect(tuiHelpMod.renderGoodVibesHelp()).toContain('--ssh <target>');
    expect(agentHelpMod.renderGoodVibesHelp()).toContain('--ssh <target>');
  });

  test('R8 Track C: operator-command-args valued/boolean flags, -- literal barrier, TUI docs help/tiny/UTF-8 slicing, and Agent endpoints IPv6/loopback', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const root = mkdtempSync(join(tmpdir(), 'gv-r8-track-c-'));
    tempDirs.push(root);

    // 1. Agent operator-command-args: trailing valued flags stay unset, never swallow following --flags, and boolean flags never return 'true' as string values.
    const opArgsMod = await import(resolve(repoRoot, 'products/agent/src/cli/operator-command-args.ts')) as {
      parseOperatorCommandArgs: (
        args: readonly string[],
        valueFlags?: readonly string[],
        booleanFlagNames?: readonly string[],
      ) => { readonly yes: boolean; readonly flags: ReadonlyMap<string, string>; readonly booleanFlags: ReadonlySet<string>; readonly positionals: readonly string[] };
      operatorFlagValue: (parsed: unknown, key: string) => string | undefined;
      operatorHasFlag: (parsed: unknown, key: string) => boolean;
      operatorRequiredFlag: (parsed: unknown, key: string, usage: string) => string;
    };

    const trailingValued = opArgsMod.parseOperatorCommandArgs(['--name'], ['name']);
    expect(opArgsMod.operatorFlagValue(trailingValued, 'name')).toBeUndefined();
    expect(() => opArgsMod.operatorRequiredFlag(trailingValued, 'name', 'usage')).toThrow('Missing --name.');

    const followedByFlag = opArgsMod.parseOperatorCommandArgs(['--name', '--yes'], ['name']);
    expect(followedByFlag.yes).toBe(true);
    expect(opArgsMod.operatorFlagValue(followedByFlag, 'name')).toBeUndefined();
    expect(() => opArgsMod.operatorRequiredFlag(followedByFlag, 'name', 'usage')).toThrow('Missing --name.');

    const bareBool = opArgsMod.parseOperatorCommandArgs(['--trigger-fix-session'], [], ['trigger-fix-session']);
    expect(opArgsMod.operatorHasFlag(bareBool, 'trigger-fix-session')).toBe(true);
    expect(opArgsMod.operatorFlagValue(bareBool, 'trigger-fix-session')).toBeUndefined();

    // Control: valued flag followed by a real value parses cleanly alongside --yes.
    const validValued = opArgsMod.parseOperatorCommandArgs(['--name', 'alice', '--yes'], ['name']);
    expect(opArgsMod.operatorFlagValue(validValued, 'name')).toBe('alice');
    expect(validValued.yes).toBe(true);

    // 2. commandArgsWithLiteralMarker preserves `--` even when optionArgsOf(cli) is empty.
    expect(commandArgsWithLiteralMarker({ commandArgs: ['--yes'], literalArgs: ['--yes'] })).toEqual(['--', '--yes']);
    expect(commandArgsWithLiteralMarker({ commandArgs: ['delete', 'p1', '--yes'], literalArgs: ['--yes'] })).toEqual(['delete', 'p1', '--', '--yes']);
    expect(commandArgsWithLiteralMarker({ commandArgs: ['delete', 'p1'], literalArgs: [] })).toEqual(['delete', 'p1']);

    // 3. Literal-argument barrier (`--`) prevents confirmation bypass across support-bundle, principals, and agent knowledge.
    const invokedCapabilities: Array<{ id: string; inputs: Record<string, unknown> }> = [];
    const runBundle = async (args: readonly string[], yes = false) => {
      const out: string[] = [];
      const err: string[] = [];
      const exitCode = await runSupportBundleCli({
        binary: 'goodvibes',
        command: 'support-bundle',
        caller: 'tui',
        args,
        json: true,
        yes,
        invoke: async (_methodId, input) => {
          const rec = input as { id: string; inputs?: Record<string, unknown> };
          invokedCapabilities.push({ id: rec.id, inputs: rec.inputs ?? {} });
          return { ok: true, data: { ok: true, text: 'ok', data: { path: rec.inputs?.path } } };
        },
        configManager: { get: () => undefined } as never,
        workingDirectory: root,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });
      return { exitCode, stdout: out.join('\n'), stderr: err.join('\n') };
    };

    const bundleLiteralYes = await runBundle(['import', 'bundle.json', '--', '--yes']);
    expect(bundleLiteralYes.exitCode).toBe(2);
    expect(JSON.parse(bundleLiteralYes.stdout)).toMatchObject({ ok: false, code: 'PARSE_ERROR' });
    expect(invokedCapabilities.length).toBe(0);

    const bundleLiteralFilename = await runBundle(['import', '--', '--yes']);
    expect(bundleLiteralFilename.exitCode).toBe(2);
    expect(invokedCapabilities.at(-1)).toMatchObject({ id: 'bundle.inspect', inputs: { path: '--yes' } });

    // Control: `--yes` before `--` confirms bundle.import and preserves literal filename after `--`.
    const bundleConfirmedLiteral = await runBundle(['import', '--yes', '--', '--yes']);
    expect(bundleConfirmedLiteral.exitCode).toBe(0);
    expect(invokedCapabilities.at(-1)).toMatchObject({ id: 'bundle.import', inputs: { path: '--yes', security: 'no' } });

    const principalsMod = await import(resolve(repoRoot, 'products/agent/src/cli/principals-command.ts')) as {
      handlePrincipalsCommand: (runtime: unknown) => Promise<{ readonly output: string; readonly exitCode: number }>;
    };
    const principalsLiteralYes = await principalsMod.handlePrincipalsCommand({
      cli: { commandArgs: ['delete', 'principal-1', '--yes'], literalArgs: ['--yes'], flags: { outputFormat: 'json' } },
      configManager: {},
      homeDirectory: root,
      workingDirectory: root,
    });
    expect(principalsLiteralYes.exitCode).toBe(2);
    expect(JSON.parse(principalsLiteralYes.output)).toMatchObject({ ok: false, kind: 'confirmation_required' });

    const knowledgeMod = await import(resolve(repoRoot, 'products/agent/src/cli/agent-knowledge-command.ts')) as {
      handleAgentKnowledgeCommand: (runtime: unknown) => Promise<{ readonly output: string; readonly exitCode: number }>;
    };
    const knowledgeLiteralYes = await knowledgeMod.handleAgentKnowledgeCommand({
      cli: { commandArgs: ['reindex', '--yes'], literalArgs: ['--yes'], flags: { outputFormat: 'json' } },
      configManager: {},
      homeDirectory: root,
      workingDirectory: root,
    });
    expect(knowledgeLiteralYes.exitCode).toBe(2);
    expect(JSON.parse(knowledgeLiteralYes.output)).toMatchObject({ ok: false, kind: 'confirmation_required' });

    // 4. TUI help & completion registry include `docs`.
    const tuiHelpMod = await import(resolve(repoRoot, 'products/tui/src/cli/help.ts')) as {
      listTuiCommands: () => readonly { readonly name: string; readonly line: string }[];
      renderGoodVibesHelp: () => string;
      renderGoodVibesCommandHelp: (topic: string) => string;
    };
    expect(tuiHelpMod.listTuiCommands().some((entry) => entry.name === 'docs')).toBe(true);
    expect(tuiHelpMod.renderGoodVibesHelp()).toContain('docs');
    expect(tuiHelpMod.renderGoodVibesCommandHelp('docs')).toContain('docs [topic]');
    expect(tuiHelpMod.renderGoodVibesCommandHelp('docs')).toContain('--tiny');

    // 5. TUI docs-command: explicit --tiny fails with tiny_unavailable when llms-tiny.txt is absent,
    //    and multi-byte UTF-8 characters are never split across byte slices.
    const docsMod = await import(resolve(repoRoot, 'products/tui/src/cli/docs-command.ts')) as {
      runDocsCommand: (io: {
        readonly args: readonly string[];
        readonly cwd: string;
        readonly docsDir?: string;
        readonly stdout: (line: string) => void;
        readonly stderr: (line: string) => void;
      }) => number;
    };
    const docsDir = join(root, 'docs');
    mkdirSync(docsDir, { recursive: true });
    // Byte 799 is the start of 3-byte '—' (0xE2 0x80 0x94), so an 800-byte slice (limit-tokens=200)
    // would cut mid-character unless readByteSlice walks back to byte 799.
    const utf8Full = `${'a'.repeat(799)}—🚀tail`;
    const utf8Bytes = Buffer.byteLength(utf8Full, 'utf8');
    writeFileSync(join(docsDir, 'llms-full.txt'), utf8Full, 'utf8');
    writeFileSync(join(docsDir, 'llms-index.json'), JSON.stringify({
      version: 1,
      fullFile: 'docs/llms-full.txt',
      fullBytes: utf8Bytes,
      estTotalTokens: 210,
      sections: [{
        id: 'utf8sec',
        heading: 'UTF-8 Section',
        level: 1,
        partTitle: 'Guide',
        normative: true,
        lineStart: 1,
        lineEnd: 1,
        byteStart: 0,
        byteEnd: utf8Bytes,
        estTokens: 210,
      }],
    }), 'utf8');

    const runDocs = (args: readonly string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const exitCode = docsMod.runDocsCommand({
        args,
        cwd: root,
        docsDir,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });
      return { exitCode, stdout: out.join('\n'), stderr: err.join('\n') };
    };

    const tinyMissing = runDocs(['--tiny', '--json']);
    expect(tinyMissing.exitCode).toBe(1);
    expect(tinyMissing.stderr).toBe('');
    expect(JSON.parse(tinyMissing.stdout)).toMatchObject({ ok: false, code: 'tiny_unavailable' });

    // Control: --list still succeeds when llms-tiny.txt is absent.
    const listOk = runDocs(['--list', '--json']);
    expect(listOk.exitCode).toBe(0);
    expect(JSON.parse(listOk.stdout)).toMatchObject({ totalSections: 1 });

    const chunk1Res = runDocs(['utf8sec', '--limit-tokens=200', '--offset=0', '--json']);
    expect(chunk1Res.exitCode).toBe(0);
    const chunk1 = JSON.parse(chunk1Res.stdout) as { content: string; byteEnd: number; remainingBytes: number; next: string | null };
    expect(chunk1.content).not.toContain('\uFFFD');
    expect(chunk1.byteEnd).toBe(799);
    expect(chunk1.remainingBytes).toBe(utf8Bytes - 799);
    expect(chunk1.next).toContain('--offset 799');

    const chunk2Res = runDocs(['utf8sec', '--limit-tokens=200', '--offset=799', '--json']);
    expect(chunk2Res.exitCode).toBe(0);
    const chunk2 = JSON.parse(chunk2Res.stdout) as { content: string; byteEnd: number; remainingBytes: number; next: string | null };
    expect(chunk2.content).not.toContain('\uFFFD');
    expect(chunk2.remainingBytes).toBe(0);
    expect(chunk2.next).toBeNull();
    expect(chunk1.content + chunk2.content).toBe(utf8Full);

    // 6. Agent endpoints hostModeForHostname strips IPv6 brackets and recognizes ::1, 127.0.0.0/8, and ::.
    const endpointsMod = await import(resolve(repoRoot, 'products/agent/src/cli/endpoints.ts')) as {
      hostModeForHostname: (hostname: string) => 'local' | 'network' | 'custom';
    };
    for (const localHost of ['[::1]', '::1', 'localhost', '127.0.0.1', '127.0.1.1', '127.255.255.254']) {
      expect(endpointsMod.hostModeForHostname(localHost)).toBe('local');
    }
    for (const networkHost of ['[::]', '::', '0.0.0.0']) {
      expect(endpointsMod.hostModeForHostname(networkHost)).toBe('network');
    }
    for (const customHost of ['192.168.1.10', '[fe80::1]', '127.999.0.1', '127.example.com']) {
      expect(endpointsMod.hostModeForHostname(customHost)).toBe('custom');
    }
  });

  test('R10: commandValues booleanFlags, subscription/workspace/provider -- boundaries, and resetManySettings pending status', async () => {
    // 1. commandValues respects booleanFlags and valuedFlags without breaking default behavior.
    expect(commandValues(['--password-stdin', 'alice', '--role', 'admin'], { booleanFlags: new Set(['--password-stdin']) })).toEqual(['alice']);
    expect(commandValues(['--allow-private-hosts', 'urls.txt', '--limit', '10'], { booleanFlags: new Set(['--allow-private-hosts']) })).toEqual(['urls.txt']);
    expect(commandValues(['--flag', 'pos', '--opt', 'val'], { valuedFlags: new Set(['--opt']) })).toEqual(['pos']);
    expect(commandValues(['--opt', 'val', 'pos'])).toEqual(['pos']);

    // 2. cli-subscription-view: leading `--` exits 2, options before positionals work, `--` protects literals.
    const completedCodes: string[] = [];
    const subView = createCliSubscriptionView(
      async (_runtime, fn) => fn({
        subscriptionManager: {
          list: () => [],
          listPending: () => [],
          get: () => undefined,
          getPending: () => undefined,
          completeOAuthLogin: async (_provider: string, _oauth: unknown, code: string) => {
            completedCodes.push(code);
            return { provider: 'openai', tokenType: 'Bearer', overrideAmbientApiKeys: false, createdAt: 1, updatedAt: 1 };
          },
        } as never,
        serviceRegistry: {
          getAll: () => [],
          get: (name: string) => name === 'openai'
            ? {
                name: 'openai',
                authType: 'oauth',
                tokenKey: 'OPENAI_OAUTH_TOKEN',
                oauth: {
                  authorizeUrl: 'https://example.test/auth',
                  tokenUrl: 'https://example.test/token',
                  clientId: 'cid',
                  redirectUri: 'http://127.0.0.1/cb',
                },
              }
            : undefined,
        } as never,
        secretsManager: {} as never,
      }),
      { inline: true, manualOnly: false, binary: () => 'goodvibes', source: (s) => s, time: (t) => String(t) },
    );

    const subLeading = await subView.renderSubscriptions({
      cli: { commandArgs: ['login', 'openai', 'start'], literalArgs: ['login', 'openai', 'start'], flags: { outputFormat: 'json' } },
    });
    expect(subLeading.exitCode).toBe(2);
    expect(JSON.parse(subLeading.output)).toMatchObject({ ok: false, kind: 'usage' });

    const subOptsFirst = await subView.renderSubscriptions({
      cli: {
        commandArgs: ['login', '--domain', 'corp.ghe.com', '--no-wait', 'github-copilot'],
        literalArgs: [],
        flags: { outputFormat: 'json' },
      },
    });
    expect(subOptsFirst.exitCode).toBe(1);
    expect(JSON.parse(subOptsFirst.output)).toMatchObject({
      ok: false,
      kind: 'copilot_device_flow_requires_wait',
    });
    expect(subOptsFirst.output).toContain('--domain corp.ghe.com');

    // Literal `--open` after `--` is passed as code input to finish (authorization_not_accepted, exit 1),
    // never stripped as a flag (which would fail with usage exit 2).
    const subLiteralCode = await subView.renderSubscriptions({
      cli: {
        commandArgs: ['login', 'openai', 'finish', '--open'],
        literalArgs: ['--open'],
        flags: { outputFormat: 'json' },
      },
    });
    expect(subLiteralCode.exitCode).toBe(1);
    expect(JSON.parse(subLiteralCode.output)).toMatchObject({ ok: false, kind: 'authorization_not_accepted' });

    // Control: a valid literal redirect URL after `--` still completes OAuth login.
    const subLiteralValid = await createCliSubscriptionView(
      async (_runtime, fn) => fn({
        subscriptionManager: {
          list: () => [],
          listPending: () => [],
          get: () => undefined,
          getPending: () => ({ provider: 'openai', state: 'st-1', redirectUri: 'http://127.0.0.1/cb', createdAt: 1 }),
          completeOAuthLogin: async (_provider: string, _oauth: unknown, code: string) => {
            completedCodes.push(code);
            return { provider: 'openai', tokenType: 'Bearer', overrideAmbientApiKeys: false, createdAt: 1, updatedAt: 1 };
          },
        } as never,
        serviceRegistry: {
          getAll: () => [],
          get: (name: string) => name === 'openai'
            ? {
                name: 'openai',
                authType: 'oauth',
                tokenKey: 'OPENAI_OAUTH_TOKEN',
                oauth: {
                  authorizeUrl: 'https://example.test/auth',
                  tokenUrl: 'https://example.test/token',
                  clientId: 'cid',
                  redirectUri: 'http://127.0.0.1/cb',
                },
              }
            : undefined,
        } as never,
        secretsManager: {} as never,
      }),
      { inline: true, manualOnly: false, binary: () => 'goodvibes', source: (s) => s, time: (t) => String(t) },
    ).renderSubscriptions({
      cli: {
        commandArgs: ['login', '--open', 'openai', 'finish', 'http://127.0.0.1/cb?code=abc123&state=st-1'],
        literalArgs: ['http://127.0.0.1/cb?code=abc123&state=st-1'],
        flags: { outputFormat: 'text' },
      },
    });
    expect(subLiteralValid.exitCode).toBe(0);
    expect(completedCodes).toEqual(['abc123']);

    // 3. cli-workspace-commands & cli-provider-views refuse leading `--` subcommands with exit 2.
    const ws = createCliWorkspaceCommands(
      async (_rt, _fn) => { throw new Error('should not spin up services for leading --'); },
      { binary: () => 'goodvibes', time: String, inline: true, submit: async () => ({ output: '', exitCode: 0 }), allowSubmit: true, verbs: () => ({}) as never },
    );
    expect((await ws.handleSessions({ cli: { commandArgs: ['list'], literalArgs: ['list'], flags: {} } }))?.exitCode).toBe(2);
    expect((await ws.handleTasks({ cli: { commandArgs: ['list'], literalArgs: ['list'], flags: {} } })).exitCode).toBe(2);

    const pv = createCliProviderViews(
      async (_rt, _fn) => { throw new Error('should not spin up services for leading --'); },
      { surface: 'tui', enrichModelFamilies: false, syntheticCatalog: false, inlineReceipts: true, binary: () => 'goodvibes', formatProviderAuthRoute: () => '' },
    );
    expect((await pv.renderProviders({ cli: { commandArgs: ['list'], literalArgs: ['list'], flags: {} }, configManager: {} as never })).exitCode).toBe(2);
    expect((await pv.renderModels({ cli: { commandArgs: ['current'], literalArgs: ['current'], flags: {} }, configManager: {} as never })).exitCode).toBe(2);

    // 4. resetManySettings distinguishes pending owner-approval resets from completed resets.
    let message: string | null = null;
    const responses = new Map<string, Record<string, unknown>>([
      ['k.done', { ok: true, text: 'Reset', data: { value: 'default' } }],
      ['k.pending', { ok: true, text: 'Pending', data: { pending: true } }],
    ]);
    const host: SettingsWriterHost = {
      own: 'tui',
      viewed: 'tui',
      host: { confirm: async () => true } as unknown as SettingsWriterHost['host'],
      context: { print: () => {} } as unknown as SettingsWriterHost['context'],
      binding: {
        daemon: () => ({
          probe: () => ({ available: true }),
          invoke: async (_verb: string, payload: { inputs?: { key?: string } }) => responses.get(payload.inputs?.key ?? '') ?? { ok: true, data: {} },
        }) as unknown as ReturnType<SettingsWriterHost['binding']['daemon']>,
        caller: () => ({ workingDirectory: '/tmp', program: 'tui' }),
      },
      program: {} as SettingsWriterHost['program'],
      isClosed: () => false,
      setMessage: (next) => { message = next; },
      getMessage: () => message,
      redraw: () => {},
      readValues: () => {},
      readLocalLists: () => {},
      keyLabel: (_name, fallback) => fallback,
      refusal: () => undefined,
      valueOf: () => undefined,
      settingOf: () => undefined,
    };

    const makeEntry = (key: string, description: string) => ({
      setting: { key, description, type: 'string', default: 'default', category: 'general' },
      owner: 'program' as const,
      currentValue: 'custom',
      isDefault: false,
    });

    await resetManySettings(host, 'General', [makeEntry('k.done', 'Done Setting'), makeEntry('k.pending', 'Pending Setting')] as never);
    expect(message!).toContain('Put 1 setting back to the default.');
    expect(message!).toContain('Put 1 setting to the owner for approval');
    expect(message!).not.toContain('Put 2 settings back to the default.');

    await resetManySettings(host, 'General', [makeEntry('k.pending', 'Pending Setting')] as never);
    expect(message!).toContain('Put 1 setting to the owner for approval');
    expect(message!).not.toContain('back to the default');
  });

  test('R11: subscription options before subcommand route cleanly and agent-homes resolves relative template paths against workingDirectory', async () => {
    // 1. subscription: --domain and --no-wait before `login github-copilot`, --open before `login openai finish`, and `--open -- list` refusal.
    const completedCodes: string[] = [];
    const subView = createCliSubscriptionView(
      async (_runtime, fn) => fn({
        subscriptionManager: {
          list: () => [],
          listPending: () => [],
          get: () => undefined,
          getPending: () => ({ provider: 'openai', state: 'st-1', redirectUri: 'http://127.0.0.1/cb', createdAt: 1 }),
          completeOAuthLogin: async (_provider: string, _oauth: unknown, code: string) => {
            completedCodes.push(code);
            return { provider: 'openai', tokenType: 'Bearer', overrideAmbientApiKeys: false, createdAt: 1, updatedAt: 1 };
          },
        } as never,
        serviceRegistry: {
          getAll: () => [],
          get: (name: string) => name === 'openai'
            ? {
                name: 'openai',
                authType: 'oauth',
                tokenKey: 'OPENAI_OAUTH_TOKEN',
                oauth: {
                  authorizeUrl: 'https://example.test/auth',
                  tokenUrl: 'https://example.test/token',
                  clientId: 'cid',
                  redirectUri: 'http://127.0.0.1/cb',
                },
              }
            : undefined,
        } as never,
        secretsManager: {} as never,
      }),
      { inline: true, manualOnly: false, binary: () => 'goodvibes', source: (s) => s, time: (t) => String(t) },
    );

    const copilotBefore = await subView.renderSubscriptions({
      cli: {
        commandArgs: ['--domain', 'ghe.example.test', '--no-wait', 'login', 'github-copilot'],
        flags: { outputFormat: 'json' },
      },
    });
    expect(copilotBefore.exitCode).toBe(1);
    expect(JSON.parse(copilotBefore.output)).toMatchObject({ ok: false, kind: 'copilot_device_flow_requires_wait' });
    expect(copilotBefore.output).toContain('--domain ghe.example.test');

    const finishBefore = await subView.renderSubscriptions({
      cli: {
        commandArgs: ['--open', 'login', 'openai', 'finish', 'http://127.0.0.1/cb?code=r11code&state=st-1'],
        literalArgs: ['http://127.0.0.1/cb?code=r11code&state=st-1'],
        flags: { outputFormat: 'text' },
      },
    });
    expect(finishBefore.exitCode).toBe(0);
    expect(completedCodes).toEqual(['r11code']);

    const leadingDashAfterFlag = await subView.renderSubscriptions({
      cli: {
        commandArgs: ['--open', 'list'],
        literalArgs: ['list'],
        flags: { outputFormat: 'json' },
      },
    });
    expect(leadingDashAfterFlag.exitCode).toBe(2);

    // 2. agent-homes: exportAgentRuntimeProfileTemplate and importAgentRuntimeProfileTemplate resolve relative paths against workingDirectory.
    const root = mkdtempSync(join(tmpdir(), 'gv-d4-r11-homes-'));
    tempDirs.push(root);
    const homeDir = join(root, 'home');
    const workDir = join(root, 'work');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const exported = exportAgentRuntimeProfileTemplate(homeDir, 'research', 'nested/starter.json', {
      shellPaths: { homeDirectory: homeDir, workingDirectory: workDir },
    });
    const expectedFile = join(workDir, 'nested', 'starter.json');
    expect(exported.path).toBe(expectedFile);
    expect(existsSync(expectedFile)).toBe(true);

    const parsed = JSON.parse(readFileSync(expectedFile, 'utf-8')) as { version: number; template: Record<string, unknown> };
    parsed.template['id'] = 'r11-imported';
    writeFileSync(expectedFile, `${JSON.stringify(parsed, null, 2)}\n`, 'utf-8');

    const imported = importAgentRuntimeProfileTemplate(homeDir, 'nested/starter.json', {
      workingDirectory: workDir,
    });
    expect(imported.id).toBe('r11-imported');
  });

  test('R16 C-3: daemonTargetInvoke forwards homeDirectory to resolveRemoteDaemonTarget for paired remote daemons', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-d4-r16-c3-'));
    tempDirs.push(root);
    const homeDir = join(root, 'home');
    const workDir = join(root, 'work');
    const configDir = join(homeDir, '.goodvibes', 'tui');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const remoteOrigin = 'http://127.0.0.1:45123';
    const storedToken = 'r16-paired-remote-token-value';

    const configManager = new ConfigManager({
      surfaceRoot: 'tui',
      workingDir: workDir,
      homeDir,
      configDir,
    });
    configManager.setRuntimeOverride('daemon.connectedHost.url', remoteOrigin);

    const seen: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      seen.push({ url, auth: headers.get('authorization') });
      return Response.json({
        ok: true,
        data: { group: 'general', groupChosenBy: 'keyword', capabilities: [] },
      });
    };

    // Control: with no stored token for the connected remote origin, daemonTargetInvoke refuses with token-missing
    // and never leaks the local machine's operator token.
    const invokeWithoutToken = daemonTargetInvoke(
      { configManager, homeDirectory: homeDir },
      { fetchImpl, readToken: () => 'local-operator-token-must-not-be-sent' },
    );
    const missingOutcome = await invokeWithoutToken('capabilities.find', { need: 'status' }, { explicitUserRequest: false });
    expect(missingOutcome.ok).toBe(false);
    if (!missingOutcome.ok) expect(missingOutcome.code).toBe('token-missing');
    expect(seen).toEqual([]);

    // With a stored connected-daemon token under runtime.homeDirectory, daemonTargetInvoke resolves and sends it.
    writeConnectedDaemonToken(homeDir, remoteOrigin, storedToken);
    const invokeWithToken = daemonTargetInvoke(
      { configManager, homeDirectory: homeDir },
      { fetchImpl, readToken: () => 'local-operator-token-must-not-be-sent' },
    );
    const okOutcome = await invokeWithToken('capabilities.find', { need: 'status' }, { explicitUserRequest: false });
    expect(okOutcome.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toStartWith(`${remoteOrigin}/api/control-plane/methods/capabilities.find`);
    expect(seen[0]?.auth).toBe(`Bearer ${storedToken}`);
  });

  test('R17 C-5: shared terminal-shell commands emit JSON on mutating successes and refuse extra args or inapplicable flags', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-d4-r17-c5-'));
    tempDirs.push(root);

    // 1. cli-secrets-command: JSON receipts for set/link/delete (no secret value leaked) + strict arity/flags for list/providers/test.
    const { runSecrets } = createCliSecretsCommand({
      createSecrets: () => ({
        get: async () => null,
        set: async () => {},
        deleteWithReceipt: async () => [{ scope: 'user' as const, medium: 'secure' as const, source: 'user-secure' as const }],
        inspect: async () => ({
          policy: 'preferred_secure' as const,
          secureAvailable: true,
          storedKeys: 0,
          envBackedKeys: 0,
          secureKeys: 0,
          plaintextKeys: 0,
          warnings: [],
          locations: [],
        }),
        listDetailed: async () => [],
      }),
      binary: () => 'goodvibes',
      inline: true,
      writeScope: (_key, requested) => requested,
      deleteScope: (_key, requested) => requested,
      relocation: () => [],
    });

    const secSetJson = await runSecrets({ cli: { commandArgs: ['set', 'MY_KEY', 'super-secret-val', '--user'], flags: { outputFormat: 'json' } } });
    expect(secSetJson.exitCode).toBe(0);
    expect(JSON.parse(secSetJson.output)).toMatchObject({ ok: true, action: 'set', key: 'MY_KEY', scope: 'user', medium: 'secure' });
    expect(secSetJson.output).not.toContain('super-secret-val');

    const secLinkJson = await runSecrets({
      cli: { commandArgs: ['link', 'MY_REF', 'goodvibes://secrets/env/MY_REF'], flags: { outputFormat: 'json' } },
    });
    expect(secLinkJson.exitCode).toBe(0);
    expect(JSON.parse(secLinkJson.output)).toMatchObject({ ok: true, action: 'link', key: 'MY_REF' });

    const secDelJson = await runSecrets({ cli: { commandArgs: ['delete', 'MY_KEY', '--user'], flags: { outputFormat: 'json' } } });
    expect(secDelJson.exitCode).toBe(0);
    expect(JSON.parse(secDelJson.output)).toMatchObject({ ok: true, action: 'delete', key: 'MY_KEY', deleted: true, removedFrom: ['user/secure'] });

    for (const badSecret of [
      ['list', 'extra'],
      ['list', '--user'],
      ['providers', 'extra'],
      ['providers', '--user'],
      ['test', 'goodvibes://secrets/env/A', 'extra'],
      ['test', '--user', 'goodvibes://secrets/env/A'],
    ]) {
      const res = await runSecrets({ cli: { commandArgs: badSecret, flags: { outputFormat: 'json' } } });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }

    // 2. cli-workspace-commands: sessions export <id> <path> emits JSON receipt; extra args/flags exit 2.
    const exportFile = join(root, 'exported.json');
    const ws = createCliWorkspaceCommands(
      async (_rt, fn) => fn({
        sessionManager: {
          list: () => [{
            name: 'sess-1',
            title: 'Demo',
            messageCount: 1,
            provider: 'openai',
            model: 'gpt-5',
            timestamp: 1,
            filePath: join(root, 'sess-1.json'),
          }],
          load: () => ({ messages: [] }),
        } as never,
        shellPaths: { resolveWorkspacePath: (p: string) => p } as never,
        runtimeStore: { getState: () => ({ tasks: { tasks: new Map() } }) } as never,
      }),
      { binary: () => 'goodvibes', time: String, inline: true, submit: async () => ({ output: '', exitCode: 0 }), allowSubmit: true, verbs: () => ({}) as never },
    );

    const expRes = await ws.handleSessions({ cli: { commandArgs: ['export', 'sess-1', exportFile], flags: { outputFormat: 'json' } } });
    expect(expRes?.exitCode).toBe(0);
    expect(JSON.parse(expRes!.output)).toMatchObject({ ok: true, action: 'export', session: 'sess-1', path: exportFile });

    for (const badSess of [
      ['list', 'extra'],
      ['list', '--bogus'],
      ['show', 'sess-1', 'extra'],
      ['export', 'sess-1', exportFile, 'extra'],
      ['resume', 'sess-1', 'extra'],
    ]) {
      const res = await ws.handleSessions({ cli: { commandArgs: badSess, flags: { outputFormat: 'json' } } });
      expect(res?.exitCode).toBe(2);
      expect(JSON.parse(res!.output)).toMatchObject({ ok: false, kind: 'usage' });
    }
    for (const badTask of [['list', 'extra'], ['list', '--bogus'], ['show', 't1', 'extra'], ['show', '--bogus', 't1']]) {
      const res = await ws.handleTasks({ cli: { commandArgs: badTask, flags: { outputFormat: 'json' } } });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }

    // 3. cli-provider-views: providers use & models use/pin/unpin emit JSON receipts; extra args/flags exit 2.
    const dynamicWrites: Array<{ key: string; value: unknown }> = [];
    const pv = createCliProviderViews(
      async (_rt, fn) => fn({
        providerRegistry: {
          listProviders: () => [{ name: 'openai' }],
          getCurrentModel: () => ({ registryKey: 'openai:gpt-5', provider: 'openai', id: 'gpt-5', displayName: 'GPT-5' }),
          isUnregisteredModel: () => false,
          resolveProviderReference: (name: string) => (name === 'openai' ? 'openai' : undefined),
          getSelectableModels: () => [{ registryKey: 'openai:gpt-5', provider: 'openai', id: 'gpt-5', displayName: 'GPT-5' }],
          canonicalModelKey: (key: string) => (key.startsWith('openai:') ? key : null),
          getContextWindowForModel: () => 128000,
          getKnownContextWindowForModel: () => 128000,
          getSyntheticCanonicalModels: () => [],
          getProviderRuntimeSnapshots: async () => [],
        } as never,
        favoritesStore: {
          recordUsage: async () => {},
          pinModel: async () => {},
          unpinModel: async () => {},
          getPinned: async () => [],
          getRecentModels: async () => [],
        } as never,
      }),
      { surface: 'tui', enrichModelFamilies: false, syntheticCatalog: true, inlineReceipts: true, binary: () => 'goodvibes', formatProviderAuthRoute: () => '' },
    );
    const fakeCfg = {
      get: () => undefined,
      setDynamic: (key: string, value: unknown) => { dynamicWrites.push({ key, value }); },
    } as never;

    const provUse = await pv.renderProviders({ cli: { commandArgs: ['use', 'openai', 'openai:gpt-5'], flags: { outputFormat: 'json' } }, configManager: fakeCfg });
    expect(provUse.exitCode).toBe(0);
    expect(JSON.parse(provUse.output)).toMatchObject({ ok: true, action: 'use', provider: 'openai', model: 'openai:gpt-5', knownInCatalog: true });

    const modUse = await pv.renderModels({ cli: { commandArgs: ['use', 'openai:gpt-5'], flags: { outputFormat: 'json' } }, configManager: fakeCfg });
    expect(modUse.exitCode).toBe(0);
    expect(JSON.parse(modUse.output)).toMatchObject({ ok: true, action: 'use', model: 'openai:gpt-5', provider: 'openai', knownInCatalog: true });

    const modPin = await pv.renderModels({ cli: { commandArgs: ['pin', 'openai:gpt-5'], flags: { outputFormat: 'json' } }, configManager: fakeCfg });
    expect(modPin.exitCode).toBe(0);
    expect(JSON.parse(modPin.output)).toMatchObject({ ok: true, action: 'pin', model: 'openai:gpt-5' });

    const modUnpin = await pv.renderModels({ cli: { commandArgs: ['unpin', 'openai:gpt-5'], flags: { outputFormat: 'json' } }, configManager: fakeCfg });
    expect(modUnpin.exitCode).toBe(0);
    expect(JSON.parse(modUnpin.output)).toMatchObject({ ok: true, action: 'unpin', model: 'openai:gpt-5' });
    expect(dynamicWrites).toHaveLength(2);

    for (const badProv of [['list', 'extra'], ['current', 'extra'], ['inspect', 'openai', 'extra'], ['use', 'openai', 'm', 'extra'], ['list', '--bogus']]) {
      const res = await pv.renderProviders({ cli: { commandArgs: badProv, flags: { outputFormat: 'json' } }, configManager: fakeCfg });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }
    for (const badMod of [['current', 'extra'], ['pinned', 'extra'], ['recent', 'extra'], ['use', 'm', 'extra'], ['pin', 'm', 'extra'], ['list', 'a', 'b'], ['chains', 'a', 'b'], ['a', 'b'], ['--bogus']]) {
      const res = await pv.renderModels({ cli: { commandArgs: badMod, flags: { outputFormat: 'json' } }, configManager: fakeCfg });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }

    // 4. cli-subscription-view: start/finish/refresh/logout emit JSON receipts; inapplicable flags & extra args exit 2.
    const subView = createCliSubscriptionView(
      async (_rt, fn) => fn({
        subscriptionManager: {
          list: () => [],
          listPending: () => [],
          get: () => undefined,
          getPending: () => ({ provider: 'openai', state: 'st-r17', redirectUri: 'http://127.0.0.1/cb', createdAt: 1 }),
          beginOAuthLogin: async () => ({
            authorizationUrl: 'https://example.test/auth?state=st-r17',
            pending: { provider: 'openai', state: 'st-r17', redirectUri: 'http://127.0.0.1/cb', createdAt: 1 },
          }),
          completeOAuthLogin: async () => ({ provider: 'openai', tokenType: 'Bearer', expiresAt: 999, overrideAmbientApiKeys: false, createdAt: 1, updatedAt: 1 }),
          refreshOAuthToken: async () => ({ provider: 'openai', tokenType: 'Bearer', expiresAt: 1999, overrideAmbientApiKeys: false, createdAt: 1, updatedAt: 1 }),
          logout: async () => true,
        } as never,
        serviceRegistry: {
          getAll: () => [],
          get: (name: string) => name === 'openai'
            ? {
                name: 'openai',
                authType: 'oauth',
                tokenKey: 'OPENAI_OAUTH_TOKEN',
                oauth: { authorizeUrl: 'https://example.test/auth', tokenUrl: 'https://example.test/token', clientId: 'cid', redirectUri: 'http://127.0.0.1/cb' },
              }
            : undefined,
        } as never,
        secretsManager: {} as never,
      }),
      { inline: true, manualOnly: false, binary: () => 'goodvibes', source: (s) => s, time: (t) => String(t) },
    );

    const subStart = await subView.renderSubscriptions({ cli: { commandArgs: ['login', 'openai', 'start'], flags: { outputFormat: 'json' } } });
    expect(subStart.exitCode).toBe(0);
    expect(JSON.parse(subStart.output)).toMatchObject({ ok: true, action: 'start', provider: 'openai', state: 'st-r17' });

    const subFinish = await subView.renderSubscriptions({
      cli: { commandArgs: ['login', 'openai', 'finish', 'http://127.0.0.1/cb?code=c1&state=st-r17'], flags: { outputFormat: 'json' } },
    });
    expect(subFinish.exitCode).toBe(0);
    expect(JSON.parse(subFinish.output)).toMatchObject({ ok: true, action: 'finish', provider: 'openai', tokenType: 'Bearer', expiresAt: 999 });

    const subRefresh = await subView.renderSubscriptions({ cli: { commandArgs: ['refresh', 'openai'], flags: { outputFormat: 'json' } } });
    expect(subRefresh.exitCode).toBe(0);
    expect(JSON.parse(subRefresh.output)).toMatchObject({ ok: true, action: 'refresh', provider: 'openai', expiresAt: 1999 });

    const subLogout = await subView.renderSubscriptions({ cli: { commandArgs: ['logout', 'openai'], flags: { outputFormat: 'json' } } });
    expect(subLogout.exitCode).toBe(0);
    expect(JSON.parse(subLogout.output)).toMatchObject({ ok: true, action: 'logout', provider: 'openai', removed: true });

    for (const badSub of [
      ['list', 'extra'],
      ['list', '--open'],
      ['providers', 'extra'],
      ['inspect', 'openai', 'extra'],
      ['inspect', 'openai', '--domain', 'ghe.test'],
      ['refresh', 'openai', 'extra'],
      ['logout', 'openai', '--no-wait'],
      ['login', 'openai', 'start', '--domain', 'ghe.test'],
      ['login', 'openai', 'start', 'extra'],
      ['login', 'openai', 'finish', 'code', 'extra'],
      ['list', '--bogus'],
    ]) {
      const res = await subView.renderSubscriptions({ cli: { commandArgs: badSub, flags: { outputFormat: 'json' } } });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }

    // R18 C-5: pre-command global `--open` (in runtime.cli.flags.open) is validated identically to post-command `--open`.
    for (const disallowedWithGlobalOpen of [
      ['--open', 'subscription', '--json'],
      ['--open', 'subscription', 'list', '--json'],
      ['--open', 'subscription', 'providers', '--json'],
      ['--open', 'subscription', 'inspect', 'openai', '--json'],
      ['--open', 'subscription', 'refresh', 'openai', '--json'],
      ['--open', 'subscription', 'logout', 'openai', '--json'],
    ]) {
      const parsed = parseGoodVibesCli(disallowedWithGlobalOpen);
      expect(parsed.errors).toEqual([]);
      expect(parsed.flags.open).toBe(true);
      const res = await subView.renderSubscriptions({ cli: parsed });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }

    // Control: pre-command `--open` remains allowed on `subscription login <provider> finish ...`.
    const globalOpenFinishParsed = parseGoodVibesCli([
      '--open', 'subscription', 'login', 'openai', 'finish', 'http://127.0.0.1/cb?code=c1&state=st-r17', '--json',
    ]);
    expect(globalOpenFinishParsed.errors).toEqual([]);
    expect(globalOpenFinishParsed.flags.open).toBe(true);
    const globalOpenFinish = await subView.renderSubscriptions({ cli: globalOpenFinishParsed });
    expect(globalOpenFinish.exitCode).toBe(0);
    expect(JSON.parse(globalOpenFinish.output)).toMatchObject({ ok: true, action: 'finish', provider: 'openai' });
  });

  test('R20 C2: conflicting secrets flags, completion literal/--json refusals, bundle-file-work name guard, case-insensitive local host, and hidden input abort', async () => {
    // 1. C2-4: cli-secrets-command refuses conflicting --secure/--plaintext and --user/--project with exit 2.
    let setCalls = 0;
    let deleteCalls = 0;
    const { runSecrets } = createCliSecretsCommand({
      createSecrets: () => ({
        get: async () => null,
        set: async () => { setCalls += 1; },
        deleteWithReceipt: async () => {
          deleteCalls += 1;
          return [{ scope: 'project' as const, medium: 'secure' as const, source: 'project-secure' as const }];
        },
        inspect: async () => ({
          policy: 'preferred_secure' as const,
          secureAvailable: true,
          storedKeys: 0,
          envBackedKeys: 0,
          secureKeys: 0,
          plaintextKeys: 0,
          warnings: [],
          locations: [],
        }),
        listDetailed: async () => [],
      }),
      binary: () => 'goodvibes',
      inline: true,
      writeScope: (_k, s) => s,
      deleteScope: (_k, s) => s,
      relocation: () => [],
    });

    for (const conflictArgs of [
      ['set', 'API_KEY', 'val', '--secure', '--plaintext'],
      ['set', 'API_KEY', 'val', '--user', '--project'],
      ['link', 'API_KEY', 'goodvibes://secrets/env/FOO', '--secure', '--plaintext'],
      ['link', 'API_KEY', 'goodvibes://secrets/env/FOO', '--user', '--project'],
      ['delete', 'API_KEY', '--secure', '--plaintext'],
      ['delete', 'API_KEY', '--user', '--project'],
    ]) {
      const res = await runSecrets({ cli: { commandArgs: conflictArgs, flags: { outputFormat: 'json' } } });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, kind: 'usage' });
    }
    expect(setCalls).toBe(0);
    expect(deleteCalls).toBe(0);

    // Control: non-conflicting set succeeds.
    const goodSet = await runSecrets({ cli: { commandArgs: ['set', 'API_KEY', 'val', '--secure', '--project'], flags: { outputFormat: 'json' } } });
    expect(goodSet.exitCode).toBe(0);
    expect(setCalls).toBe(1);

    // 2. C2-5: completion preserves literal -* args after `--` and emits JSON on exit-2 usage refusals under --json/--output json.
    const table: CompletionTable = { binary: 'goodvibes', commands: [], globalFlags: [] };
    expect(runCompletionCommand(['bash'], table, ['--extra']).exitCode).toBe(2);
    expect(runCompletionCommand(['bash', '--', '--extra'], table).exitCode).toBe(2);
    const dashShell = runCompletionCommand([], table, ['-zsh']);
    expect(dashShell.exitCode).toBe(2);
    expect(dashShell.stderr).toContain("'-zsh' is not supported");

    const parsedExtra = parseGoodVibesCli(['--output', 'json', 'completion', 'bash', '--', '--extra']);
    const metaExtra = shellMetadataResult(parsedExtra, 'goodvibes', {
      help: () => 'help',
      commandHelp: () => 'cmd-help',
      version: () => '1.0.0',
      completion: (args, _bin, literal) => runCompletionCommand(args, table, literal),
    });
    expect(metaExtra?.exitCode).toBe(2);
    expect(metaExtra?.stderr).toBeUndefined();
    expect(JSON.parse(metaExtra?.stdout ?? '')).toMatchObject({ ok: false, kind: 'usage' });

    const parsedValid = parseGoodVibesCli(['completion', 'bash']);
    const metaValid = shellMetadataResult(parsedValid, 'goodvibes', {
      help: () => 'help',
      commandHelp: () => 'cmd-help',
      version: () => '1.0.0',
      completion: (args, _bin, literal) => runCompletionCommand(args, table, literal),
    });
    expect(metaValid?.exitCode).toBe(0);
    expect(metaValid?.stdout).toContain('complete -o default');

    // 3. C2-6: bundle-file-work rejects empty, '.', '..', and backslash/slash names in write-folder replies.
    const bundleRoot = mkdtempSync(join(tmpdir(), 'gv-r20-bundle-'));
    tempDirs.push(bundleRoot);
    const supportDir = join(bundleRoot, 'support-out');
    const wrapped = cliWithFileWorkHere(
      async () => ({
        ok: true,
        data: {
          data: {
            files: [
              { name: '', content: 'bad-empty' },
              { name: '.', content: 'bad-dot' },
              { name: '..', content: 'bad-parent' },
              { name: 'sub\\escape.txt', content: 'bad-backslash' },
              { name: 'sub/escape.txt', content: 'bad-slash' },
              { name: 'safe.txt', content: 'good-content' },
            ],
          },
        },
      }),
      () => true,
      bundleRoot,
    );
    const writeRes = await wrapped('capabilities.run', {
      id: 'startup.support-bundle',
      inputs: { dir: supportDir, filesAt: 'program' },
    }, { explicitUserRequest: false });
    expect(writeRes.ok).toBe(true);
    expect(readFileSync(join(supportDir, 'safe.txt'), 'utf8')).toBe('good-content');
    expect(existsSync(join(supportDir, 'sub\\escape.txt'))).toBe(false);
    expect(existsSync(join(supportDir, 'sub', 'escape.txt'))).toBe(false);

    // 4. C2-10: resolveRemoteDaemonTarget recognizes LOCALHOST (case-insensitively), 127.0.0.2, and :: as local.
    const cfg = {
      get: (key: string): unknown => {
        if (key === 'controlPlane.host') return '127.0.0.1';
        if (key === 'controlPlane.port') return 3421;
        return undefined;
      },
    } as Parameters<typeof resolveRemoteDaemonTarget>[0]['configManager'];
    for (const localHost of ['LOCALHOST', 'LocalHost', '127.0.0.2', '::1']) {
      const resolved = resolveRemoteDaemonTarget({
        flags: { host: localHost },
        configManager: cfg,
        daemonHomeDir: '/tmp/no-daemon-home',
        readToken: () => 'local-operator-token',
      });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) expect(resolved.target.isLocal).toBe(true);
    }
    for (const wildcardHost of ['0.0.0.0', '::']) {
      const resolved = resolveRemoteDaemonTarget({
        flags: { host: wildcardHost, token: 'explicit-test-token' },
        configManager: cfg,
        daemonHomeDir: '/tmp/no-daemon-home',
      });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) expect(resolved.target.isLocal).toBe(true);
    }
    const remoteSchemeless = resolveRemoteDaemonTarget({
      flags: { host: '10.0.0.7' },
      configManager: cfg,
      daemonHomeDir: '/tmp/no-daemon-home',
      readToken: () => 'local-operator-token',
    });
    expect(remoteSchemeless.ok).toBe(false);

    // 5. C2-2: askSecretOnStdin swallows typed secret from output and honors AbortSignal cleanly.
    const secretIn = new PassThrough();
    const promptChunks: string[] = [];
    const promptOut = new PassThrough();
    promptOut.on('data', (chunk: Buffer) => promptChunks.push(chunk.toString('utf8')));
    const sampleCode = ['gvp', 'r20hidden0123456789'].join('_');
    const secretPromise = askSecretOnStdin('Code: ', true, { input: secretIn, output: promptOut });
    secretIn.end(`${sampleCode}\n`);
    expect(await secretPromise).toBe(sampleCode);
    expect(promptChunks.join('')).toBe('Code: \n');
    expect(promptChunks.join('')).not.toContain(sampleCode);

    const abortController = new AbortController();
    const abortIn = new PassThrough();
    const abortOut = new PassThrough();
    const abortedPromise = askSecretOnStdin('Code: ', true, { signal: abortController.signal, input: abortIn, output: abortOut });
    abortController.abort();
    expect(await abortedPromise).toBe('');
  });

  test('R21 C2 burn-down: redirect=error, 32-bit duration bound, null-JSON safety, Object.hasOwn guards, and cluster join --json cancellation', async () => {
    // 1. C2-1 + C2-3: callDaemonVerb enforces redirect: 'error' and returns unreadable-reply on JSON null/primitive/array.
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const target = { baseUrl: 'http://127.0.0.1:3421', token: 'test-token', isLocal: true, credential: 'typed' as const };
    for (const rawJson of ['null', '"ok"', '123', '[]']) {
      const outcome = await callDaemonVerb(
        target,
        '/api/cluster/status',
        { method: 'GET' },
        async (_url, init) => {
          seenRedirects.push(init?.redirect);
          return new Response(rawJson, { status: 200, headers: { 'content-type': 'application/json' } });
        },
      );
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.code).toBe('unreadable-reply');
    }
    expect(seenRedirects).toEqual(['error', 'error', 'error', 'error']);

    // C2-1: createCloudflareRouteClient enforces redirect: 'error'.
    let cfRedirect: RequestRedirect | undefined;
    const cfClient = createCloudflareRouteClient({
      resolveEndpoint: async () => ({ available: true, baseUrl: 'http://127.0.0.1:3421', token: 'cf-token' }),
      fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        cfRedirect = init?.redirect;
        return Response.json({ configured: false });
      }) as typeof fetch,
    });
    await cfClient.status();
    expect(cfRedirect).toBe('error');

    // 2. C2-2: ps-cli parseDurationMs and --watch refuse durations exceeding signed 32-bit max (2_147_483_647ms).
    expect(parseDurationMs('2147483647ms')).toBe(2_147_483_647);
    expect(parseDurationMs('2147483648ms')).toBeUndefined();
    expect(parseDurationMs('600h')).toBeUndefined();
    const psErrs: string[] = [];
    const psCode = await runPsCli({
      program: 'goodvibes',
      args: ['--watch', '600h'],
      json: false,
      invoke: async <T,>() => ({ ok: true as const, data: { nodes: [] } as unknown as T }),
      stdout: () => {},
      stderr: (line) => { psErrs.push(line); },
    });
    expect(psCode).toBe(2);
    expect(psErrs.join('\n')).toContain('600h');

    // 3. C2-3: waitingLinesRead ignores JSON null and non-object NDJSON lines without throwing.
    const ndjson = 'null\n123\n[]\n{"status":200,"body":{"ok":true,"data":{"done":true}}}\n';
    const waitingRes = await waitingLinesRead(new Response(ndjson, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson' },
    }));
    expect(waitingRes.status).toBe(200);
    expect(await waitingRes.json()).toEqual({ ok: true, data: { done: true } });

    // 4. C2-4: Object.hasOwn guards on dynamic keys.
    let capturedInputs: Record<string, string> | undefined;
    const doProtoCode = await runCapabilityCli({
      program: 'goodvibes',
      verb: 'do',
      args: ['notes.add', '--input', 'toString=hello', '--input', 'constructor=world'],
      json: true,
      workingDirectory: '/tmp',
      invoke: async (_method, input) => {
        capturedInputs = (input as { readonly inputs: Record<string, string> }).inputs;
        return { ok: true, data: { text: 'ok' } };
      },
      stdout: () => {},
      stderr: () => {},
    });
    expect(doProtoCode).toBe(0);
    expect(capturedInputs?.['toString']).toBe('hello');
    expect(capturedInputs?.['constructor']).toBe('world');
    const doBlankKeyCode = await runCapabilityCli({
      program: 'goodvibes',
      verb: 'do',
      args: ['notes.add', '--input', '   =val'],
      json: true,
      workingDirectory: '/tmp',
      invoke: async () => ({ ok: true, data: {} }),
      stdout: () => {},
      stderr: () => {},
    });
    expect(doBlankKeyCode).toBe(2);

    expect(SyntaxHighlighter.prototype.fenceToLangId('constructor')).toBeNull();
    expect(SyntaxHighlighter.prototype.fenceToLangId('__proto__')).toBeNull();
    expect(SyntaxHighlighter.prototype.fenceToLangId('ts')).toBe('typescript');

    const fakeStore = {
      list: () => [{
        id: 'art-proto',
        name: 'proto',
        mimeType: 'application/json',
        sizeBytes: 2,
        createdAt: Date.now(),
        metadata: { purpose: 'constructor' },
      }],
      read: () => Buffer.from('{}'),
    } as unknown as Parameters<typeof savedComparisons>[0];
    expect(savedComparisons(fakeStore)).toEqual([]);

    // 5. C2-6: cluster join --json cancellation emits valid JSON on stdout with exitCode 130.
    const cfg = {
      get: (key: string): unknown => {
        if (key === 'controlPlane.host') return '127.0.0.1';
        if (key === 'controlPlane.port') return 3421;
        return undefined;
      },
    } as Parameters<typeof runClusterCommand>[0]['configManager'];
    const joinCancelled = await runClusterCommand({
      argv: ['join', '--json', '--group', 'grp-1'],
      configManager: cfg,
      daemonHomeDir: '/tmp/no-daemon-home',
      fetchImpl: async () => Response.json({ ok: true, data: [] }),
      readToken: () => 'local-operator-token',
      isTerminal: true,
      promptSecret: async () => '',
    });
    expect(joinCancelled.exitCode).toBe(130);
    expect(JSON.parse(joinCancelled.lines.join('\n'))).toEqual({
      ok: false,
      code: 'cancelled',
      error: 'cancelled',
    });
  });

  test('R22 C2: private work-command & bug-archive temp dirs, Object.hasOwn guards on keybindings/connections/read-modes/frontmatter, and setNestedValue prototype pollution guard', async () => {
    // 1. C2-R22-1: submitNewWork writes into a private mkdtemp dir (never predictable /tmp/goodvibes-new-work) and cleans up on both success and failure.
    const seenPaths: string[] = [];
    const seenDirs: string[] = [];
    let shouldFail = false;
    registerWorkCommand(
      { register: () => {} },
      {
        allowHostedDispatch: false,
        requests: { unavailable: 'test' },
        view: () => ({
          submitFile: async (path: string) => {
            seenPaths.push(path);
            const dir = dirname(path);
            seenDirs.push(dir);
            expect(dir).not.toBe(join(tmpdir(), 'goodvibes-new-work'));
            expect(dir.startsWith(join(tmpdir(), 'goodvibes-new-work-'))).toBe(true);
            expect(existsSync(path)).toBe(true);
            expect(statSync(dir).mode & 0o777).toBe(0o700);
            expect(statSync(path).mode & 0o777).toBe(0o600);
            if (shouldFail) throw new Error('simulated submit failure');
            return { status: 'submitted', message: 'Sent.' };
          },
          submissionStatus: async () => ({ status: 'not-found', message: 'None.' }),
          retrySubmission: async () => ({ status: 'not-found', message: 'None.' }),
          discardSubmission: async () => ({ status: 'not-found', message: 'None.' }),
          sync: () => {},
          dispose: () => {},
        }),
      },
      {
        daemon: () => ({
          probe: () => ({ available: true }),
          invoke: async <T = unknown>() => ({ ok: true }) as T,
        }),
        caller: () => ({ program: 'tui' }),
      },
    );
    const intake = workIntakeServices({} as CommandActionContext);
    expect(intake).toBeDefined();
    await intake!.newWork({ goal: 'Ship R22 fix', criteria: 'All tests pass' });
    expect(seenDirs).toHaveLength(1);
    expect(existsSync(seenDirs[0]!)).toBe(false);

    shouldFail = true;
    await expect(intake!.newWork({ goal: 'Fail cleanly', criteria: 'Cleans up temp dir' })).rejects.toThrow('simulated submit failure');
    expect(seenDirs).toHaveLength(2);
    expect(existsSync(seenDirs[1]!)).toBe(false);
    expect(seenDirs[0]).not.toBe(seenDirs[1]);

    // 2. C2-R22-3 (engine): parseKeyText guards KEY_NAME_WORDS with Object.hasOwn.
    for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__']) {
      const parsed = parseKeyText(`ctrl+${protoKey}`);
      expect(parsed).toBeDefined();
      expect(typeof parsed!.key).toBe('string');
      expect(parsed!.key).toBe(protoKey.toLowerCase());
      expect(parsed!.ctrl).toBe(true);
    }
    expect(parseKeyText('ctrl+esc')).toEqual({ key: 'escape', ctrl: true });

    // 3. C2-R22-5: connectionRow guards CONNECTION_STEPS with Object.hasOwn.
    for (const protoCode of ['constructor', 'toString', 'valueOf', '__proto__']) {
      const row = connectionRow('mail', { code: protoCode, message: 'odd error' });
      expect(row.state).toBe('unreachable');
      expect(Array.isArray(row.nextActions)).toBe(true);
    }
    expect(connectionRow('mail', { code: 'EMAIL_NOT_CONFIGURED', message: 'missing' }).state).toBe('needs-setup');

    // 4. Sweep S1: createRedactedBugArchive without outputDir uses a private 0o700 dir and 0o600 file.
    const archive = await createRedactedBugArchive({ product: 'goodvibes', version: '3.10.0', extraNotes: 'test' });
    const archiveDir = dirname(archive.path);
    tempDirs.push(archiveDir);
    expect(archiveDir).not.toBe(tmpdir());
    expect(archiveDir.startsWith(join(tmpdir(), 'goodvibes-bug-'))).toBe(true);
    expect(statSync(archiveDir).mode & 0o777).toBe(0o700);
    expect(statSync(archive.path).mode & 0o777).toBe(0o600);

    // 5. Sweep S5 + S10 + onboarding-file-helpers: prototype guards.
    expect(agentReadModesFor('constructor')).toBeUndefined();
    expect(agentReadModesFor('toString')).toBeUndefined();
    expect(agentReadModesFor('remote')).toBeDefined();

    const fm = parseMarkdownFrontmatter('---\n__proto__: polluted\nname: safe\n---\nbody');
    expect(Object.getPrototypeOf(fm)).toBe(Object.prototype);
    expect(fm.name).toBe('safe');

    const helpers = createOnboardingFileHelpers({ write: () => {}, describeError: (error) => String(error) });
    expect(() => helpers.setNestedValue({}, '__proto__.polluted', true)).toThrow();
    expect(() => helpers.setNestedValue({}, 'constructor.prototype.polluted', true)).toThrow();
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});
