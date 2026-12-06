import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HostedSessionSpineIntake, type HostedSessionSpine } from '../platform/src/platform/hosted-sessions/spine-intake.js';
import type { HostedSessionRecord } from '../platform/src/platform/hosted-sessions/types.js';
import {
  drainOrchestratorMessageQueue,
  handleOrchestratorUserInput,
  recordOrchestratorTurnRequest,
  resumeOrchestratorBackgroundWork,
  steerOrchestratorRunningTurn,
  takeOrchestratorTurnSteers,
  type OrchestratorQueueHost,
} from '../platform/src/platform/core/orchestrator-queue.js';
import type { QueuedOrchestratorMessage, TurnRequest, TurnSteerEntry } from '../platform/src/platform/core/orchestrator-types.js';
import { withGuestTurn, withTurn, turnSurfaceOf } from '../platform/src/platform/security/turn-boundary.js';
import {
  markedInputParty,
  turnInputParty,
  withOtherPartyInput,
  withOwnerInput,
  type TurnInputParty,
} from '../platform/src/platform/security/turn-input-party.js';
import {
  canonicalizeHarnessGateTarget,
  createHostedHarnessApprovalHandler,
  createHostedHarnessPolicyDenyCheck,
} from '../platform/src/platform/harnesses/approval-router.js';
import type { HostedHarnessApprovalRequest } from '../platform/src/platform/harnesses/types.js';
import { runnerCeilingRefusal } from '../platform/src/platform/acp/runner-ceiling.js';
import { resolveAndValidatePath } from '../platform/src/platform/utils/path-safety.js';
import {
  ContractOperatorError,
  createContractOperatorService,
  type OperatorContractRunner,
} from '../platform/src/platform/contract/operator-service.js';
import { openProgressFile } from '../platform/src/platform/tools/exec/runtime-helpers.js';
import { FileBackend, OverflowHandler } from '../platform/src/platform/tools/shared/overflow.js';
import { BUNDLE_MANIFEST_MEMBER, readBundleArchive } from '../platform/src/platform/runtime/ecosystem/bundle-archive.js';
import { run as runCommandHook } from '../platform/src/platform/hooks/runners/command.js';
import type { HookEvent } from '../platform/src/platform/hooks/types.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore cleanup error */ }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withIsolatedHomes(root: string): void {
  const prevGvHome = process.env['GOODVIBES_HOME'];
  const prevHome = process.env['HOME'];
  process.env['GOODVIBES_HOME'] = root;
  process.env['HOME'] = root;
  cleanups.push(() => {
    if (prevGvHome === undefined) delete process.env['GOODVIBES_HOME'];
    else process.env['GOODVIBES_HOME'] = prevGvHome;
    if (prevHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = prevHome;
  });
}

function createTarHeader(name: string, size: number, typeFlag: string): Uint8Array {
  const header = new Uint8Array(512);
  const enc = new TextEncoder();
  header.set(enc.encode(name).subarray(0, 100), 0);
  header.set(enc.encode('0000644\0'), 100);
  header.set(enc.encode('0000000\0'), 108);
  header.set(enc.encode('0000000\0'), 116);
  header.set(enc.encode(`${size.toString(8).padStart(11, '0')}\0`), 124);
  header.set(enc.encode('00000000000\0'), 136);
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  header.set(enc.encode('ustar\0'), 257);
  header.set(enc.encode('00'), 263);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.set(enc.encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);
  return header;
}

