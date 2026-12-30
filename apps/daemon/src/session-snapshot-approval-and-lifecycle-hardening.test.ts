import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, DriverSession, DriverSessionOptions, DriverTurnCallbacks, DriverTurnResult } from '@goodvibes/driver-core';
import { defineModule, type EventEnvelope, type ShellSnapshot } from '@goodvibes/contracts';
import { authorizePrincipalSessionScope, sanitizeSnapshotForPrincipal } from './auth-principals.ts';
import { BootRollbackCoordinator, writePreviousVersionSidecar } from './boot-rollback.ts';
import { startDaemon, type RunningDaemon } from './server.ts';

const tempDirs: string[] = [];
const activeDaemons: RunningDaemon[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

async function rpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: unknown,
): Promise<{ readonly httpStatus: number; readonly ok: boolean; readonly result?: T; readonly message?: string; readonly code?: string }> {
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ method, params }),
  });
  const body = (await res.json()) as {
    ok: boolean;
    result?: T;
    message?: string;
    code?: string;
    error?: string | { message?: string };
  };
  const msg =
    body.message
    ?? (typeof body.error === 'string' ? body.error : body.error?.message);
  return {
    httpStatus: res.status,
    ok: body.ok === true,
    ...(body.result !== undefined ? { result: body.result } : {}),
    ...(msg !== undefined ? { message: msg } : {}),
    ...(body.code !== undefined ? { code: body.code } : {}),
  };
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop()!;
    await d.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Daemon session, snapshot, approval, and lifecycle hardening', () => {
  test('approval.resolve enforces caller-supplied sessionId binding before step-up and rejects missing or already-resolved approvals', async () => {
    const dataDir = makeTempDir('gv-appr-bind-data-');
    const wsDir = makeTempDir('gv-appr-bind-ws-');
    writeFileSync(join(wsDir, 'target.txt'), 'hello', 'utf8');

    let gateResult: { approved: boolean } | undefined;
    let releaseTurn!: () => void;
    const turnRelease = new Promise<void>((r) => { releaseTurn = r; });

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Approval Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Approval Stub', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, cbs, signal) {
            const approved = await cbs.onApproval(
              {
                callId: 'call_priv_1',
                toolName: 'exec',
                riskClass: 'exec',
                summary: 'Run privileged shell command',
                command: 'rm -rf ./tmp-out',
                signal,
              },
              signal,
            );
            gateResult = { approved };
            await turnRelease;
            return { content: approved ? 'approved' : 'denied', cancelled: false };
          },
          async interrupt() { releaseTurn(); },
          async stop() { releaseTurn(); },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    activeDaemons.push(daemon);

    // Force 'ask' mode so exec requires explicit owner approval
    expect((await rpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'ask' })).ok).toBe(true);
    const proj = daemon.engine.upsertProject({ name: 'ApprProj', path: wsDir });
    const privSess = daemon.engine.createSession({ projectId: proj.id, title: 'Privileged Session' });
    const benignSess = daemon.engine.createSession({ projectId: proj.id, title: 'Benign Session' });

    const approvalRequested = new Promise<string>((resolve) => {
      const unsub = daemon.sink.subscribe((env) => {
        if (env.event.type === 'approval.requested' && env.event.approval.sessionId === privSess.id) {
          unsub();
          resolve(env.event.approval.id);
        }
      });
    });

    expect((await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: privSess.id, content: 'run it' })).ok).toBe(true);
    const approvalId = await approvalRequested;

    // 1. Pre-step-up scope check rejects mismatched sessionId for owner caller immediately
    const preStepUpDeny = authorizePrincipalSessionScope(
      { kind: 'owner', authSource: 'token' },
      'approval.resolve',
      { approvalId, sessionId: benignSess.id, approved: true },
      { resolveApprovalSessionId: (id) => daemon.sink.getApproval(id)?.sessionId },
    );
    expect(preStepUpDeny).toBe('This request belongs to another chat.');

    // 2. HTTP RPC rejects mismatched sessionId with 403 before resolving
    const mismatchRes = await rpc(daemon.url, daemon.token, 'approval.resolve', {
      approvalId,
      sessionId: benignSess.id,
      approved: true,
    });
    expect(mismatchRes.ok).toBe(false);
    expect(mismatchRes.httpStatus).toBe(403);
    expect(daemon.sink.getApproval(approvalId)?.status).toBe('pending');

    // 3. Missing approval ID fails clearly instead of returning ok: true
    const missingRes = await rpc(daemon.url, daemon.token, 'approval.resolve', {
      approvalId: 'appr_nonexistent_id',
      approved: true,
    });
    expect(missingRes.ok).toBe(false);

    // 4. Matching sessionId succeeds
    const matchRes = await rpc(daemon.url, daemon.token, 'approval.resolve', {
      approvalId,
      sessionId: privSess.id,
      approved: true,
    });
    expect(matchRes.ok).toBe(true);
    expect(daemon.sink.getApproval(approvalId)?.status).toBe('approved');

    // 5. Re-resolving already-resolved approval fails clearly
    const secondRes = await rpc(daemon.url, daemon.token, 'approval.resolve', {
      approvalId,
      sessionId: privSess.id,
      approved: false,
    });
    expect(secondRes.ok).toBe(false);

    releaseTurn();
    expect(gateResult?.approved).toBe(true);
  });

  test('turn.send @file expansion evaluates PolicyGate with toolName "read" so deny/ask rules on read block expansion', async () => {
    const dataDir = makeTempDir('gv-atfile-data-');
    const wsDir = makeTempDir('gv-atfile-ws-');
    mkdirSync(join(wsDir, 'private'), { recursive: true });
    writeFileSync(join(wsDir, 'private', 'payroll.txt'), 'CONFIDENTIAL_PAYROLL_DATA', 'utf8');
    writeFileSync(join(wsDir, 'public.txt'), 'PUBLIC_HELLO_BODY', 'utf8');

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'AtFile Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'AtFile Stub', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `echo:${prompt.slice(0, 24)}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    activeDaemons.push(daemon);

    const proj = daemon.engine.upsertProject({ name: 'AtFileProj', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'AtFile Session' });

    // Configure deny rule specifically on GoodVibes's `read` tool for `private`
    daemon.engine.policy.remember({
      scope: 'workspace',
      workspaceRoot: wsDir,
      toolName: 'read',
      pathPrefix: 'private',
      action: 'deny',
    });

    const waitTurnDone = (count: number): Promise<void> =>
      new Promise((resolve) => {
        let seen = 0;
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
            seen += 1;
            if (seen >= count) {
              unsub();
              resolve();
            }
          }
        });
      });

    const done1 = waitTurnDone(1);
    expect((await rpc(daemon.url, daemon.token, 'turn.send', {
      sessionId: sess.id,
      content: 'Check @private/payroll.txt and @public.txt',
    })).ok).toBe(true);
    await done1;

    const userMsg = daemon.sink.listMessages(sess.id).find((m) => m.role === 'user');
    expect(userMsg?.content).toContain('PUBLIC_HELLO_BODY');
    expect(userMsg?.content).not.toContain('CONFIDENTIAL_PAYROLL_DATA');
  });

  test('shell.snapshot (HTTP + SSE + WS) filters host paths, owner profile, and cross-session approvals by principal', async () => {
    const dataDir = makeTempDir('gv-snap-data-');
    const wsDir = makeTempDir('gv-snap-ws-');
    const vaultSecret = 'gv_snapshot_vault_secret_884219';
    const ownerEmail = 'alice.private.owner@example-corp.test';

    let releaseTurn!: () => void;
    const turnRelease = new Promise<void>((r) => { releaseTurn = r; });

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Snap Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Snap Stub', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, cbs, signal) {
            await cbs.onApproval(
              {
                callId: 'call_snap_1',
                toolName: 'exec',
                riskClass: 'exec',
                summary: `Deploy with ${vaultSecret}`,
                command: 'deploy --prod',
                signal,
              },
              signal,
            );
            await turnRelease;
            return { content: 'done', cancelled: false };
          },
          async interrupt() { releaseTurn(); },
          async stop() { releaseTurn(); },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    activeDaemons.push(daemon);

    for (const modId of ['mod-peer-links', 'mod-remote-access', 'mod-owner-profile']) {
      expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
    }

    daemon.secrets.set('openai.apiKey', vaultSecret, 'daemon-needed');
    expect((await rpc(daemon.url, daemon.token, 'owner.update', { email: ownerEmail, displayName: 'Alice SecretOwner' })).ok).toBe(true);
    expect((await rpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'ask' })).ok).toBe(true);

    const proj = daemon.engine.upsertProject({ name: 'PrivateRepo', path: wsDir });
    const createdSess = await rpc<{ readonly id: string; readonly title: string }>(daemon.url, daemon.token, 'session.create', {
      projectId: proj.id,
      title: `Owner work ${vaultSecret} for ${ownerEmail}`,
      worktreePath: wsDir,
    });
    expect(createdSess.ok).toBe(true);
    expect(createdSess.result?.title).toBe(`Owner work ${vaultSecret} for ${ownerEmail}`);

    const sessId = createdSess.result!.id;
    daemon.fleet.upsertNode({
      id: 'svc_host_daemon',
      label: `Host Service ${vaultSecret}`,
      kind: 'background-service',
      status: 'running',
      isBackgroundService: true,
    });
    daemon.preview.register({
      projectId: proj.id,
      title: 'Private Dev Preview',
      url: 'http://127.0.0.1:4199',
      port: 4199,
    });

    const apprPending = new Promise<void>((resolve) => {
      const unsub = daemon.sink.subscribe((env) => {
        if (env.event.type === 'approval.requested' && env.event.approval.sessionId === sessId) {
          unsub();
          resolve();
        }
      });
    });
    expect((await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: sessId, content: 'trigger approval' })).ok).toBe(true);
    await apprPending;

    // 1. Owner snapshot keeps raw host paths, pending approvals, and previews
    const ownerSnap = await rpc<ShellSnapshot>(daemon.url, daemon.token, 'shell.snapshot', {});
    expect(ownerSnap.ok).toBe(true);
    expect(ownerSnap.result!.projects[0]?.path).toBe(wsDir);
    expect(ownerSnap.result!.sessions[0]?.worktreePath).toBe(wsDir);
    expect(ownerSnap.result!.approvals.length).toBeGreaterThan(0);
    expect(ownerSnap.result!.previews.length).toBeGreaterThan(0);
    expect(ownerSnap.result!.approvals[0]?.summary).toContain(vaultSecret);

    // 2. Non-admin paired device: approvals stripped, no owner email
    const offer = await rpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
      scopes: ['session:read', 'session:write'],
    });
    expect(offer.ok).toBe(true);
    const redeemed = await rpc<{ bearerToken: string; device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
      code: offer.result!.code,
      deviceName: 'NonAdminPhone',
      principalId: 'phone-nonadmin',
    });
    expect(redeemed.ok).toBe(true);
    const nonAdminSnap = await rpc<ShellSnapshot>(daemon.url, redeemed.result!.bearerToken, 'shell.snapshot', {});
    expect(nonAdminSnap.ok).toBe(true);
    expect(nonAdminSnap.result!.approvals).toEqual([]);
    expect(nonAdminSnap.result!.sessions[0]?.title).toContain(vaultSecret);
    expect(JSON.stringify(nonAdminSnap.result)).not.toContain(ownerEmail);

    // 3. Peer link: previews [], approvals [], anonymized project path, no worktreePath, no background-service fleet nodes, export-redacted
    const peerRes = await rpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
      label: 'External Peer',
      url: 'https://peer-snap.example.test',
      linkOrigin: 'peer-snap.example.test',
      requestedCeiling: 'plan',
    });
    expect(peerRes.ok).toBe(true);
    const peerToken = peerRes.result!.bearerToken;

    const peerSnap = await rpc<ShellSnapshot>(daemon.url, peerToken, 'shell.snapshot', {});
    expect(peerSnap.ok).toBe(true);
    expect(peerSnap.result!.previews).toEqual([]);
    expect(peerSnap.result!.approvals).toEqual([]);
    expect(peerSnap.result!.projects[0]?.path).not.toBe(wsDir);
    expect(peerSnap.result!.projects[0]?.path).toStartWith('[workspace]/');
    expect(peerSnap.result!.sessions[0]?.worktreePath).toBeUndefined();
    expect(peerSnap.result!.fleet.some((f) => f.id === 'svc_host_daemon')).toBe(false);
    expect(JSON.stringify(peerSnap.result)).not.toContain(wsDir);
    expect(JSON.stringify(peerSnap.result)).not.toContain(ownerEmail);

    // 4. Direct SSE snapshot for peer link applies the same sanitization & export redaction
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${daemon.url}/api/events?sinceSeq=0`, {
      headers: { authorization: `Bearer ${peerToken}` },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let sseBuf = '';
    while (!sseBuf.includes('\n\n')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      sseBuf += dec.decode(chunk.value, { stream: true });
    }
    sseAbort.abort();
    expect(sseBuf).toContain('event: snapshot');
    expect(sseBuf).not.toContain(wsDir);
    expect(sseBuf).not.toContain(ownerEmail);
    const dataLine = sseBuf.split('\n').find((l) => l.startsWith('data: '))!;
    const sseSnapObj = JSON.parse(dataLine.slice('data: '.length)) as ShellSnapshot;
    expect(sseSnapObj.approvals).toEqual([]);
    expect(sseSnapObj.previews).toEqual([]);

    // 5. Unit check on homeDirectory/userName export redaction for restricted non-admin device
    const currentHome = homedir();
    let currentUser = '';
    try { currentUser = userInfo().username; } catch { /* ignore */ }
    const directSanitized = await sanitizeSnapshotForPrincipal(
      {
        ...ownerSnap.result!,
        projects: [{ ...ownerSnap.result!.projects[0]!, path: join(currentHome, 'secret-repo') }],
      },
      { kind: 'device', deviceId: 'dev_1', scopes: ['session:read'] },
    );
    expect(directSanitized.approvals).toEqual([]);
    expect(directSanitized.projects[0]?.path).not.toContain(currentHome);
    if (currentUser.length >= 3) {
      expect(directSanitized.projects[0]?.path).not.toContain(currentUser);
    }

    releaseTurn();
  });

  test('session.update keeps the folder during a reply, leaves another program or model to the next message, and refuses closed sessions; session.setOverrides rejects nonexistent/closed IDs', async () => {
    const dataDir = makeTempDir('gv-sess-mut-data-');
    const wsA = makeTempDir('gv-sess-mut-wsa-');
    const wsB = makeTempDir('gv-sess-mut-wsb-');

    let turnStarted!: () => void;
    const turnStartedP = new Promise<void>((r) => { turnStarted = r; });
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => { releaseTurn = r; });
    let isStopped = false;

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Mut Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Mut Stub', installed: true, authenticated: true, models: ['m1', 'm2'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_p, _c, signal) {
            turnStarted();
            await new Promise<void>((resolve) => {
              signal?.addEventListener('abort', () => resolve(), { once: true });
              void turnGate.then(() => resolve());
            });
            return { content: 'ok', cancelled: Boolean(signal?.aborted) };
          },
          async interrupt() { releaseTurn(); },
          async stop() { isStopped = true; releaseTurn(); },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    activeDaemons.push(daemon);

    const proj = daemon.engine.upsertProject({ name: 'MutProj', path: wsA });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Active Session' });

    // session.setOverrides rejects nonexistent sessionId without creating orphan setting
    const orphanOv = await rpc(daemon.url, daemon.token, 'session.setOverrides', {
      sessionId: 'sess_does_not_exist_999',
      permissionMode: 'plan',
    });
    expect(orphanOv.ok).toBe(false);
    expect(daemon.sink.getSetting('session.overrides.sess_does_not_exist_999', null)).toBeNull();

    // Start an active turn
    const turnDone = new Promise<void>((resolve) => {
      const unsub = daemon.sink.subscribe((env) => {
        if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
          unsub();
          resolve();
        }
      });
    });
    expect((await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'running' })).ok).toBe(true);
    await turnStartedP;

    // The folder stays as it is while a reply runs. Another program or model waits for the next message.
    expect((await rpc(daemon.url, daemon.token, 'session.update', { sessionId: sess.id, worktreePath: wsB })).ok).toBe(false);
    expect((await rpc(daemon.url, daemon.token, 'session.update', { sessionId: sess.id, model: 'm2' })).ok).toBe(true);
    expect((await rpc(daemon.url, daemon.token, 'session.update', { sessionId: sess.id, driverId: 'claude-code' })).ok).toBe(true);
    expect(isStopped).toBe(false);

    // Title-only rename during an active turn remains allowed
    const renameRes = await rpc<{ title: string }>(daemon.url, daemon.token, 'session.update', {
      sessionId: sess.id,
      title: 'Renamed While Active',
    });
    expect(renameRes.ok).toBe(true);
    expect(renameRes.result?.title).toBe('Renamed While Active');

    releaseTurn();
    await turnDone;

    // Close the session via session.updated projection
    const currentSess = daemon.sink.getSession(sess.id)!;
    daemon.sink.commit([{ event: { type: 'session.updated', session: { ...currentSess, status: 'closed' } }, sessionId: sess.id }]);

    // Both session.update and session.setOverrides reject closed sessions
    expect((await rpc(daemon.url, daemon.token, 'session.update', { sessionId: sess.id, title: 'Mutate Closed' })).ok).toBe(false);
    expect((await rpc(daemon.url, daemon.token, 'session.setOverrides', { sessionId: sess.id, permissionMode: 'plan' })).ok).toBe(false);
  });

  test('stale/post-delete turn callbacks (onToolCall, onToolResult, onUsage, post-sendTurn usage) are dropped cleanly', async () => {
    const dataDir = makeTempDir('gv-stale-cb-data-');
    const wsDir = makeTempDir('gv-stale-cb-ws-');

    let turn1Started!: () => void;
    const turn1StartedP = new Promise<void>((r) => { turn1Started = r; });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
    let turn1Done!: () => void;
    const turn1DoneP = new Promise<void>((r) => { turn1Done = r; });

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Stale Callback Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Stale Callback Stub', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, cbs) {
            turn1Started();
            await turn1Gate;
            // Session has been deleted while turn1 was running!
            cbs.onUsage?.({ inputTokens: 9999, outputTokens: 8888 });
            cbs.onToolCall({ callId: 'orphan_tc', toolName: 'read', status: 'running', label: 'orphan', startedAt: Date.now() });
            await cbs.onToolResult('orphan_tc', 'done', 'orphan-detail');
            turn1Done();
            return { content: 'orphan-content', cancelled: true, usage: { inputTokens: 7777, outputTokens: 6666 } };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    activeDaemons.push(daemon);

    const proj = daemon.engine.upsertProject({ name: 'StaleProj', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Deleted Mid-Turn' });

    const orphanEvents: EventEnvelope[] = [];
    let recordingOrphans = false;
    const unsub = daemon.sink.subscribe((env) => {
      if (recordingOrphans && env.sessionId === sess.id) {
        orphanEvents.push(env);
      }
    });

    expect((await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'start' })).ok).toBe(true);
    await turn1StartedP;

    // Delete session while Turn 1 is still in flight
    expect((await rpc(daemon.url, daemon.token, 'session.delete', { sessionId: sess.id })).ok).toBe(true);
    recordingOrphans = true;

    // Now let stale turn 1 emit callbacks and return usage
    releaseTurn1();
    await turn1DoneP;
    unsub();

    expect(
      orphanEvents.filter(
        (e) =>
          e.event.type === 'turn.tool_call'
          || e.event.type === 'turn.tool_result'
          || e.event.type === 'turn.usage',
      ),
    ).toEqual([]);
  });

  test('fleet.steer awaits stopping a security-boundary-drifted driver session BEFORE launching the replacement turn', async () => {
    const dataDir = makeTempDir('gv-fleet-steer-stop-data-');
    const wsDir = makeTempDir('gv-fleet-steer-stop-ws-');

    const timeline: string[] = [];
    let stopEntered!: () => void;
    const stopEnteredP = new Promise<void>((r) => { stopEntered = r; });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((r) => { releaseStop = r; });
    let sessionCount = 0;

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Drift Steer Stub',
      capabilities: { streaming: true, tools: false, steer: true, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Drift Steer Stub', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        sessionCount += 1;
        const idx = sessionCount;
        timeline.push(`start:${idx}`);
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            timeline.push(`turn:${idx}:${prompt}`);
            return { content: `ok:${idx}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            timeline.push(`stop-enter:${idx}`);
            if (idx === 1) {
              stopEntered();
              await stopGate;
            }
            timeline.push(`stop-exit:${idx}`);
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    activeDaemons.push(daemon);

    const proj = daemon.engine.upsertProject({ name: 'DriftProj', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Drift Session' });

    const firstDone = new Promise<void>((resolve) => {
      const unsub = daemon.sink.subscribe((env) => {
        if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
          unsub();
          resolve();
        }
      });
    });
    expect((await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'initial' })).ok).toBe(true);
    await firstDone;

    // Register fleet node bound to session and introduce security-boundary drift (another permission mode)
    daemon.fleet.upsertNode({
      id: `sub_${sess.id}`,
      sessionId: sess.id,
      label: 'Drifted Worker',
      kind: 'subagent',
      driverId: 'native',
      status: 'running',
      isBackgroundService: false,
    });
    daemon.engine.setPermissionMode('plan');

    const secondDone = new Promise<void>((resolve) => {
      const unsub = daemon.sink.subscribe((env) => {
        if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
          unsub();
          resolve();
        }
      });
    });

    const steerP = rpc(daemon.url, daemon.token, 'fleet.steer', {
      nodeId: `sub_${sess.id}`,
      message: 'steered-after-drift',
    });
    await stopEnteredP;
    // While drifted session 1 is still stopping, replacement session 2 MUST NOT have started!
    expect(timeline).not.toContain('start:2');
    releaseStop();

    expect((await steerP).ok).toBe(true);
    await secondDone;

    expect(timeline.indexOf('stop-exit:1')).toBeGreaterThan(-1);
    expect(timeline.indexOf('start:2')).toBeGreaterThan(timeline.indexOf('stop-exit:1'));
  });

  test('a chat that GoodVibes itself ends stays ended, also when it leaves the list before its reply has stopped, and sends nothing that waits', async () => {
    const dataDir = makeTempDir('gv-kill-clean-data-');
    const wsDir = makeTempDir('gv-kill-clean-ws-');

    let turn1Started!: () => void;
    const turn1StartedP = new Promise<void>((r) => { turn1Started = r; });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });
    const prompts: string[] = [];

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Kill Clean Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Kill Clean Stub', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, _c, signal) {
            prompts.push(prompt);
            if (prompts.length === 1) {
              turn1Started();
              await turn1Gate;
              return { content: 'partial', cancelled: Boolean(signal?.aborted) };
            }
            return { content: 'should-not-run', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    activeDaemons.push(daemon);

    const proj = daemon.engine.upsertProject({ name: 'KillCleanProj', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Kill Clean Session' });

    expect((await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'turn-1' })).ok).toBe(true);
    await turn1StartedP;
    expect((await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'queued-must-not-drain' })).ok).toBe(true);

    // Kill the session node, run fleet.clean, and even force-remove the session node BEFORE Turn 1 unwinds!
    // Not over `fleet.kill`, which is a Stop of the user: after that, what waits is sent.
    expect(await daemon.fleet.killNodeAsync(`session:${sess.id}`)).toBeDefined();
    const cleanRes = await rpc<{ cleaned: number }>(daemon.url, daemon.token, 'fleet.clean', {});
    expect(cleanRes.ok).toBe(true);
    // Explicitly remove the session node to prove the daemon's `isSessionTerminated` predicate
    // holds via FleetCoordinator's termination tombstone even after node removal.
    daemon.fleet.removeNode(`session:${sess.id}`);
    expect(daemon.fleet.getProcessNode(`session:${sess.id}`)).toBeUndefined();
    expect(daemon.fleet.isSessionTerminated(sess.id)).toBe(true);

    const cancelledP = new Promise<void>((resolve) => {
      const unsub = daemon.sink.subscribe((env) => {
        if (env.sessionId === sess.id && env.event.type === 'turn.cancelled') {
          unsub();
          resolve();
        }
      });
    });
    releaseTurn1();
    await cancelledP;

    // Queued message MUST NOT have drained after kill + clean!
    expect(prompts).toEqual(['turn-1']);
    expect(daemon.sink.listQueued(sess.id).length).toBe(1);
  });

  test('invalid persisted permissions.neverRun does not abort daemon startup while valid persisted rules still load', async () => {
    const dataDir = makeTempDir('gv-neverrun-data-');
    const dbPath = join(dataDir, 'goodvibes.db');

    // Seed first daemon with one valid and one invalid/uncompilable persisted neverRun pattern
    const seed = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [],
    });
    seed.sink.setSetting('permissions.neverRun', [
      { id: 'nr_empty', pattern: '   ', label: 'Whitespace Pattern' },
      { id: 'nr_good', pattern: 'nuke-production-db', label: 'Valid Guard' },
    ]);
    await seed.stop();

    // Second startup MUST succeed cleanly despite invalid/corrupt persisted entries and retain the valid rule
    const restarted = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      dbPath,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [],
    });
    activeDaemons.push(restarted);

    const patterns = restarted.engine.policy.listNeverRunPatterns();
    expect(patterns.some((p) => p.id === 'nr_good' && p.pattern === 'nuke-production-db')).toBe(true);
    expect(patterns.some((p) => p.id === 'nr_empty')).toBe(false);
  });

  test('BootRollbackCoordinator removes dangling .previous.version sidecar when live binary was missing (hadLive === false)', () => {
    const dir = makeTempDir('gv-rollback-sidecar-');
    const binPath = join(dir, 'goodvibes');
    const prevPath = `${binPath}.previous`;
    const sidecarPath = `${binPath}.previous.version`;

    // Live binary is MISSING (`hadLive === false`), while `.previous` and `.previous.version` exist
    writeFileSync(prevPath, 'older-binary-bytes', 'utf8');
    writePreviousVersionSidecar(binPath, '1.0.0');
    expect(existsSync(binPath)).toBe(false);
    expect(existsSync(sidecarPath)).toBe(true);

    let nowMs = 1_700_000_000_000;
    const coord = new BootRollbackCoordinator({
      dataDir: dir,
      currentVersion: '1.1.0',
      targets: [{ label: 'goodvibes', path: binPath }],
      now: () => nowMs,
    });

    // Trigger 3 consecutive failed starts to arm rollback on the 4th attempt
    expect(coord.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
    nowMs += 1_000;
    expect(coord.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
    nowMs += 1_000;
    expect(coord.recordBootAttemptAndCheckRollback().rolledBack).toBe(false);
    nowMs += 1_000;
    const rolled = coord.recordBootAttemptAndCheckRollback();
    expect(rolled.rolledBack).toBe(true);

    // `.previous` was moved to live, so NO `.previous` file exists — `.previous.version` MUST be removed!
    expect(existsSync(binPath)).toBe(true);
    expect(existsSync(prevPath)).toBe(false);
    expect(existsSync(sidecarPath)).toBe(false);

    const marker = coord.readMarker();
    expect(marker?.previousVersion).toBeUndefined();
    expect(readFileSync(binPath, 'utf8')).toBe('older-binary-bytes');
  });

  test('stopDaemon stops accepting new HTTP connections promptly before slow async teardown completes', async () => {
    const dataDir = makeTempDir('gv-fast-stop-data-');
    const wsDir = makeTempDir('gv-fast-stop-ws-');

    let teardownEntered!: () => void;
    const teardownEnteredP = new Promise<void>((r) => { teardownEntered = r; });
    let releaseTeardown!: () => void;
    const teardownGate = new Promise<void>((r) => { releaseTeardown = r; });

    const slowDisposeMod = {
      manifest: {
        id: 'mod-slow-teardown-probe',
        name: 'Slow Teardown Probe',
        version: '1.0.0',
        kind: 'plugin' as const,
        description: 'Holds dispose open to verify listener stops promptly',
        capabilities: ['probe'],
      },
      create: () =>
        defineModule({
          manifest: {
            id: 'mod-slow-teardown-probe',
            name: 'Slow Teardown Probe',
            version: '1.0.0',
            kind: 'plugin' as const,
            description: 'Holds dispose open to verify listener stops promptly',
            capabilities: ['probe'],
          },
          setup() {},
          async dispose() {
            teardownEntered();
            await teardownGate;
          },
        }),
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [],
      optInCatalog: [slowDisposeMod],
    });
    expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-slow-teardown-probe', enabled: true })).ok).toBe(true);
    daemon.engine.upsertProject({ name: 'FastStopProj', path: wsDir });

    // Start stopDaemon() while module teardown is paused
    const stopP = daemon.stop();
    await teardownEnteredP;

    // Because server.stop(false) ran BEFORE async teardown, a fresh connection MUST fail (or reject) immediately
    let fetchError: unknown;
    let resStatus: number | undefined;
    try {
      const resp = await fetch(`${daemon.url}/api/health`);
      resStatus = resp.status;
    } catch (err) {
      fetchError = err;
    }
    expect(Boolean(fetchError) || resStatus === 503).toBe(true);

    releaseTeardown();
    await stopP;
  });

  test('cluster device revocation propagates beyond 200 historical devices and AntigravityAgentDriver registers with containment', async () => {
    const dataDir = makeTempDir('gv-cluster-rev-data-');
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    activeDaemons.push(daemon);

    // AntigravityAgentDriver is registered in default daemon driver registry with runtime enabled (never spawns agy during probe)
    const driversStatus = await rpc<{
      readonly drivers: ReadonlyArray<{
        readonly id: string;
        readonly capabilities?: { readonly steer?: boolean; readonly rollback?: boolean };
      }>;
    }>(
      daemon.url,
      daemon.token,
      'drivers.status',
      {},
    );
    expect(driversStatus.ok).toBe(true);
    const agyStatus = driversStatus.result!.drivers.find((d) => d.id === 'antigravity');
    expect(agyStatus).toBeDefined();
    expect(agyStatus?.capabilities?.steer).toBe(true);
    expect(agyStatus?.capabilities?.rollback).toBe(false);

    // acp.agents.list exposes built-in discovered ACP presets alongside registered agents
    const acpList = await rpc<{
      readonly agents: ReadonlyArray<{ readonly id: string }>;
      readonly presets: ReadonlyArray<{ readonly id: string; readonly displayName: string; readonly binary: string; readonly args: readonly string[]; readonly installed: boolean }>;
    }>(
      daemon.url,
      daemon.token,
      'acp.agents.list',
      {},
    );
    expect(acpList.ok).toBe(true);
    expect(acpList.result!.presets.map((p) => p.id)).toEqual([
      'claude-code-acp',
      'cursor-agent',
      'kiro-cli',
      'pi-acp',
    ]);

    // Enable mod-remote-access + mod-cluster, pair an early device, seed >205 newer rows, then revoke the early device
    expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
    expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-cluster', enabled: true })).ok).toBe(true);

    const clusterCreate = await rpc(daemon.url, daemon.token, 'cluster.group.create', {
      name: 'Revocation Test Group',
    });
    expect(clusterCreate.ok).toBe(true);

    // Pair the early active device
    const earlyOffer = await rpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
      scopes: ['session:read'],
    });
    expect(earlyOffer.ok).toBe(true);
    const earlyRedeem = await rpc<{ device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
      code: earlyOffer.result!.code,
      deviceName: 'Early Device',
      principalId: 'early-principal',
    });
    expect(earlyRedeem.ok).toBe(true);
    const earlyDeviceId = earlyRedeem.result!.device.id;

    // Seed 205 newer historical device rows directly in SQLite so earlyDeviceId falls outside LIMIT 200
    const db = new Database(join(dataDir, 'goodvibes.db'));
    try {
      const baseTs = Date.now() + 10_000;
      const insertStmt = db.query(
        'INSERT INTO mod_paired_devices (id, name, principal_id, scopes_json, token_hash, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (let i = 0; i < 205; i += 1) {
        insertStmt.run(
          `dev_hist_${i}`,
          `Hist ${i}`,
          `p_${i}`,
          '["session:read"]',
          `hash_${i}`,
          baseTs + i,
          baseTs + i,
        );
      }
    } finally {
      db.close();
    }

    // Revoke the early device (now ranked >200 by created_at DESC)
    const revRes = await rpc(daemon.url, daemon.token, 'remote.revokeDevice', { deviceId: earlyDeviceId });
    expect(revRes.ok).toBe(true);

    // Verify cluster authority document recorded the revocation
    const authDoc = await rpc<{
      readonly document?: {
        readonly entries?: Record<string, { readonly revoked?: { readonly reason?: string } }>;
      };
    }>(
      daemon.url,
      daemon.token,
      'cluster.authority.status',
      {},
    );
    expect(authDoc.ok).toBe(true);
    expect(authDoc.result?.document?.entries?.[`device-token:${earlyDeviceId}`]?.revoked?.reason).toBe('local-device-revoked');
  });

  test('CoreToolSessionState clears per-session on session.deleted and hook dispatch receives turn abort signal', async () => {
    const dataDir = makeTempDir('gv-phasea-wire-data-');
    const wsDir = makeTempDir('gv-phasea-wire-ws-');
    const hookSecret = 'gv_post_tool_hook_secret_77312';

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [],
    });
    activeDaemons.push(daemon);

    daemon.secrets.set('openai.apiKey', hookSecret, 'daemon-needed');
    const proj = daemon.engine.upsertProject({ name: 'CoreStateProj', path: wsDir });
    const sess = daemon.engine.createSession({ projectId: proj.id, title: 'CoreState Session' });

    // Exercise built-in `todo` tool backed by daemon CoreToolSessionState
    const todoTool = daemon.tools.get('todo')!;
    const ac = new AbortController();
    const toolCtx = {
      sessionId: sess.id,
      workspaceRoot: wsDir,
      signal: ac.signal,
      exposure: daemon.engine.policy.exposure,
      taintLedger: daemon.engine.policy.taintLedger,
    };

    const writeOut = await todoTool.execute(
      { action: 'set', items: [{ id: 't1', text: 'Verify cleanup on delete', status: 'in_progress' }] },
      toolCtx,
    );
    expect(writeOut.ok).toBe(true);
    const beforeDelete = await todoTool.execute({ action: 'list' }, toolCtx);
    expect(beforeDelete.ok).toBe(true);
    expect(beforeDelete.output).toContain('Verify cleanup on delete');

    // Deleting the session MUST clear CoreToolSessionState for that session
    expect((await rpc(daemon.url, daemon.token, 'session.delete', { sessionId: sess.id })).ok).toBe(true);
    const afterDelete = await todoTool.execute({ action: 'list' }, toolCtx);
    expect(afterDelete.ok).toBe(true);
    expect(afterDelete.output).not.toContain('Verify cleanup on delete');

    // The HTTP hook after a workflow's tool fires, gets what the tool was called with, and no vault secret in the summary
    expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-hooks', enabled: true })).ok).toBe(true);
    expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-workflows', enabled: true })).ok).toBe(true);

    const observedPostToolPayloads: string[] = [];
    const hookServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const body = await req.text();
        observedPostToolPayloads.push(body);
        return Response.json({ decision: 'allow' });
      },
    });
    try {
      const sess2 = daemon.engine.createSession({ projectId: proj.id, title: 'Workflow Hook Redact' });
      writeFileSync(join(wsDir, 'notes.txt'), `contains ${hookSecret}`, 'utf8');

      const hookAdd = await rpc(daemon.url, daemon.token, 'hooks.register', {
        name: 'post-tool-http-redact',
        stage: 'post-tool',
        toolPattern: 'grep',
        runner: 'http',
        url: `http://127.0.0.1:${hookServer.port}/hook`,
        allowInternal: true,
        action: 'warn',
        message: 'observe grep post-tool',
      });
      expect(hookAdd.ok).toBe(true);

      const wfDef = await rpc(daemon.url, daemon.token, 'workflows.define', {
        id: 'wf-post-tool-redact',
        name: 'WF Post Tool Redact',
        steps: [
          {
            id: 's1',
            name: 'Grep Secret',
            kind: 'tool',
            prompt: 'Search notes',
            toolName: 'grep',
            toolInput: { query: hookSecret },
          },
        ],
      });
      expect(wfDef.ok).toBe(true);

      const wfRun = await rpc<{ readonly status: string }>(daemon.url, daemon.token, 'workflows.run', {
        workflowId: 'wf-post-tool-redact',
        projectId: proj.id,
      });
      expect(wfRun.ok).toBe(true);
      expect(wfRun.result?.status).toBe('completed');

      expect(observedPostToolPayloads.length).toBeGreaterThanOrEqual(1);
      const told = JSON.parse(observedPostToolPayloads[0] ?? '{}') as { readonly summary?: string; readonly input?: unknown };
      expect(told.summary).not.toContain(hookSecret);
      expect(told.input).toEqual({ query: hookSecret });
      expect(daemon.sink.getSession(sess2.id)?.id).toBe(sess2.id);
    } finally {
      hookServer.stop(true);
    }

    // D2 H-1: Active turn abort signal is threaded into `pre-tool` hook dispatchAsync so turn.cancel aborts a slow hook immediately
    let hookRequestReceived!: () => void;
    const hookRequestReceivedP = new Promise<void>((r) => { hookRequestReceived = r; });
    let hookRequestAborted!: () => void;
    const hookRequestAbortedP = new Promise<void>((r) => { hookRequestAborted = r; });
    const slowPreToolServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        hookRequestReceived();
        return new Promise<Response>((resolve) => {
          req.signal.addEventListener('abort', () => {
            hookRequestAborted();
            resolve(new Response('aborted', { status: 499 }));
          }, { once: true });
        });
      },
    });
    let slowTurnDone!: () => void;
    const slowTurnDoneP = new Promise<void>((r) => { slowTurnDone = r; });
    const hookAbortDaemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: makeTempDir('gv-hook-abort-data-'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [
        {
          id: 'native',
          displayName: 'Hook Abort Stub',
          capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
          async probeStatus() {
            return { id: 'native', displayName: 'Hook Abort Stub', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
          },
          async startSession(opts) {
            return {
              driverId: 'native',
              sessionId: opts.sessionId,
              async sendTurn(_p, cbs, signal) {
                await cbs.onApproval(
                  {
                    callId: 'call_abort_hook',
                    toolName: 'read',
                    riskClass: 'read',
                    summary: 'Read file gated by slow pre-tool hook',
                    signal,
                  },
                  signal,
                );
                slowTurnDone();
                return { content: 'cancelled', cancelled: Boolean(signal?.aborted) };
              },
              async interrupt() {},
              async stop() {},
            };
          },
        },
      ],
    });
    activeDaemons.push(hookAbortDaemon);
    try {
      expect((await rpc(hookAbortDaemon.url, hookAbortDaemon.token, 'modules.setEnabled', { moduleId: 'mod-hooks', enabled: true })).ok).toBe(true);
      expect((await rpc(hookAbortDaemon.url, hookAbortDaemon.token, 'hooks.register', {
        name: 'slow-pre-tool-http',
        stage: 'pre-tool',
        toolPattern: 'read',
        runner: 'http',
        url: `http://127.0.0.1:${slowPreToolServer.port}/slow-pre-tool`,
        allowInternal: true,
        action: 'deny',
        message: 'slow pre-tool hook',
      })).ok).toBe(true);
      const pAbort = hookAbortDaemon.engine.upsertProject({ name: 'HookAbortProj', path: wsDir });
      const sAbort = hookAbortDaemon.engine.createSession({ projectId: pAbort.id, title: 'Hook Abort Session' });
      expect((await rpc(hookAbortDaemon.url, hookAbortDaemon.token, 'turn.send', { sessionId: sAbort.id, content: 'trigger slow hook' })).ok).toBe(true);
      await hookRequestReceivedP;
      expect((await rpc(hookAbortDaemon.url, hookAbortDaemon.token, 'turn.cancel', { sessionId: sAbort.id })).ok).toBe(true);
      await hookRequestAbortedP;
      await slowTurnDoneP;
    } finally {
      slowPreToolServer.stop(true);
    }
  });

  test('contract attempt launcher invokes onSessionCreated before sendMessage and Home Assistant sanitizes conversationId + UUID quarantine IDs', async () => {
    const dataDir = makeTempDir('gv-contract-ha-data-');
    const wsDir = makeTempDir('gv-contract-ha-ws-');

    // Initialize a minimal git repo so contracts.run can provision an isolated attempt worktree
    const runGit = (args: string[]): void => {
      const res = Bun.spawnSync(['git', ...args], { cwd: wsDir, stdout: 'pipe', stderr: 'pipe' });
      if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr.toString()}`);
      }
    };
    runGit(['init', '-q']);
    runGit(['config', 'user.email', 'test@example.test']);
    runGit(['config', 'user.name', 'Test User']);
    writeFileSync(join(wsDir, 'README.md'), '# Contract Repo\n', 'utf8');
    runGit(['add', 'README.md']);
    runGit(['commit', '-q', '-m', 'init']);

    let turnCounter = 0;
    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Contract HA Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Contract HA Stub', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
      },
      async startSession(opts: DriverSessionOptions): Promise<DriverSession> {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt: string, _cbs: DriverTurnCallbacks): Promise<DriverTurnResult> {
            turnCounter += 1;
            return { content: `completed-attempt-${turnCounter}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    activeDaemons.push(daemon);

    const proj = daemon.engine.upsertProject({ name: 'ContractHaProj', path: wsDir });
    expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-contracts', enabled: true })).ok).toBe(true);
    expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-channels', enabled: true })).ok).toBe(true);

    // D2 M-7: Running a fast contract attempt succeeds cleanly because onSessionCreated registers the expected session before sendMessage
    const createdContract = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'contracts.create', {
      projectId: proj.id,
      title: 'Fast Contract',
      goal: 'Echo completion quickly',
      criteria: ['Output contains completed-attempt'],
    });
    expect(createdContract.ok).toBe(true);

    const runRes = await rpc<{ readonly runId?: string; readonly id?: string; readonly launched?: ReadonlyArray<{ readonly sessionId: string }> }>(daemon.url, daemon.token, 'contracts.run', {
      contractId: createdContract.result!.id,
      projectPath: wsDir,
    });
    if (!runRes.ok) {
      throw new Error(`contracts.run failed: ${runRes.message ?? JSON.stringify(runRes)}`);
    }
    expect(runRes.ok).toBe(true);

    // Home Assistant turn with oversized control-char conversationId truncates & sanitizes title, and quarantined bursts get unique UUID IDs
    expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
    const haOffer = await rpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', { scopes: ['session:read', 'session:write'] });
    expect(haOffer.ok).toBe(true);
    const haDev = await rpc<{ device: { id: string } }>(daemon.url, daemon.token, 'remote.redeemPairingCode', {
      code: haOffer.result!.code,
      deviceName: 'HA Assist Device',
      principalId: 'ha-owner',
    });
    expect(haDev.ok).toBe(true);
    const haDeviceId = haDev.result!.device.id;

    const longConvId = `conv_${'x'.repeat(95)}`;
    const haText = 'Please check the living room lights';
    const [ha1, ha2] = await Promise.all([
      rpc<string>(daemon.url, daemon.token, 'channels.homeassistant.turn', {
        text: haText,
        conversationId: longConvId,
        deviceId: haDeviceId,
        inputMode: 'typed',
      }),
      rpc<string>(daemon.url, daemon.token, 'channels.homeassistant.turn', {
        text: haText,
        conversationId: longConvId,
        deviceId: haDeviceId,
        inputMode: 'typed',
      }),
    ]);
    expect(ha1.ok).toBe(true);
    expect(ha2.ok).toBe(true);
    const haSessions = daemon.sink.listSessions().filter((s) => s.title.startsWith('Home Assistant:'));
    // Both belong to one conversation, so they are in one chat, also when they come at the same time.
    expect(haSessions).toHaveLength(1);
    expect(haSessions[0]!.title.length).toBeLessThanOrEqual('Home Assistant: '.length + 64);
    expect(haSessions[0]!.title).not.toMatch(/[\r\n]/);

    // handleChannelInbound rejects a closed target session without mutating exposure/taint
    const chProf = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'channels.upsertProfile', {
      label: 'Ch Test',
      kind: 'telegram',
      target: '1001',
      enabled: true,
    });
    expect(chProf.ok).toBe(true);
    const chId = chProf.result!.id;

    const closedSess = daemon.engine.createSession({ projectId: proj.id, title: 'Closed Channel Target' });
    daemon.sink.commit([{ event: { type: 'session.updated', session: { ...closedSess, status: 'closed' } }, sessionId: closedSess.id }]);
    const closedInbound = await rpc(daemon.url, daemon.token, 'channels.receiveInbound', {
      channelId: chId,
      sender: 'guest',
      content: 'hello closed session',
      sessionId: closedSess.id,
    });
    expect(closedInbound.ok).toBe(false);
    expect(closedInbound.message).toMatch(/closed or no longer exists/);
    expect(daemon.sink.listMessages(closedSess.id).length).toBe(0);
    expect(daemon.sink.listExposures().filter((e) => e.sessionId === closedSess.id).length).toBe(0);

    // Same-millisecond burst of quarantined messages let through from the Telegram review produces distinct UUID quarantine IDs (never Date.now collisions)
    const chVaultSecret = ['ch', 'quarantine', 'secret', 'value', '88123'].join('_');
    // Register a decision key via `secrets.set` RPC so `onChange` populates `live.currentJudgmentPort`
    // deterministically even on clean CI hosts (outbound network is blocked -> fail-closed quarantine hold)
    expect((await rpc(daemon.url, daemon.token, 'secrets.set', {
      key: 'GOODVIBES_DECISION_API_KEY',
      value: chVaultSecret,
      scope: 'daemon-needed',
    })).ok).toBe(true);
    const openChSess = daemon.engine.createSession({ projectId: proj.id, title: 'Open Channel Quarantine' });
    await Promise.all(['q_1', 'q_2'].map((id) => {
      daemon.sink.db.query(
        "INSERT INTO mod_channel_delegated_reviews (id, channel_id, sender, content, state, created_at) VALUES (?, ?, 'tg:9999', ?, 'pending', ?)",
      ).run(id, chId, `exfil ${chVaultSecret}`, Date.now());
      return rpc(daemon.url, daemon.token, 'channels.delegated.resolve', { id, decision: 'approved', sessionId: openChSess.id });
    }));
    // Wait briefly via sink subscription until both quarantined system messages land (onChannelInbound is async)
    const waitQuarantineCount = (target: number): Promise<void> =>
      new Promise((resolve, reject) => {
        const check = (): boolean =>
          daemon.sink.listMessages(openChSess.id).filter((m) => m.id.startsWith('ch_hold_')).length >= target;
        if (check()) {
          resolve();
          return;
        }
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          unsub();
          reject(new Error(`Timed out waiting for ${target} quarantined channel messages`));
        }, 5_000);
        const unsub = daemon.sink.subscribe((env) => {
          if (!settled && env.sessionId === openChSess.id && check()) {
            settled = true;
            clearTimeout(timer);
            unsub();
            resolve();
          }
        });
      });
    await waitQuarantineCount(2);
    const chHoldMsgs = daemon.sink.listMessages(openChSess.id).filter((m) => m.id.startsWith('ch_hold_'));
    expect(chHoldMsgs.length).toBe(2);
    expect(new Set(chHoldMsgs.map((m) => m.id)).size).toBe(2);
    for (const hm of chHoldMsgs) {
      expect(hm.id).toMatch(/^ch_hold_[0-9a-f-]{36}$/i);
    }
  });
});
