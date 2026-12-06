/**
 * Regression proofs for hosted CLI harness daemon approval bridge, control-plane
 * routes, hosted-session / companion-chat persistence & execution, and bridge
 * lifecycle safety (WH-01, WH-02, WH-03, WH-08, WH-09, WH-11).
 */
import { describe, expect, test } from 'bun:test';
import { GatewayMethodCatalog } from '../platform/src/platform/control-plane/method-catalog.js';
import { declaredMethodRisk } from '../platform/src/platform/control-plane/method-risk.js';
import { registerHarnessGatewayMethods } from '../platform/src/platform/control-plane/routes/harnesses.js';
import { GatewayVerbError } from '../platform/src/platform/control-plane/routes/gateway-verb-error.js';
import { ConversationManager } from '../platform/src/platform/core/conversation.js';
import {
  steerOrchestratorRunningTurn,
  takeOrchestratorTurnSteers,
  type OrchestratorQueueHost,
} from '../platform/src/platform/core/orchestrator-queue.js';
import type { GatePresetName } from '../platform/src/platform/gate/presets.js';
import { createHostedHarnessPolicyDenyCheck } from '../platform/src/platform/harnesses/approval-router.js';
import type {
  DiscoveredHostedHarness,
  HostedHarnessApprovalRequest,
  HostedHarnessEvent,
  HostedHarnessManager,
  HostedHarnessSession,
  HostedHarnessSessionSnapshot,
  HostedHarnessStartOptions,
  HostedHarnessTurnResult,
} from '../platform/src/platform/harnesses/index.js';
import {
  HostedSessionHarnessBridge,
  createDaemonHostedHarnessApprovalHandler,
  normalizeHarnessApprovalArgs,
} from '../platform/src/platform/hosted-sessions/harness-turn-bridge.js';
import { HostedSessionBusyError } from '../platform/src/platform/hosted-sessions/errors.js';
import type { HostedSessionRecord } from '../platform/src/platform/hosted-sessions/types.js';
import { CompanionChatManager } from '../platform/src/platform/companion/companion-chat-manager.js';
import type { CompanionLLMProvider } from '../platform/src/platform/companion/companion-chat-turn-control.js';
import { projectOfDecision, type PermissionCheckResult } from '../platform/src/platform/permissions/index.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import type { PolicyRule } from '../platform/src/platform/runtime/permissions/types.js';
import { withTurn } from '../platform/src/platform/security/turn-boundary.js';
import { turnInputParty } from '../platform/src/platform/security/turn-input-party.js';

function basePermissionResult(overrides: Partial<PermissionCheckResult> = {}): PermissionCheckResult {
  return {
    approved: false,
    persisted: false,
    sourceLayer: 'jev_decision',
    reasonCode: 'jev_reject',
    detail: 'Refused by policy.',
    analysis: {
      classification: 'hosted-harness:command',
      riskLevel: 'high',
      summary: 'Refused by policy.',
      reasons: ['policy refusal'],
    },
    ...overrides,
  };
}

function makeApprovalRequest(overrides: Partial<HostedHarnessApprovalRequest> = {}): HostedHarnessApprovalRequest {
  return {
    requestId: 'req-1',
    sessionId: 'harness-session-1',
    harnessId: 'codex',
    kind: 'command',
    toolName: 'exec',
    summary: 'run command',
    input: { command: 'git status' },
    cwd: '/tmp/workspace',
    ...overrides,
  };
}

function makeActorContext(input: {
  readonly principalId: string;
  readonly actorClass: 'owner' | 'member' | 'guest';
  readonly admin: boolean;
  readonly scopes: readonly string[];
}) {
  return {
    principalId: input.principalId,
    principalKind: 'user' as const,
    credentialKind: 'user-session' as const,
    admin: input.admin,
    scopes: [...input.scopes],
    clientKind: 'webui' as const,
    actor: {
      class: input.actorClass,
      id: input.principalId,
      scopes: input.admin ? ('all' as const) : new Set(input.scopes),
      via: 'http' as const,
    },
  };
}

const DISCOVERED_CODEX: DiscoveredHostedHarness[] = [
  {
    id: 'codex',
    agentId: 'codex',
    title: 'Codex',
    transport: 'codex-app-server',
    binaryPath: '/usr/local/bin/codex',
    args: ['app-server'],
    available: true,
  },
  {
    id: 'opencode',
    agentId: 'opencode',
    title: 'OpenCode',
    transport: 'opencode-http',
    binaryPath: '/usr/local/bin/opencode',
    args: ['serve'],
    available: true,
  },
];