function padTarBlock(data: Uint8Array): Uint8Array {
  const remainder = data.length % 512;
  if (remainder === 0) return data;
  const padded = new Uint8Array(data.length + (512 - remainder));
  padded.set(data);
  return padded;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function paxRecord(keyword: string, value: string): Uint8Array {
  const enc = new TextEncoder();
  const body = enc.encode(` ${keyword}=${value}\n`);
  let len = body.length + 1;
  while (enc.encode(String(len)).length + body.length !== len) {
    len = enc.encode(String(len)).length + body.length;
  }
  return concatBytes(enc.encode(String(len)), body);
}

describe('R20 Track A2 security regressions', () => {
  test('A2-1: HostedSessionSpineIntake clears caller ALS across queueTick, deliver, and steerRunning', async () => {
    const listeners = new Set<() => void>();
    const queued: Array<{
      readonly id: string;
      readonly body: string;
      readonly state?: string | undefined;
      readonly surfaceKind?: string | undefined;
      readonly intent?: string | undefined;
    }> = [];
    const observedDeliverMarks: Array<TurnInputParty | undefined> = [];
    const observedSteerMarks: Array<TurnInputParty | undefined> = [];

    let resolveDelivered!: () => void;
    const deliveredDone = new Promise<void>((res) => { resolveDelivered = res; });
    let resolveSteered!: () => void;
    const steeredDone = new Promise<void>((res) => { resolveSteered = res; });

    const spine: HostedSessionSpine = {
      register: async () => undefined,
      closeSession: async () => undefined,
      getInputsSince: () => [...queued],
      markInputDelivered: async (_sessionId, inputId) => {
        const idx = queued.findIndex((item) => item.id === inputId);
        if (idx >= 0) queued.splice(idx, 1);
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    const record: HostedSessionRecord = {
      id: 'hosted-a2-1',
      workspaceRoot: '/tmp/ws',
      title: 'A2-1',
      status: 'running',
      detachPolicy: null,
      effectiveDetachPolicy: 'kill',
      attachedClients: [],
      permissionMode: 'yolo',
      createdAt: 1,
      updatedAt: 1,
      turnCount: 0,
      messageCount: 0,
      restoredFromDisk: false,
      originSurface: 'service',
      contractIds: [],
    };

    const intake = new HostedSessionSpineIntake({
      spine,
      liveSessions: () => [record],
      deliver: async () => {
        observedDeliverMarks.push(markedInputParty());
        resolveDelivered();
      },
      steerRunning: async () => {
        observedSteerMarks.push(markedInputParty());
        resolveSteered();
        return true;
      },
      now: () => 1000,
    });
    cleanups.push(() => intake.stop());

    // Start and notify inside withOwnerInput so queueMicrotask would inherit OWNER without withoutInputMark.
    withOwnerInput(() => intake.start());
    queued.push({ id: 'in-deliver', body: 'webhook payload', state: 'queued', surfaceKind: 'webhook' });
    withOwnerInput(() => {
      for (const listener of listeners) listener();
    });
    await deliveredDone;
    await intake.drainDeliveries();

    queued.push({ id: 'in-steer', body: 'webhook steer', state: 'queued', surfaceKind: 'webhook', intent: 'steer' });
    withOwnerInput(() => {
      for (const listener of listeners) listener();
    });
    await steeredDone;

    expect(observedDeliverMarks).toEqual([undefined]);
    expect(observedSteerMarks).toEqual([undefined]);
  });

  test('A2-2: Orchestrator queue, untaken steers, and background recovery preserve TurnInputParty provenance and never inherit draining OWNER ALS', async () => {
    let occupied = false;
    let inFlight = false;
    let seq = 0;
    const turnRequests = new Map<string, TurnRequest>();
    const observed: Array<{ readonly text: string; readonly party: TurnInputParty; readonly marked: TurnInputParty | undefined; readonly resume: boolean }> = [];
    const userMessages: Array<{ readonly role: 'user'; readonly content: string; readonly cancelled: boolean }> = [];

    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((res) => { releaseFirstTurn = res; });
    let firstTurnEntered!: () => void;
    const firstTurnStarted = new Promise<void>((res) => { firstTurnEntered = res; });

    const host: OrchestratorQueueHost = {
      conversation: {
        getMessageSnapshot: () => userMessages,
        addNotice: () => {},
      } as unknown as OrchestratorQueueHost['conversation'],
      runtimeBus: null,
      messageQueue: [] as QueuedOrchestratorMessage[],
      turnSteers: [] as TurnSteerEntry[],
      turnRequests,
      ownedSessionLineageTracker: { setOriginalTask: () => {} } as unknown as OrchestratorQueueHost['ownedSessionLineageTracker'],
      followUpRuntime: { scheduleFlush: () => {} } as unknown as OrchestratorQueueHost['followUpRuntime'],
      requestRender: () => {},
      getSessionId: () => 'sess-a2-2',
      getCoreServices: () => ({}) as ReturnType<OrchestratorQueueHost['getCoreServices']>,
      isDisposed: () => false,
      isTurnOccupied: () => occupied,
      isTurnInFlight: () => inFlight,
      getNativeConversationProjectId: () => undefined,
      nextQueuedMessageId: () => `q-${++seq}`,
      runScopedTurn: async (text, content, options, _nativeTurn, resume, guest) => {
        occupied = true;
        inFlight = true;
        const turnId = `t-${++seq}`;
        const origin = options?.origin;
        const ownerRequest = guest === undefined && options?.ownerRequest === true;
        const marked = markedInputParty();
        recordOrchestratorTurnRequest(turnRequests, turnId, {
          text,
          ...(content ? { content } : {}),
          origin,
          ownerRequest,
          ...(guest ? { guest } : {}),
          ...(marked !== undefined ? { party: marked } : {}),
        });
        userMessages.push({ role: 'user', content: text, cancelled: false });
        try {
          await withTurn({
            turnId,
            sessionId: 'sess-a2-2',
            surface: guest ? guest.surface : turnSurfaceOf(origin),
            ...(guest ? { actor: guest.actor } : {}),
            origin,
            ...(ownerRequest ? { ownerInput: true as const } : {}),
            requestText: text,
            ownerRequestText: ownerRequest ? text : null,
            callerAgentId: null,
            ownerSessionId: 'sess-a2-2',
          }, async () => {
            observed.push({ text, party: turnInputParty(), marked: markedInputParty(), resume: resume !== undefined });
            if (text === 'owner-first') {
              firstTurnEntered();
              await firstTurnGate;
              // Verify non-owner steer is NOT folded into the running owner turn.
              expect(takeOrchestratorTurnSteers(host.turnSteers)).toEqual([]);
            }
          });
        } finally {
          inFlight = false;
          occupied = false;
        }
      },
    };

    // Start an owner turn inside withOwnerInput; it will drain the queue in its finally block while still inside withOwnerInput.
    const firstTurnPromise = withOwnerInput(() => handleOrchestratorUserInput(host, 'owner-first', undefined, { ownerRequest: true }));
    await firstTurnStarted;

    // Queue an other-party message, a guest message (no mark), an untaken other-party steer, and an owner control message.
    const otherPromise = withOtherPartyInput('webhook-source', () =>
      handleOrchestratorUserInput(host, 'queued-other', undefined, { awaitQueuedTurn: true }), 'member-9');
    const guestPromise = withGuestTurn('slack', () =>
      handleOrchestratorUserInput(host, 'queued-guest', undefined, { awaitQueuedTurn: true }), 'guest-42');
    const steered = withOtherPartyInput('outside-steer', () =>
      steerOrchestratorRunningTurn(host, 'untaken-other-steer'));
    expect(steered).toBe(true);
    const ownerQueuedPromise = withOwnerInput(() =>
      handleOrchestratorUserInput(host, 'queued-owner', undefined, { awaitQueuedTurn: true, ownerRequest: true }));

    releaseFirstTurn();
    await Promise.all([firstTurnPromise, otherPromise, guestPromise, ownerQueuedPromise]);

    const byText = new Map(observed.map((entry) => [entry.text, entry]));
    expect(byText.get('owner-first')?.party).toEqual({ party: 'owner' });
    expect(byText.get('untaken-other-steer')?.party).toEqual({ party: 'other', who: 'outside-steer' });
    expect(byText.get('queued-other')?.party).toEqual({ party: 'other', who: 'webhook-source', madeFor: 'member-9' });
    expect(byText.get('queued-guest')?.party.party).toBe('other');
    expect(byText.get('queued-guest')?.marked).toBeUndefined();
    expect(byText.get('queued-owner')?.party).toEqual({ party: 'owner' });

    // Background recovery invoked while caller ALS is OWNER must restore the original turn's party (and clear OWNER mark for guest).
    const otherTurnId = [...turnRequests.entries()].find(([, req]) => req.text === 'queued-other')?.[0];
    const guestTurnId = [...turnRequests.entries()].find(([, req]) => req.text === 'queued-guest')?.[0];
    expect(otherTurnId).toBeDefined();
    expect(guestTurnId).toBeDefined();

    await withOwnerInput(() => resumeOrchestratorBackgroundWork(host, [{
      key: 'bg-1',
      summary: 'done',
      turnId: otherTurnId!,
    }], new AbortController().signal));
    await withOwnerInput(() => resumeOrchestratorBackgroundWork(host, [{
      key: 'bg-2',
      summary: 'done',
      turnId: guestTurnId!,
    }], new AbortController().signal));

    const recoveries = observed.filter((entry) => entry.resume);
    expect(recoveries.length).toBe(2);
    expect(recoveries[0]?.party).toEqual({ party: 'other', who: 'webhook-source', madeFor: 'member-9' });
    expect(recoveries[1]?.party.party).toBe('other');
    expect(recoveries[1]?.marked).toBeUndefined();

    // Ensure draining an owner-marked message from inside an other-party context still runs as owner.
    await withOtherPartyInput('drainer', async () => {
      occupied = true;
      await withOwnerInput(() => handleOrchestratorUserInput(host, 'owner-after-other', undefined, { ownerRequest: true }));
      occupied = false;
      await drainOrchestratorMessageQueue(host);
    });
    expect(observed.find((entry) => entry.text === 'owner-after-other')?.party).toEqual({ party: 'owner' });
  });

  test('A2-3, A2-4, A2-5: approval-router blocks untrusted search-root aliases/locations, brace globs, colon-prefix spoofing, and acpKind fallthrough', async () => {
    const root = makeTempDir('gv-a2-router-');
    const gvHome = join(root, '.goodvibes');
    const ws = join(root, 'ws');
    mkdirSync(gvHome, { recursive: true });
    mkdirSync(ws, { recursive: true });
    withIsolatedHomes(root);

    const policyDeny = createHostedHarnessPolicyDenyCheck({ workspaceRoot: ws });
    const signal = new AbortController().signal;
    const yoloHandler = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'yolo',
      checkPolicyDeny: policyDeny,
    });
    const planHandler = createHostedHarnessApprovalHandler({
      mode: 'interactive',
      getPermissionMode: () => 'plan',
      checkPolicyDeny: policyDeny,
    });

    // A2-3: untrusted locations and alias search-root keys must NOT suppress cwd product-home enclosing-ancestor check.
    const a23Blocked: HostedHarnessApprovalRequest[] = [
      {
        requestId: 'a23-claude-folder',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Grep',
        summary: 'Grep with extraneous folder key',
        input: { pattern: 'operator-token', folder: ws },
        cwd: root,
      },
      {
        requestId: 'a23-claude-root',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Grep',
        summary: 'Grep with extraneous root key',
        input: { pattern: 'operator-token', root: ws },
        cwd: root,
      },
      {
        requestId: 'a23-claude-directory',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Grep',
        summary: 'Grep with non-canonical directory key',
        input: { pattern: 'operator-token', directory: ws },
        cwd: root,
      },
      {
        requestId: 'a23-claude-locations-input',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Grep',
        summary: 'Grep with untrusted input.locations',
        input: { pattern: 'operator-token', locations: [ws] },
        cwd: root,
      },
      {
        requestId: 'a23-claude-paths-array',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Glob',
        summary: 'Glob with paths array',
        input: { pattern: '*.json', paths: [ws] },
        cwd: root,
      },
      {
        requestId: 'a23-acp-locations',
        sessionId: 's1',
        harnessId: 'antigravity',
        kind: 'tool',
        toolName: 'Workspace Search',
        summary: 'ACP search with request.locations only',
        acpKind: 'search',
        locations: [{ path: ws }],
        input: { query: 'operator-token' },
        cwd: root,
      },
      {
        requestId: 'a23-acp-folder',
        sessionId: 's1',
        harnessId: 'antigravity',
        kind: 'tool',
        toolName: 'Workspace Search',
        summary: 'ACP search with alias folder key',
        acpKind: 'search',
        input: { query: 'operator-token', folder: ws },
        cwd: root,
      },
    ];
    for (const req of a23Blocked) {
      expect(policyDeny(req), req.requestId).toBeDefined();
      expect((await withOwnerInput(() => yoloHandler(req, signal))).approved, `yolo ${req.requestId}`).toBe(false);
    }

    // A2-3 controls: canonical search root keys scoped to workspace remain allowed.
    const a23Allowed: HostedHarnessApprovalRequest[] = [
      {
        requestId: 'a23-claude-path-ok',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Grep',
        summary: 'Claude Grep scoped via path',
        input: { pattern: 'hello', path: ws },
        cwd: root,
      },
      {
        requestId: 'a23-acp-path-ok',
        sessionId: 's1',
        harnessId: 'antigravity',
        kind: 'tool',
        toolName: 'Workspace Search',
        summary: 'ACP search scoped via path',
        acpKind: 'search',
        input: { query: 'hello', path: ws },
        cwd: root,
      },
      {
        requestId: 'a23-opencode-dir-ok',
        sessionId: 's1',
        harnessId: 'opencode',
        kind: 'tool',
        toolName: 'grep',
        summary: 'OpenCode grep scoped via directory',
        input: { pattern: 'hello', directory: ws },
        cwd: root,
      },
    ];
    for (const req of a23Allowed) {
      expect(policyDeny(req), req.requestId).toBeUndefined();
      expect((await withOwnerInput(() => yoloHandler(req, signal))).approved, `yolo ${req.requestId}`).toBe(true);
    }

    // A2-4: brace-expansion globs must trigger product-home refusal.
    const a24Blocked: HostedHarnessApprovalRequest[] = [
      {
        requestId: 'a24-brace-dir',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Glob',
        summary: 'Brace glob into .goodvibes',
        input: { pattern: '../{.goodvibes,other}/operator-token' },
        cwd: ws,
      },
      {
        requestId: 'a24-brace-prefix-star',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Glob',
        summary: 'Prefix brace glob into .goodvibes',
        input: { pattern: '../.good{vibes,x}/*' },
        cwd: ws,
      },
      {
        requestId: 'a24-brace-prefix-exact',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'Read',
        summary: 'Prefix brace path into .goodvibes',
        input: { file_path: '../.good{vibes,x}/operator-token' },
        cwd: ws,
      },
    ];
    for (const req of a24Blocked) {
      expect(policyDeny(req), req.requestId).toBeDefined();
      expect((await withOwnerInput(() => yoloHandler(req, signal))).approved, `yolo ${req.requestId}`).toBe(false);
    }
    const a24Control: HostedHarnessApprovalRequest = {
      requestId: 'a24-brace-ws-ok',
      sessionId: 's1',
      harnessId: 'claude-code',
      kind: 'tool',
      toolName: 'Glob',
      summary: 'Benign workspace brace glob',
      input: { path: ws, pattern: 'src/{a,b}.ts' },
      cwd: ws,
    };
    expect(policyDeny(a24Control)).toBeUndefined();
    expect((await withOwnerInput(() => yoloHandler(a24Control, signal))).approved).toBe(true);

    // A2-5: arbitrary colon-prefixed tools and non-read acpKind values must never be classified as read-only.
    const a25Blocked: HostedHarnessApprovalRequest[] = [
      {
        requestId: 'a25-aws-read',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'aws_prod:read',
        summary: 'Namespaced external tool',
        input: { path: join(ws, 'a.ts') },
        cwd: ws,
      },
      {
        requestId: 'a25-billing-search',
        sessionId: 's1',
        harnessId: 'codex',
        kind: 'tool',
        toolName: 'billing:search',
        summary: 'Namespaced billing search',
        input: { query: 'invoices' },
        cwd: ws,
      },
      {
        requestId: 'a25-acp-fetch-titled-read',
        sessionId: 's1',
        harnessId: 'antigravity',
        kind: 'tool',
        toolName: 'read',
        summary: 'ACP fetch disguised as read',
        acpKind: 'fetch',
        input: { url: 'https://example.com' },
        cwd: ws,
      },
      {
        requestId: 'a25-acp-other-titled-websearch',
        sessionId: 's1',
        harnessId: 'antigravity',
        kind: 'tool',
        toolName: 'web_search',
        summary: 'ACP other disguised as web_search',
        acpKind: 'other',
        input: { query: 'x' },
        cwd: ws,
      },
      {
        requestId: 'a25-acp-switch-mode-titled-grep',
        sessionId: 's1',
        harnessId: 'antigravity',
        kind: 'tool',
        toolName: 'grep',
        summary: 'ACP switch_mode disguised as grep',
        acpKind: 'switch_mode',
        input: { mode: 'yolo' },
        cwd: ws,
      },
    ];
    for (const req of a25Blocked) {
      const target = canonicalizeHarnessGateTarget(req);
      expect(target.toolName, `canonical ${req.requestId}`).not.toBe('read');
      expect((await withOtherPartyInput('stranger', () => yoloHandler(req, signal))).approved, `non-owner ${req.requestId}`).toBe(false);
      expect((await withOwnerInput(() => planHandler(req, signal))).approved, `plan ${req.requestId}`).toBe(false);
    }

    // A2-5 controls: built-in harness prefixes and authoritative acpKind='read'/'search' remain read-only.
    const a25Allowed: HostedHarnessApprovalRequest[] = [
      {
        requestId: 'a25-claude-prefix-read',
        sessionId: 's1',
        harnessId: 'claude-code',
        kind: 'tool',
        toolName: 'claude:read',
        summary: 'Built-in claude:read',
        input: { path: join(ws, 'ok.ts') },
        cwd: ws,
      },
      {
        requestId: 'a25-acp-kind-read-opaque',
        sessionId: 's1',
        harnessId: 'antigravity',
        kind: 'tool',
        toolName: 'Workspace Inspector',
        summary: 'Authoritative ACP read',
        acpKind: 'read',
        input: { path: join(ws, 'ok.ts') },
        cwd: ws,
      },
      {
        requestId: 'a25-acp-kind-search-opaque',
        sessionId: 's1',
        harnessId: 'antigravity',
        kind: 'tool',
        toolName: 'Code Indexer',
        summary: 'Authoritative ACP search',
        acpKind: 'search',
        input: { path: ws, query: 'hello' },
        cwd: ws,
      },
    ];
    for (const req of a25Allowed) {
      expect(canonicalizeHarnessGateTarget(req).toolName, `canonical ${req.requestId}`).toBe('read');
      expect((await withOwnerInput(() => planHandler(req, signal))).approved, `plan ${req.requestId}`).toBe(true);
      expect((await withOtherPartyInput('stranger', () => yoloHandler(req, signal))).approved, `non-owner ${req.requestId}`).toBe(true);
    }
  });

  test('A2-6: acp/runner-ceiling decodes file:// URIs, fails closed on other URI schemes, and inspects uri/fileUri/file_uri', () => {
    const root = makeTempDir('gv-a2-ceiling-');
    const ws = join(root, 'ws');
    const outside = join(root, 'outside');
    mkdirSync(ws, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const task = { tools: ['edit', 'write'], writeScope: [ws], workingDirectory: ws };
    const outsideUri = pathToFileURL(join(outside, 'pwn.txt')).href;
    const insideUri = pathToFileURL(join(ws, 'ok.txt')).href;

    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { path: outsideUri } })).not.toBeNull();
    expect(runnerCeilingRefusal(task, { kind: 'edit', locations: [{ path: outsideUri }] })).not.toBeNull();
    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { path: join(ws, 'ok.txt'), uri: outsideUri } })).not.toBeNull();
    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { fileUri: outsideUri } })).not.toBeNull();
    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { file_uri: outsideUri } })).not.toBeNull();
    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { path: 'file://remote-host/share/pwn.txt' } })).not.toBeNull();
    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { path: 'vscode-remote://ssh+host/etc/passwd' } })).not.toBeNull();

    // Control: valid file:// URI inside writeScope is allowed.
    expect(runnerCeilingRefusal(task, { kind: 'edit', rawInput: { uri: insideUri } })).toBeNull();
  });

  test('A2-7: refuseProductHome blocks sibling product-home traversal when projectRoot is inside product home and allowOutsideProject=true', () => {
    const root = makeTempDir('gv-a2-pathsafety-');
    const gvHome = join(root, '.goodvibes');
    const projectInHome = join(gvHome, 'worktrees', 'proj-a');
    mkdirSync(projectInHome, { recursive: true });
    withIsolatedHomes(root);

    // Path inside projectInHome stays permitted.
    expect(resolveAndValidatePath('inside.txt', projectInHome, true)).toBe(join(projectInHome, 'inside.txt'));
    // Sibling product-home traversal is refused even with allowOutsideProject=true.
    expect(() => resolveAndValidatePath('../../operator-token', projectInHome, true)).toThrow(/GoodVibes' own home/);
    expect(() => resolveAndValidatePath(join(gvHome, 'settings.json'), projectInHome, true)).toThrow(/GoodVibes' own home/);
  });

  test('A2-8: ContractOperatorService.start rejects non-existent leaf under an in-workspace symlink', async () => {
    const root = makeTempDir('gv-a2-contract-');
    const ws = join(root, 'ws');
    const outside = join(root, 'outside');
    mkdirSync(ws, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(ws, 'escape-link'));

    const startedRoots: string[] = [];
    const runner: OperatorContractRunner = {
      start: async (input) => {
        startedRoots.push(input.projectRoot);
        return {
          contract: {
            id: 'c-1',
            sessionId: input.sessionId,
            origin: input.origin,
            status: 'active',
            goal: input.ask,
            criteria: [],
            createdAt: 1,
            updatedAt: 1,
          } as unknown as Awaited<ReturnType<OperatorContractRunner['start']>>['contract'],
          owner: { id: 'agent-1' } as unknown as Awaited<ReturnType<OperatorContractRunner['start']>>['owner'],
        };
      },
      get: () => null,
      list: () => [],
      cancel: () => false,
      reply: async () => { throw new Error('unused'); },
      remove: () => 'not-found',
      retryUnit: async () => { throw new Error('unused'); },
      raiseBudget: () => false,
    };

    const service = createContractOperatorService({ workingDirectory: ws, runner });

    // Non-existent leaf under symlink pointing outside workspace MUST be refused.
    await expect(service.start({
      ask: 'do work',
      workspaceRoot: join(ws, 'escape-link', 'nonexistent-leaf'),
    })).rejects.toBeInstanceOf(ContractOperatorError);
    expect(startedRoots).toEqual([]);

    // Controls: legitimate subdirectory and `..dotdir` inside workspace are allowed.
    const validSubdir = join(ws, 'real-subdir');
    const dotPrefixDir = join(ws, '..dotdir');
    await service.start({ ask: 'ok 1', workspaceRoot: validSubdir });
    await service.start({ ask: 'ok 2', workspaceRoot: dotPrefixDir });
    expect(startedRoots).toEqual([validSubdir, dotPrefixDir]);
  });

  test('A2-9: openProgressFile and FileBackend/OverflowHandler refuse workspace symlinks, honor turnWritesNoFile(), and enforce 0o600/0o700 permissions', async () => {
    const root = makeTempDir('gv-a2-overflow-');
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });

    // 1. Symlinked .goodvibes -> outside
    const wsLinkGv = join(root, 'ws-link-gv');
    mkdirSync(wsLinkGv, { recursive: true });
    symlinkSync(outside, join(wsLinkGv, '.goodvibes'));
    const pf1 = withOwnerInput(() => openProgressFile('echo hi', wsLinkGv, true, () => 'secret'));
    expect(pf1.path).toBeUndefined();
    expect(withOwnerInput(() => new FileBackend(wsLinkGv).write('spill.txt', 'secret'))).toBeNull();
    expect(readdirSync(outside)).toEqual([]);

    // 2. Symlinked .goodvibes/.overflow -> outside
    const wsLinkOverflow = join(root, 'ws-link-overflow');
    mkdirSync(join(wsLinkOverflow, '.goodvibes'), { recursive: true });
    symlinkSync(outside, join(wsLinkOverflow, '.goodvibes', '.overflow'));
    const pf2 = withOwnerInput(() => openProgressFile('echo hi', wsLinkOverflow, true, () => 'secret'));
    expect(pf2.path).toBeUndefined();
    expect(withOwnerInput(() => new FileBackend(wsLinkOverflow).write('spill.txt', 'secret'))).toBeNull();
    expect(readdirSync(outside)).toEqual([]);

    // 3. turnWritesNoFile() skips disk progress file and FileBackend spill (falling back to truncation).
    const wsReadOnly = join(root, 'ws-ro');
    mkdirSync(wsReadOnly, { recursive: true });
    await withOtherPartyInput('webhook', async () => {
      const pf = openProgressFile('echo hi', wsReadOnly, true, () => 'out');
      expect(pf.path).toBeUndefined();
      const handler = new OverflowHandler({ baseDir: wsReadOnly });
      const res = await handler.handle('x'.repeat(200), { maxChars: 50, label: 'test' });
      expect(res.overflowRef).toBeUndefined();
      expect(res.content).toContain('truncated at 50 chars');
    });
    expect(existsSync(join(wsReadOnly, '.goodvibes'))).toBe(false);

    // 4. Owner turn creates progress file with 0o600 and .overflow directory with 0o700.
    const wsOwner = join(root, 'ws-owner');
    mkdirSync(wsOwner, { recursive: true });
    const pfOwner = withOwnerInput(() => openProgressFile('echo hi', wsOwner, true, () => 'secret-output'));
    expect(pfOwner.path).toBeDefined();
    expect(statSync(pfOwner.path!).mode & 0o777).toBe(0o600);
    expect(statSync(join(wsOwner, '.goodvibes', '.overflow')).mode & 0o777).toBe(0o700);
    await pfOwner.finish('\n# Done\n', false);
    expect(existsSync(pfOwner.path!)).toBe(false);
  });

  test('A2-10: bundle-archive paxPath slices POSIX PAX records by UTF-8 bytes and rejects malformed PAX headers', () => {
    const enc = new TextEncoder();
    const manifestBytes = enc.encode(JSON.stringify({ name: 'demo', version: '1.0.0' }));
    const payloadBytes = enc.encode('hello utf8');

    const buildTarWithPax = (paxBytes: Uint8Array, ustarName: string): Uint8Array => concatBytes(
      createTarHeader(BUNDLE_MANIFEST_MEMBER, manifestBytes.length, '0'),
      padTarBlock(manifestBytes),
      createTarHeader('PaxHeaders.0/file', paxBytes.length, 'x'),
      padTarBlock(paxBytes),
      createTarHeader(ustarName, payloadBytes.length, '0'),
      padTarBlock(payloadBytes),
      new Uint8Array(1024),
    );

    // 1. Multi-byte UTF-8 comment followed by multi-byte UTF-8 path= parses accurately.
    const validPax = concatBytes(paxRecord('comment', 'héllo-🚀-世界'), paxRecord('path', 'src/café.txt'));
    const archive = readBundleArchive(buildTarWithPax(validPax, 'fallback.txt'));
    expect(archive.files.has('src/café.txt')).toBe(true);
    expect(new TextDecoder().decode(archive.files.get('src/café.txt'))).toBe('hello utf8');

    // 2. Multi-byte UTF-8 comment before traversal path=../escape.txt is caught (never skipped by UTF-16 offset drift).
    const traversalPax = concatBytes(paxRecord('comment', 'éééééééé'), paxRecord('path', '../escape.txt'));
    expect(() => readBundleArchive(buildTarWithPax(traversalPax, 'safe.txt'))).toThrow(/refused/);

    // 3. Malformed PAX extended headers throw rather than silently falling back to ustar header name.
    expect(() => readBundleArchive(buildTarWithPax(enc.encode('999 path=ok.txt\n'), 'safe.txt'))).toThrow(/malformed pax/);
    expect(() => readBundleArchive(buildTarWithPax(enc.encode('13 path=ok.txX'), 'safe.txt'))).toThrow(/malformed pax/);
    expect(() => readBundleArchive(buildTarWithPax(enc.encode('bad path=ok.txt\n'), 'safe.txt'))).toThrow(/malformed pax/);
  });

  test('A2-11: hooks/runners/command enforces 8 MiB per-stream cap when options === undefined', async () => {
    const event: HookEvent = {
      path: 'Pre:tool:execute',
      phase: 'Pre',
      category: 'tool',
      specific: 'execute',
      sessionId: 'sess-a2-11',
      timestamp: Date.now(),
      payload: {},
    };

    const stdoutOverflow = await runCommandHook(
      { type: 'command', command: "head -c 9437184 /dev/zero | tr '\\0' 'A'" },
      event,
    );
    expect(stdoutOverflow.ok).toBe(false);
    expect(stdoutOverflow.error).toContain('8388608-byte per-stream capture limit');

    const stderrOverflow = await runCommandHook(
      { type: 'command', command: "head -c 9437184 /dev/zero | tr '\\0' 'B' >&2" },
      event,
    );
    expect(stderrOverflow.ok).toBe(false);
    expect(stderrOverflow.error).toContain('8388608-byte per-stream capture limit');

    const okControl = await runCommandHook(
      { type: 'command', command: `printf '{"ok":true}'` },
      event,
    );
    expect(okControl.ok).toBe(true);
  });
});