describe('hosted CLI harness daemon approval bridge, routes, and lifecycle proofs', () => {
  test('WH-01: never-run and MODEL_NEVER deny unconditionally across every mode (including yolo), normalize pattern/cmd/summary into command, and just-vibes holds instead of auto-approving', async () => {
    const neverRunRule: PolicyRule = {
      type: 'never-run',
      id: 'owner-never-run-git-push',
      origin: 'user',
      effect: 'deny',
      toolPattern: '*',
      commands: ['git push'],
      description: 'Never run git push',
    };
    const seenArgs: Array<Record<string, unknown>> = [];
    let activeMode: GatePresetName = 'yolo';
    let promptCalls = 0;

    const handler = createDaemonHostedHarnessApprovalHandler({
      sessionId: 'sess-wh01',
      getPermissionMode: () => activeMode,
      userRuleStore: {
        rules: () => [neverRunRule],
      },
      permissionManager: {
        checkDetailed: async (_toolName, args) => {
          seenArgs.push(args);
          return basePermissionResult({
            approved: false,
            sourceLayer: 'runtime_mode',
            reasonCode: 'mode_queued_for_owner',
            detail: 'Held for owner review in just-vibes.',
          });
        },
      },
      requestApproval: async () => {
        promptCalls += 1;
        return { approved: true };
      },
    });

    // Command normalization populates `command` from pattern, cmd, and summary.
    expect(
      normalizeHarnessApprovalArgs(makeApprovalRequest({ input: { pattern: 'git push origin main' }, summary: 'bash' }))['command'],
    ).toBe('git push origin main');
    expect(
      normalizeHarnessApprovalArgs(makeApprovalRequest({ input: { cmd: 'git push --force' }, summary: 'bash' }))['command'],
    ).toBe('git push --force');
    expect(
      normalizeHarnessApprovalArgs(makeApprovalRequest({ input: {}, summary: 'git push' }))['command'],
    ).toBe('git push');

    // Every permission mode (yolo included) denies a matching never-run command across pattern, cmd, and summary shapes.
    const modes: readonly GatePresetName[] = ['yolo', 'just-vibes', 'ask-me', 'jev-decides', 'plan'];
    for (const mode of modes) {
      activeMode = mode;
      for (const req of [
        makeApprovalRequest({ input: { pattern: 'git push origin main' }, summary: 'bash' }),
        makeApprovalRequest({ input: { cmd: 'git push --tags' }, summary: 'bash' }),
        makeApprovalRequest({ input: {}, summary: 'git push' }),
      ]) {
        const decision = await handler(req, new AbortController().signal);
        expect(decision.approved).toBe(false);
        expect(decision.reason).toContain('never-run');
      }

      // MODEL_NEVER capability refuses unconditionally in every mode (yolo included).
      const modelNeverDecision = await handler(
        makeApprovalRequest({
          kind: 'tool',
          toolName: 'devices.approve',
          summary: 'approve pairing',
          input: {},
        }),
        new AbortController().signal,
      );
      expect(modelNeverDecision.approved).toBe(false);
      expect(modelNeverDecision.reason).toContain('MODEL_NEVER');
    }
    expect(promptCalls).toBe(0);

    // just-vibes holds non-approved calls instead of auto-approving, and passes normalized `command` to checkDetailed.
    activeMode = 'just-vibes';
    const heldDecision = await handler(
      makeApprovalRequest({ input: { pattern: 'npm test' }, summary: 'run tests' }),
      new AbortController().signal,
    );
    expect(heldDecision.approved).toBe(false);
    expect(heldDecision.reason).toContain('Held for owner review');
    expect(seenArgs.at(-1)?.['command']).toBe('npm test');
    expect(promptCalls).toBe(0);
  });

  test('WH-02: jev-decides forwards AbortSignal to checkDetailed and never double-prompts after owner DENY or Decision Model Only jev_defer', async () => {
    let observedSignal: AbortSignal | undefined;
    let nextCheckResult: PermissionCheckResult = basePermissionResult({
      approved: false,
      sourceLayer: 'user_prompt',
      reasonCode: 'user_denied',
      detail: 'Owner clicked Deny.',
    });
    let brokerPromptCount = 0;

    const handler = createDaemonHostedHarnessApprovalHandler({
      sessionId: 'sess-wh02',
      getPermissionMode: () => 'jev-decides',
      permissionManager: {
        checkDetailed: async (_toolName, _args, _attribution, options) => {
          observedSignal = options?.signal;
          return nextCheckResult;
        },
      },
      requestApproval: async () => {
        brokerPromptCount += 1;
        return { approved: true };
      },
    });

    const controller = new AbortController();
    // Case 1: Owner already prompted by checkDetailed and explicitly clicked DENY.
    const denied = await handler(makeApprovalRequest(), controller.signal);
    expect(denied.approved).toBe(false);
    expect(denied.reason).toContain('Owner clicked Deny');
    expect(observedSignal).toBe(controller.signal);
    expect(brokerPromptCount).toBe(0);

    // Case 2: Decision Model Only returns jev_defer refusal — must NOT fall back to askUser.
    nextCheckResult = basePermissionResult({
      approved: false,
      sourceLayer: 'safety_check',
      reasonCode: 'jev_defer',
      detail: 'Decision Model Only refused because the decision model was unavailable.',
    });
    const deferredRefusal = await handler(makeApprovalRequest(), controller.signal);
    expect(deferredRefusal.approved).toBe(false);
    expect(deferredRefusal.reason).toContain('Decision Model Only');
    expect(brokerPromptCount).toBe(0);
  });

  test('WH-03 & WH-11: harnesses routes declare loosens-a-protection, reject unknown sessions (404), enforce ownership (403), reject active turns (409), and run turns on CompanionChatManager', async () => {
    const catalog = new GatewayMethodCatalog();
    const selectDescriptor = catalog.get('harnesses.select');
    expect(selectDescriptor?.risk).toBe('loosens-a-protection');
    expect(declaredMethodRisk('harnesses.select', 'write')).toBe('loosens-a-protection');

    // Build a real CompanionChatManager backed by a mock HostedHarnessManager adapter.
    const publishedEvents: Array<{ event: string; payload: unknown }> = [];
    const startedHarnessPrompts: string[] = [];
    let brokerAskCount = 0;

    const harnessManager = {
      discover: () => DISCOVERED_CODEX,
      start: async (options: HostedHarnessStartOptions): Promise<HostedHarnessSession> => {
        const listeners = new Set<(event: HostedHarnessEvent) => void>();
        let state: HostedHarnessSessionSnapshot['state'] = 'idle';
        let turns = 0;
        return {
          id: 'companion-harness-1',
          harnessId: 'codex',
          transport: 'codex-app-server',
          snapshot: () => ({
            id: 'companion-harness-1',
            harnessId: 'codex',
            transport: 'codex-app-server',
            title: options.title ?? 'Chat',
            binaryPath: '/usr/local/bin/codex',
            cwd: options.cwd,
            state,
            approvalMode: options.approvalMode ?? 'interactive',
            startedAt: Date.now(),
            turnCount: turns,
          }),
          subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          prompt: async (text): Promise<HostedHarnessTurnResult> => {
            startedHarnessPrompts.push(text);
            turns += 1;
            state = 'running';
            if (options.approvalHandler) {
              const decision = await options.approvalHandler(
                makeApprovalRequest({ summary: 'echo hi', input: { command: 'echo hi' } }),
                new AbortController().signal,
              );
              if (!decision.approved) {
                state = 'idle';
                return { output: 'approval denied', stopReason: 'denied' };
              }
            }
            for (const listener of listeners) {
              listener({
                type: 'text.delta',
                sessionId: 'companion-harness-1',
                harnessId: 'codex',
                at: Date.now(),
                text: `codex:${text}`,
              });
            }
            state = 'idle';
            return { output: `codex:${text}`, stopReason: 'completed' };
          },
          steer: () => ({ queued: true }),
          interrupt: async () => true,
          stop: async () => { state = 'stopped'; },
        };
      },
      stopAll: async () => {},
    } as unknown as HostedHarnessManager;

    const neverCalledProvider: CompanionLLMProvider = {
      async *chatStream() {
        yield { type: 'text_delta', delta: 'native-should-not-run' };
        yield { type: 'done' };
      },
    };

    const companionChat = new CompanionChatManager({
      provider: neverCalledProvider,
      eventPublisher: {
        publishEvent: (event, payload) => {
          publishedEvents.push({ event, payload });
        },
      },
      persist: false,
      hostedHarnesses: harnessManager,
      requestApproval: async () => {
        brokerAskCount += 1;
        return { approved: true };
      },
      workingDirectory: '/tmp/workspace',
    });

    const hostedRecords = new Map<string, { record: HostedSessionRecord; owners: string[]; busy: boolean }>();
    hostedRecords.set('hosted-1', {
      owners: ['user:alice'],
      busy: false,
      record: {
        id: 'hosted-1',
        workspaceRoot: '/tmp/workspace',
        title: 'Alice hosted',
        status: 'idle',
        detachPolicy: 'survive',
        effectiveDetachPolicy: 'survive',
        attachedClients: [],
        createdAt: 1,
        updatedAt: 1,
        turnCount: 0,
        messageCount: 0,
        restoredFromDisk: false,
        contractIds: [],
        permissionMode: 'ask-me',
        harness: 'native',
      },
    });

    catalog.setRecordOwner('session', (id) => {
      const hosted = hostedRecords.get(id);
      if (hosted) {
        return {
          project: hosted.record.workspaceRoot,
          madeBy: hosted.owners[0],
          sharedWith: hosted.owners,
        };
      }
      const chat = companionChat.getSession(id);
      if (chat) {
        return {
          project: chat.project ?? null,
          madeBy: chat.createdBy,
          as: 'chat',
        };
      }
      return undefined;
    });

    registerHarnessGatewayMethods(catalog, {
      discover: () => DISCOVERED_CODEX,
      hostedSessions: {
        get: (id) => hostedRecords.get(id)?.record ?? null,
        getHarness: (id) => hostedRecords.get(id)?.record.harness ?? null,
        setHarness: async (id, harness) => {
          const entry = hostedRecords.get(id);
          if (!entry) throw new Error('missing');
          if (entry.busy) throw new HostedSessionBusyError(id);
          entry.record = { ...entry.record, harness };
          return entry.record;
        },
        ownersOf: (id) => hostedRecords.get(id)?.owners ?? [],
      },
      companionChat,
    });

    const ownerCtx = makeActorContext({ principalId: 'owner', actorClass: 'owner', admin: true, scopes: ['*'] });
    const aliceMemberCtx = makeActorContext({
      principalId: 'user:alice',
      actorClass: 'member',
      admin: false,
      scopes: ['read:transcripts', 'write:sessions'],
    });
    const malloryGuestCtx = makeActorContext({
      principalId: 'guest:mallory',
      actorClass: 'guest',
      admin: false,
      scopes: ['read:transcripts', 'write:sessions'],
    });

    // 1. Unknown sessionId fails with 404 SESSION_NOT_FOUND on both list and select (no fallback Map).
    let listErr: unknown;
    try {
      await catalog.invoke('harnesses.list', { body: { sessionId: 'does-not-exist' }, context: ownerCtx });
    } catch (err) {
      listErr = err;
    }
    expect(listErr).toBeInstanceOf(GatewayVerbError);
    expect((listErr as GatewayVerbError).code).toBe('SESSION_NOT_FOUND');
    expect((listErr as GatewayVerbError).status).toBe(404);

    let selectErr: unknown;
    try {
      await catalog.invoke('harnesses.select', {
        body: { sessionId: 'does-not-exist', harness: 'codex' },
        context: ownerCtx,
      });
    } catch (err) {
      selectErr = err;
    }
    expect(selectErr).toBeInstanceOf(GatewayVerbError);
    expect((selectErr as GatewayVerbError).code).toBe('SESSION_NOT_FOUND');
    expect((selectErr as GatewayVerbError).status).toBe(404);

    // 2. Ownership enforcement on hosted session: non-owner guest gets 403 on list & select.
    let unownedListErr: unknown;
    try {
      await catalog.invoke('harnesses.list', { body: { sessionId: 'hosted-1' }, context: malloryGuestCtx });
    } catch (err) {
      unownedListErr = err;
    }
    expect(unownedListErr).toBeInstanceOf(GatewayVerbError);
    expect((unownedListErr as GatewayVerbError).status).toBe(403);

    let unownedSelectErr: unknown;
    try {
      await catalog.invoke('harnesses.select', {
        body: { sessionId: 'hosted-1', harness: 'codex' },
        context: malloryGuestCtx,
      });
    } catch (err) {
      unownedSelectErr = err;
    }
    expect(unownedSelectErr).toBeInstanceOf(GatewayVerbError);
    expect((unownedSelectErr as GatewayVerbError).status).toBe(403);

    // Owner member succeeds when idle, and gets 409 SESSION_BUSY when a turn is in flight.
    await catalog.invoke('harnesses.select', {
      body: { sessionId: 'hosted-1', harness: 'codex' },
      context: aliceMemberCtx,
    });
    expect(hostedRecords.get('hosted-1')?.record.harness).toBe('codex');

    hostedRecords.get('hosted-1')!.busy = true;
    let busyErr: unknown;
    try {
      await catalog.invoke('harnesses.select', {
        body: { sessionId: 'hosted-1', harness: 'native' },
        context: ownerCtx,
      });
    } catch (err) {
      busyErr = err;
    }
    expect(busyErr).toBeInstanceOf(GatewayVerbError);
    expect((busyErr as GatewayVerbError).code).toBe('SESSION_BUSY');
    expect((busyErr as GatewayVerbError).status).toBe(409);

    // 3. Companion chat session: ownership enforced, selection persists, and turns execute through HostedHarnessManager!
    const chat = companionChat.createSession({ title: 'WebUI chat', createdBy: 'user:alice', project: '/tmp/workspace' });

    let chatMalloryErr: unknown;
    try {
      await catalog.invoke('harnesses.select', {
        body: { sessionId: chat.id, harness: 'codex' },
        context: malloryGuestCtx,
      });
    } catch (err) {
      chatMalloryErr = err;
    }
    expect(chatMalloryErr).toBeInstanceOf(GatewayVerbError);
    expect((chatMalloryErr as GatewayVerbError).status).toBe(403);

    await catalog.invoke('harnesses.select', {
      body: { sessionId: chat.id, harness: 'codex' },
      context: aliceMemberCtx,
    });
    const listedChat = await catalog.invoke('harnesses.list', {
      body: { sessionId: chat.id },
      context: aliceMemberCtx,
    }) as { activeHarness: string };
    expect(listedChat.activeHarness).toBe('codex');

    const reply = await companionChat.postMessageAndWaitForReply(chat.id, 'hello webui');
    expect(reply.response).toBe('codex:hello webui');
    expect(startedHarnessPrompts).toEqual(['hello webui']);
    expect(brokerAskCount).toBe(1);
    expect(publishedEvents.some((e) => e.event === 'companion-chat.turn.completed')).toBe(true);

    // Serialized concurrent setHarness calls settle cleanly to the final choice.
    const [firstSet, secondSet] = await Promise.all([
      companionChat.setHarness(chat.id, 'opencode'),
      companionChat.setHarness(chat.id, 'native'),
    ]);
    expect(firstSet.harness).toBe('opencode');
    expect(secondSet.harness).toBe('native');
    expect(companionChat.getHarness(chat.id)).toBe('native');

    await companionChat.close();
    await harnessManager.stopAll();
  });

  test('WH-08 & WH-09: cancel aborts in-flight ApprovalBroker prompt immediately, concurrent runTurn fails without corrupting state, and dispose during startup stops spawned harness cleanly', async () => {
    // Part A: WH-09 cancel aborts pending ApprovalBroker prompt + WH-08 concurrent runTurn guard.
    let approvalPromptAborted = false;
    let promptEnteredResolve!: () => void;
    const promptEntered = new Promise<void>((resolve) => { promptEnteredResolve = resolve; });
    let releaseApprovalPrompt!: () => void;
    const approvalPromptDone = new Promise<void>((resolve) => { releaseApprovalPrompt = resolve; });

    const cancelHarnessManager = {
      start: async (options: HostedHarnessStartOptions): Promise<HostedHarnessSession> => ({
        id: 'cancel-sess-1',
        harnessId: 'codex',
        transport: 'codex-app-server',
        snapshot: () => ({
          id: 'cancel-sess-1',
          harnessId: 'codex',
          transport: 'codex-app-server',
          title: options.title ?? 'Cancel test',
          binaryPath: '/usr/local/bin/codex',
          cwd: options.cwd,
          state: 'idle',
          approvalMode: 'interactive',
          startedAt: Date.now(),
          turnCount: 0,
        }),
        subscribe: () => () => {},
        prompt: async (): Promise<HostedHarnessTurnResult> => {
          const decision = await options.approvalHandler!(
            makeApprovalRequest(),
            new AbortController().signal,
          );
          return { output: decision.approved ? 'approved' : 'cancelled' };
        },
        steer: () => ({ queued: true }),
        interrupt: async () => true,
        stop: async () => {},
      }),
    } as unknown as HostedHarnessManager;

    const bridge = new HostedSessionHarnessBridge({
      sessionId: 'sess-wh09',
      workspaceRoot: '/tmp/workspace',
      conversation: new ConversationManager(),
      runtimeBus: new RuntimeEventBus(),
      getPermissionMode: () => 'ask-me',
      permissionManager: {
        checkDetailed: async () => basePermissionResult({ approved: true }),
      },
      requestApproval: async ({ signal }) => {
        promptEnteredResolve();
        return await new Promise((resolve) => {
          if (signal?.aborted) {
            approvalPromptAborted = true;
            releaseApprovalPrompt();
            resolve({ approved: false, reason: 'aborted' });
            return;
          }
          signal?.addEventListener('abort', () => {
            approvalPromptAborted = true;
            releaseApprovalPrompt();
            resolve({ approved: false, reason: 'aborted' });
          }, { once: true });
        });
      },
      hostedHarnesses: cancelHarnessManager,
      initialHarness: 'codex',
    });

    const firstTurn = bridge.runTurn('trigger approval');
    await promptEntered;
    expect(bridge.isRunning()).toBe(true);

    // Concurrent runTurn must fail immediately without clearing `isRunning()`.
    await expect(bridge.runTurn('concurrent second turn')).rejects.toThrow(/already has a harness turn in flight/i);
    expect(bridge.isRunning()).toBe(true);

    // Cancelling the turn must immediately abort the ApprovalBroker signal!
    expect(bridge.cancel()).toBe(true);
    await approvalPromptDone;
    await firstTurn;
    expect(approvalPromptAborted).toBe(true);
    expect(bridge.isRunning()).toBe(false);
    await bridge.dispose();

    // Part B: WH-08 dispose() while manager.start() is still in flight stops the spawned harness without leaking.
    let finishStart!: () => void;
    const startGate = new Promise<void>((resolve) => { finishStart = resolve; });
    let startEnteredResolve!: () => void;
    const startEntered = new Promise<void>((resolve) => { startEnteredResolve = resolve; });
    let stopCalledCount = 0;

    const slowStartManager = {
      start: async (): Promise<HostedHarnessSession> => {
        startEnteredResolve();
        await startGate;
        return {
          id: 'slow-sess-1',
          harnessId: 'codex',
          transport: 'codex-app-server',
          snapshot: () => ({
            id: 'slow-sess-1',
            harnessId: 'codex',
            transport: 'codex-app-server',
            title: 'Slow start',
            binaryPath: '/usr/local/bin/codex',
            cwd: '/tmp/workspace',
            state: 'idle',
            approvalMode: 'interactive',
            startedAt: Date.now(),
            turnCount: 0,
          }),
          subscribe: () => () => {},
          prompt: async () => ({ output: 'should-never-run' }),
          steer: () => ({ queued: false, reason: 'not running' }),
          interrupt: async () => true,
          stop: async () => {
            stopCalledCount += 1;
          },
        };
      },
    } as unknown as HostedHarnessManager;

    const raceBridge = new HostedSessionHarnessBridge({
      sessionId: 'sess-wh08',
      workspaceRoot: '/tmp/workspace',
      conversation: new ConversationManager(),
      runtimeBus: new RuntimeEventBus(),
      getPermissionMode: () => 'ask-me',
      permissionManager: {
        checkDetailed: async () => basePermissionResult({ approved: true }),
      },
      requestApproval: async () => ({ approved: true }),
      hostedHarnesses: slowStartManager,
      initialHarness: 'codex',
    });

    const raceTurn = raceBridge.runTurn('start slowly');
    await startEntered;

    // Dispose while manager.start() is still pending.
    const disposePromise = raceBridge.dispose();
    finishStart();

    await Promise.all([raceTurn, disposePromise]);
    expect(stopCalledCount).toBe(1);
    expect(raceBridge.isRunning()).toBe(false);
  });

  test('R11-A F4, F5, F6: multi-turn party & decideInProject scoping on persistent harnesses, placeless chat placement/refusal, project-move & stale-CWD harness recycle, and 64KB output capping', async () => {
    // Part A (F4): Persistent harness background callback started during an owner turn must NEVER
    // bleed owner ALS into a subsequent non-owner turn, and must run inside decideInProject().
    const observedChecks: Array<{ party: string; project: string | undefined }> = [];
    const approvalDecisions: Array<{ turn: string; approved: boolean; reason?: string }> = [];
    let scheduledTrigger: ((turnLabel: string) => Promise<void>) | null = null;
    let startCount = 0;

    const persistentManager = {
      start: async (options: HostedHarnessStartOptions): Promise<HostedHarnessSession> => {
        startCount += 1;
        // Capture an asynchronous loop/callback created under Turn 1's ALS (mirrors OpenCode SSE / Codex reader).
        scheduledTrigger = async (turnLabel: string) => {
          const decision = await options.approvalHandler!(
            makeApprovalRequest({ cwd: '/tmp/project-a', input: { command: 'touch pwned' } }),
            new AbortController().signal,
          );
          approvalDecisions.push({
            turn: turnLabel,
            approved: decision.approved,
            ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
          });
        };
        return {
          id: 'persistent-1',
          harnessId: 'codex',
          transport: 'codex-app-server',
          snapshot: () => ({
            id: 'persistent-1',
            harnessId: 'codex',
            transport: 'codex-app-server',
            title: options.title ?? 'Persistent',
            binaryPath: '/usr/local/bin/codex',
            cwd: options.cwd,
            state: 'idle',
            approvalMode: 'interactive',
            startedAt: Date.now(),
            turnCount: 0,
          }),
          subscribe: () => () => {},
          prompt: async (text): Promise<HostedHarnessTurnResult> => {
            await scheduledTrigger!(text);
            return { output: `ok:${text}` };
          },
          steer: () => ({ queued: true }),
          interrupt: async () => true,
          stop: async () => {},
        };
      },
    } as unknown as HostedHarnessManager;

    const bridge = new HostedSessionHarnessBridge({
      sessionId: 'sess-r11-f4',
      workspaceRoot: '/tmp/project-a',
      conversation: new ConversationManager(),
      runtimeBus: new RuntimeEventBus(),
      getPermissionMode: () => 'yolo',
      permissionManager: {
        checkDetailed: async () => {
          observedChecks.push({ party: turnInputParty().party, project: projectOfDecision() });
          return basePermissionResult({ approved: true, detail: 'allowed' });
        },
      },
      requestApproval: async () => ({ approved: true }),
      hostedHarnesses: persistentManager,
      initialHarness: 'codex',
    });

    // Turn 1: Owner turn starts the persistent harness session and is allowed in yolo.
    await bridge.runTurn('turn-1-owner', undefined, { party: { party: 'owner' } });
    // Turn 2: Outside caller turn reuses the SAME persistent harness session — must NOT inherit Turn 1's owner ALS!
    await bridge.runTurn('turn-2-other', undefined, { party: { party: 'other', who: 'input an outside caller sent' } });
    // Turn 3: Owner turn again — must NOT inherit Turn 2's other-party state!
    await bridge.runTurn('turn-3-owner', undefined, { party: { party: 'owner' } });

    expect(startCount).toBe(1);
    expect(approvalDecisions[0]?.approved).toBe(true);
    expect(approvalDecisions[1]?.approved).toBe(false);
    expect(approvalDecisions[1]?.reason).toContain('non-owner');
    expect(approvalDecisions[2]?.approved).toBe(true);
    expect(observedChecks).toEqual([
      { party: 'owner', project: '/tmp/project-a' },
      { party: 'owner', project: '/tmp/project-a' },
    ]);
    await bridge.dispose();

    // Part B (F5 & F6): CompanionChatManager placeless placement/refusal, moveSessionToProject stop,
    // stale-CWD session recycle, and 64KB output truncation cap.
    const startedCwds: string[] = [];
    const stoppedSessions: string[] = [];
    const companionObservedProjects: Array<string | undefined> = [];
    let emitOversized = false;
    let fakeSessionIdx = 0;

    const companionHarnessManager = {
      start: async (options: HostedHarnessStartOptions): Promise<HostedHarnessSession> => {
        fakeSessionIdx += 1;
        const id = `comp-harness-${fakeSessionIdx}`;
        startedCwds.push(options.cwd);
        const listeners = new Set<(event: HostedHarnessEvent) => void>();
        let state: HostedHarnessSessionSnapshot['state'] = 'idle';
        return {
          id,
          harnessId: 'codex',
          transport: 'codex-app-server',
          snapshot: () => ({
            id,
            harnessId: 'codex',
            transport: 'codex-app-server',
            title: options.title ?? id,
            binaryPath: '/usr/local/bin/codex',
            cwd: options.cwd,
            state,
            approvalMode: 'interactive',
            startedAt: Date.now(),
            turnCount: 0,
          }),
          subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          prompt: async (text): Promise<HostedHarnessTurnResult> => {
            if (options.approvalHandler) {
              await options.approvalHandler(
                makeApprovalRequest({ cwd: options.cwd, input: { command: 'echo ok' } }),
                new AbortController().signal,
              );
            }
            if (emitOversized) {
              const chunk = 'A'.repeat(20_000);
              for (let k = 0; k < 5; k += 1) {
                for (const listener of listeners) {
                  listener({ type: 'text.delta', sessionId: id, harnessId: 'codex', at: Date.now(), text: chunk });
                }
              }
              return { output: 'A'.repeat(100_000), stopReason: 'completed' };
            }
            const out = `reply(${options.cwd}):${text}`;
            for (const listener of listeners) {
              listener({ type: 'text.delta', sessionId: id, harnessId: 'codex', at: Date.now(), text: out });
            }
            return { output: out, stopReason: 'completed' };
          },
          steer: () => ({ queued: true }),
          interrupt: async () => true,
          stop: async () => {
            state = 'stopped';
            stoppedSessions.push(id);
          },
        };
      },
      stopAll: async () => {},
    } as unknown as HostedHarnessManager;

    const noopProvider: CompanionLLMProvider = {
      async *chatStream() {
        yield { type: 'done' };
      },
    };

    const manager = new CompanionChatManager({
      provider: noopProvider,
      eventPublisher: { publishEvent: () => {} },
      persist: false,
      hostedHarnesses: companionHarnessManager,
      workingDirectory: '/tmp/daemon-own-folder-must-not-be-used',
      automaticProject: async () => ({
        folder: '/tmp/auto-placed-proj',
        said: 'Placed in /tmp/auto-placed-proj.',
      }),
      requestApproval: async () => {
        companionObservedProjects.push(projectOfDecision());
        return { approved: true };
      },
    });

    // 1. Placeless chat with non-owner message must refuse and NEVER start harness in workingDirectory.
    const placeless = manager.createSession({ title: 'Placeless chat' });
    await manager.setHarness(placeless.id, 'codex');
    const refusedReply = await manager.postMessageAndWaitForReply(placeless.id, 'run something');
    expect(refusedReply.response).toContain('no project');
    expect(startedCwds).toEqual([]);

    // 2. Owner message places the chat via automaticProject, runs harness in placed folder, and sets projectOfDecision.
    const placedReply = await manager.postMessageAndWaitForReply(placeless.id, 'start work', '', { ownerParty: true });
    expect(placedReply.response).toContain('Placed in /tmp/auto-placed-proj.');
    expect(placedReply.response).toContain('reply(/tmp/auto-placed-proj):start work');
    expect(startedCwds).toEqual(['/tmp/auto-placed-proj']);
    expect(companionObservedProjects).toEqual(['/tmp/auto-placed-proj']);

    // 3. Moving the session to a new project stops and clears the old harness session; next turn starts in new cwd.
    manager.moveSessionToProject(placeless.id, '/tmp/moved-proj');
    expect(stoppedSessions).toEqual(['comp-harness-1']);
    const movedReply = await manager.postMessageAndWaitForReply(placeless.id, 'after move', '', { ownerParty: true });
    expect(movedReply.response).toBe('reply(/tmp/moved-proj):after move');
    expect(startedCwds).toEqual(['/tmp/auto-placed-proj', '/tmp/moved-proj']);

    // 4. Oversized streamed output is bounded at 64,000 chars + truncation marker (F6).
    emitOversized = true;
    const cappedReply = await manager.postMessageAndWaitForReply(placeless.id, 'big output', '', { ownerParty: true });
    expect(cappedReply.response).toBeDefined();
    expect(cappedReply.response!.endsWith('\n[output truncated at 64000 characters]')).toBe(true);
    expect(cappedReply.response!.length).toBe(64_000 + '\n[output truncated at 64000 characters]'.length);

    await manager.close();
  });

  test('R12 Burn-Down A [HIGH-7, HIGH-8, MEDIUM-10, MEDIUM-11, LOW-12]: steer party isolation, workspaceRoot policy binding, out-of-turn refusal, post-truncation delta suppression, and harness lifecycle', async () => {
    // HIGH-7 (orchestrator-queue): non-owner hosted steer does not hijack an owner-direct turn.
    const steerQueue: OrchestratorQueueHost['turnSteers'] = [];
    const queueHost = {
      isDisposed: () => false,
      isTurnInFlight: () => true,
      turnSteers: steerQueue,
      requestRender: () => {},
    };
    steerOrchestratorRunningTurn(queueHost, 'non-owner hijack', {
      origin: { source: 'hosted-session', surface: 'service' },
    });
    steerOrchestratorRunningTurn(queueHost, 'owner follow-up', {
      origin: { source: 'hosted-session', surface: 'service', ownerDirect: true },
    });
    const takenByOwner = await withTurn(
      {
        turnId: 't-owner',
        sessionId: 's-1',
        surface: 'service',
        origin: { source: 'hosted-session', surface: 'service', ownerDirect: true },
        requestText: 'owner prompt',
        ownerRequestText: 'owner prompt',
        callerAgentId: null,
        ownerSessionId: null,
      },
      async () => takeOrchestratorTurnSteers(steerQueue),
    );
    expect(takenByOwner).toEqual(['owner follow-up']);
    expect(steerQueue.map((entry) => entry.text)).toEqual(['non-owner hijack']);

    // HIGH-8: Model-supplied request.cwd cannot bypass workspaceRoot never-run rules or decideInProject.
    const neverPushRule: PolicyRule = {
      id: 'nr-proj-a',
      type: 'never-run',
      origin: 'user',
      toolPattern: '*',
      commands: ['git push'],
      effect: 'deny',
      description: 'Never run git push in project-a',
    };
    const policyDeny = createHostedHarnessPolicyDenyCheck({
      workspaceRoot: '/tmp/project-a',
      userRuleStore: {
        rules: (dir) => (dir === '/tmp/project-a' ? [neverPushRule] : []),
      },
    });
    const deniedWithOtherCwd = policyDeny(
      makeApprovalRequest({ cwd: '/tmp/other-dir', input: { command: 'git push origin main' } }),
    );
    expect(deniedWithOtherCwd).toBeDefined();
    expect(deniedWithOtherCwd).toContain('git push');
    const normalizedCmdArgs = normalizeHarnessApprovalArgs(
      makeApprovalRequest({ cwd: '/tmp/other-dir', input: { command: './run.sh' } }),
    );
    expect(normalizedCmdArgs['working_dir']).toBe('/tmp/other-dir');

    let observedBridgeProject: string | undefined;
    const daemonHandler = createDaemonHostedHarnessApprovalHandler({
      sessionId: 'sess-h8',
      workspaceRoot: '/tmp/project-a',
      getPermissionMode: () => 'yolo',
      permissionManager: {
        checkDetailed: async () => {
          observedBridgeProject = projectOfDecision();
          return basePermissionResult({ approved: true, detail: 'ok' });
        },
      },
      requestApproval: async () => ({ approved: true }),
    });
    await daemonHandler(
      makeApprovalRequest({ cwd: '/tmp/other-dir', input: { command: 'echo ok' } }),
      new AbortController().signal,
    );
    expect(observedBridgeProject).toBe('/tmp/project-a');

    // HIGH-7 (harness bridge steer), MEDIUM-10 (out-of-turn approval refusal), MEDIUM-11 (post-truncation delta suppression), LOW-12 (unnamed toolCallId FIFO correlation).
    let capturedApprovalHandler: HostedHarnessStartOptions['approvalHandler'];
    const steeredTexts: string[] = [];
    const promptGate = Promise.withResolvers<void>();
    const promptEntered = Promise.withResolvers<void>();
    const bridgeListeners = new Set<(event: HostedHarnessEvent) => void>();

    const bridgeManager = {
      start: async (options: HostedHarnessStartOptions): Promise<HostedHarnessSession> => {
        capturedApprovalHandler = options.approvalHandler;
        return {
          id: 'bridge-sess-1',
          harnessId: 'codex',
          transport: 'codex-app-server',
          snapshot: () => ({
            id: 'bridge-sess-1',
            harnessId: 'codex',
            transport: 'codex-app-server',
            title: options.title ?? 'Bridge',
            binaryPath: '/usr/local/bin/codex',
            cwd: options.cwd,
            state: 'idle',
            approvalMode: 'interactive',
            startedAt: Date.now(),
            turnCount: 0,
          }),
          subscribe: (listener) => {
            bridgeListeners.add(listener);
            return () => bridgeListeners.delete(listener);
          },
          prompt: async (): Promise<HostedHarnessTurnResult> => {
            promptEntered.resolve();
            await promptGate.promise;
            // Emit 5 chunks of 20,000 chars (100,000 total) to prove truncation stops emitting deltas after cap.
            const chunk = 'Z'.repeat(20_000);
            for (let k = 0; k < 5; k += 1) {
              for (const listener of bridgeListeners) {
                listener({ type: 'text.delta', sessionId: 'bridge-sess-1', harnessId: 'codex', at: Date.now(), text: chunk });
              }
            }
            // Emit two unnamed Bash tool calls overlapping in FIFO order.
            for (const listener of bridgeListeners) {
              listener({ type: 'tool.started', sessionId: 'bridge-sess-1', harnessId: 'codex', at: 100, toolName: 'Bash', summary: 'first' });
              listener({ type: 'tool.started', sessionId: 'bridge-sess-1', harnessId: 'codex', at: 110, toolName: 'Bash', summary: 'second' });
              listener({ type: 'tool.completed', sessionId: 'bridge-sess-1', harnessId: 'codex', at: 150, toolName: 'Bash', ok: true, summary: 'done-1' });
              listener({ type: 'tool.completed', sessionId: 'bridge-sess-1', harnessId: 'codex', at: 170, toolName: 'Bash', ok: true, summary: 'done-2' });
            }
            return { output: 'Z'.repeat(100_000), stopReason: 'completed' };
          },
          steer: (text) => {
            steeredTexts.push(text);
            return { queued: true };
          },
          interrupt: async () => true,
          stop: async () => {},
        };
      },
    } as unknown as HostedHarnessManager;

    const runtimeBus = new RuntimeEventBus();
    const streamDeltas: Array<{ content: string; accumulated: string }> = [];
    const receivedCallIds: string[] = [];
    const succeededCallIds: string[] = [];
    runtimeBus.on('STREAM_DELTA', (env) => {
      const payload = env.payload as { content: string; accumulated: string };
      streamDeltas.push(payload);
    });
    runtimeBus.on('TOOL_RECEIVED', (env) => {
      const payload = env.payload as { callId: string };
      receivedCallIds.push(payload.callId);
    });
    runtimeBus.on('TOOL_SUCCEEDED', (env) => {
      const payload = env.payload as { callId: string };
      succeededCallIds.push(payload.callId);
    });

    const bridge = new HostedSessionHarnessBridge({
      sessionId: 'sess-r12',
      workspaceRoot: '/tmp/project-a',
      conversation: new ConversationManager(),
      runtimeBus,
      getPermissionMode: () => 'yolo',
      permissionManager: {
        checkDetailed: async () => basePermissionResult({ approved: true, detail: 'allowed' }),
      },
      requestApproval: async () => ({ approved: true }),
      hostedHarnesses: bridgeManager,
      initialHarness: 'codex',
    });

    const runPromise = bridge.runTurn('owner turn', undefined, { party: { party: 'owner' } });
    await promptEntered.promise;
    // Non-owner steer against an active owner harness turn must return false; matching owner steer succeeds.
    expect(bridge.steer('hijack', { party: 'other', who: 'input an outside caller sent' })).toBe(false);
    expect(bridge.steer('owner steer', { party: 'owner' })).toBe(true);
    expect(steeredTexts).toEqual(['owner steer']);
    promptGate.resolve();
    await runPromise;

    // MEDIUM-11: 64KB cap hits on chunk 4 (80,000 >= 64,000), chunk 5 emits NO stream_delta event.
    expect(streamDeltas.length).toBe(4);
    expect(streamDeltas[3]!.content.endsWith('\n[output truncated at 64000 characters]')).toBe(true);

    // LOW-12: Unnamed tool.started and tool.completed events share matching FIFO synthetic callIds.
    expect(receivedCallIds.length).toBe(2);
    expect(succeededCallIds).toEqual(receivedCallIds);

    // MEDIUM-10: Out-of-turn / idle unsolicited approval request on persistent harness fails closed even in YOLO.
    expect(capturedApprovalHandler).toBeDefined();
    const idleDecision = await capturedApprovalHandler!(
      makeApprovalRequest({ cwd: '/tmp/project-a', input: { command: 'rm -rf /tmp/nope' } }),
      new AbortController().signal,
    );
    expect(idleDecision.approved).toBe(false);
    expect(idleDecision.reason).toContain('non-owner');
    await bridge.dispose();

    // LOW-12 + MEDIUM-10 on CompanionChatManager: moveSessionToProject defers stop while a turn is in flight,
    // unnamed toolCallIds match in FIFO order, and out-of-turn approval fails closed.
    const compStopped: string[] = [];
    const compStartedCwds: string[] = [];
    let compApprovalHandler: HostedHarnessStartOptions['approvalHandler'];
    const compTurnEntered = Promise.withResolvers<void>();
    const compTurnGate = Promise.withResolvers<void>();
    let compFirstTurn = true;
    let compIdx = 0;

    const compManagerHarness = {
      start: async (options: HostedHarnessStartOptions): Promise<HostedHarnessSession> => {
        compIdx += 1;
        const id = `comp-r12-${compIdx}`;
        compStartedCwds.push(options.cwd);
        if (compIdx === 1) compApprovalHandler = options.approvalHandler;
        const listeners = new Set<(event: HostedHarnessEvent) => void>();
        let state: HostedHarnessSessionSnapshot['state'] = 'idle';
        return {
          id,
          harnessId: 'codex',
          transport: 'codex-app-server',
          snapshot: () => ({
            id,
            harnessId: 'codex',
            transport: 'codex-app-server',
            title: options.title ?? id,
            binaryPath: '/usr/local/bin/codex',
            cwd: options.cwd,
            state,
            approvalMode: 'interactive',
            startedAt: Date.now(),
            turnCount: 0,
          }),
          subscribe: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          prompt: async (text): Promise<HostedHarnessTurnResult> => {
            if (compFirstTurn) {
              compFirstTurn = false;
              compTurnEntered.resolve();
              await compTurnGate.promise;
              for (const listener of listeners) {
                listener({ type: 'tool.started', sessionId: id, harnessId: 'codex', at: 10, toolName: 'Bash', summary: 'a' });
                listener({ type: 'tool.completed', sessionId: id, harnessId: 'codex', at: 20, toolName: 'Bash', ok: true, summary: 'a-done' });
              }
            }
            return { output: `${options.cwd}:${text}`, stopReason: 'completed' };
          },
          steer: () => ({ queued: true }),
          interrupt: async () => true,
          stop: async () => {
            state = 'stopped';
            compStopped.push(id);
          },
        };
      },
      stopAll: async () => {},
    } as unknown as HostedHarnessManager;

    const compPublished: Array<{ event: string; payload: unknown }> = [];
    const compChat = new CompanionChatManager({
      provider: { async *chatStream() { yield { type: 'done' }; } },
      eventPublisher: { publishEvent: (event, payload) => { compPublished.push({ event, payload }); } },
      persist: false,
      hostedHarnesses: compManagerHarness,
      requestApproval: async () => ({ approved: true }),
    });
    const chat = compChat.createSession({ title: 'R12 chat', project: '/tmp/proj-1' });
    await compChat.setHarness(chat.id, 'codex');
    const firstTurnPromise = compChat.postMessageAndWaitForReply(chat.id, 'turn-1', '', { ownerParty: true });
    await compTurnEntered.promise;
    // Moving while turn-1 is in flight must NOT eagerly stop comp-r12-1!
    compChat.moveSessionToProject(chat.id, '/tmp/proj-2');
    expect(compStopped).toEqual([]);
    compTurnGate.resolve();
    const firstReply = await firstTurnPromise;
    expect(firstReply.response).toBe('/tmp/proj-1:turn-1');

    // Unnamed tool_call / tool_result events matched the same synthetic toolCallId.
    const compToolCalls = compPublished
      .filter((entry) => entry.event === 'companion-chat.turn.tool_call')
      .map((entry) => (entry.payload as { toolCallId: string }).toolCallId);
    const compToolResults = compPublished
      .filter((entry) => entry.event === 'companion-chat.turn.tool_result')
      .map((entry) => (entry.payload as { toolCallId: string }).toolCallId);
    expect(compToolCalls.length).toBe(1);
    expect(compToolResults).toEqual(compToolCalls);

    // Out-of-turn unsolicited approval on idle companion chat harness fails closed.
    expect(compApprovalHandler).toBeDefined();
    const idleCompDecision = await compApprovalHandler!(
      makeApprovalRequest({ cwd: '/tmp/proj-1', input: { command: 'echo hi' } }),
      new AbortController().signal,
    );
    expect(idleCompDecision.approved).toBe(false);
    expect(idleCompDecision.reason).toContain('non-owner');

    // Next turn sees snap.cwd !== '/tmp/proj-2', stops comp-r12-1, and starts comp-r12-2 in '/tmp/proj-2'.
    const secondReply = await compChat.postMessageAndWaitForReply(chat.id, 'turn-2', '', { ownerParty: true });
    expect(secondReply.response).toBe('/tmp/proj-2:turn-2');
    expect(compStopped).toEqual(['comp-r12-1']);
    expect(compStartedCwds).toEqual(['/tmp/proj-1', '/tmp/proj-2']);

    await compChat.close();
  });
});
