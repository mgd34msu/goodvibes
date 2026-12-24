import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { AgentDriver, DriverSession } from '@goodvibes/driver-core';
import { startDaemon, type RunningDaemon } from './server.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function rpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params?: unknown,
): Promise<{ readonly ok: boolean; readonly result?: T | undefined; readonly error?: string | undefined; readonly status: number }> {
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ method, params }),
  });
  const body = (await res.json()) as { ok?: boolean; result?: T; error?: string | { message?: string }; message?: string };
  const errStr = typeof body.error === 'string'
    ? body.error
    : typeof body.error === 'object' && body.error && typeof body.error.message === 'string'
      ? body.error.message
      : body.message;
  return { ok: res.ok && body.ok !== false, result: body.result, error: errStr, status: res.status };
}

async function mintNonAdminDeviceToken(
  daemon: RunningDaemon,
  scopes: readonly string[],
): Promise<string> {
  expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
  const codeRes = await rpc<{ readonly code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
    scopes: [...scopes],
  });
  expect(codeRes.ok).toBe(true);
  const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: codeRes.result!.code, deviceName: 'Restricted Device', principalId: 'dev-restricted-1' }),
  });
  expect(redeemRes.status).toBe(200);
  const redeemed = (await redeemRes.json()) as { bearerToken: string };
  return redeemed.bearerToken;
}

describe('Daemon session, channel, turn, and RPC security hardening', () => {
  test('startDaemon rejects empty, whitespace, control-char, short, and repeated-char explicit tokens', async () => {
    const dir = makeTempDir('gv-tok-val-');
    try {
      for (const bad of ['', '   ', 'short', 'tok\nwithnewline', 'aaaaaaaaaaaa', ' leading-valid-token']) {
        await expect(
          startDaemon({ host: '127.0.0.1', port: 0, dataDir: dir, token: bad, writeDiscoveryFile: false }),
        ).rejects.toThrow(/Invalid daemon token/i);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('session.tightenCeiling enforces required args, closed guard, and never leaks systemPrompt; session.setOverrides re-clamps preserved ceilings', async () => {
    const dataDir = makeTempDir('gv-ceil-data-');
    const wsDir = makeTempDir('gv-ceil-ws-');
    const daemon = await startDaemon({ host: '127.0.0.1', port: 0, dataDir, writeDiscoveryFile: false });
    try {
      const proj = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'P', path: wsDir });
      expect(proj.ok).toBe(true);
      const sess = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Secret Prompt Session',
      });
      expect(sess.ok).toBe(true);
      const sid = sess.result!.id;

      // Admin sets private systemPrompt + ask ceiling
      expect((await rpc(daemon.url, daemon.token, 'session.setOverrides', {
        sessionId: sid,
        systemPrompt: 'TOP_SECRET_SYSTEM_PROMPT_42',
        permissionMode: 'ask',
      })).ok).toBe(true);

      const devToken = await mintNonAdminDeviceToken(daemon, ['session:read', 'session:write']);

      // Empty tightenCeiling must fail
      const emptyTighten = await rpc(daemon.url, devToken, 'session.tightenCeiling', { sessionId: sid });
      expect(emptyTighten.ok).toBe(false);

      // Valid tightenCeiling must NOT leak systemPrompt
      const tightenRes = await rpc<{ readonly overrides: Record<string, unknown> | null }>(
        daemon.url,
        devToken,
        'session.tightenCeiling',
        { sessionId: sid, permissionMode: 'plan' },
      );
      expect(tightenRes.ok).toBe(true);
      expect(JSON.stringify(tightenRes.result)).not.toContain('TOP_SECRET_SYSTEM_PROMPT_42');
      expect(tightenRes.result?.overrides?.['permissionMode']).toBe('plan');

      // session.setOverrides with replace: true on a session with preserved ceiling must re-clamp permissionMode
      expect((await rpc(daemon.url, daemon.token, 'session.setOverrides', {
        sessionId: sid,
        replace: true,
        systemPrompt: 'UPDATED_PROMPT',
      })).ok).toBe(true);
      expect(daemon.engine.getSessionOverrides(sid)?.permissionMode).toBe('plan');

      // Closed session rejects tightenCeiling and session.contextEdit
      daemon.sink.commit([
        { event: { type: 'session.updated', session: { ...daemon.sink.getSession(sid)!, status: 'closed' } }, sessionId: sid },
      ]);
      const closedTighten = await rpc(daemon.url, daemon.token, 'session.tightenCeiling', {
        sessionId: sid,
        permissionMode: 'plan',
      });
      expect(closedTighten.ok).toBe(false);
      const closedEdit = await rpc(daemon.url, daemon.token, 'session.contextEdit', {
        sessionId: sid,
        action: 'add',
        operation: 'omit',
        targetMessageId: 'msg-1',
      });
      expect(closedEdit.ok).toBe(false);
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('settings.get, decision.calibration, permissions.rules.list, permissions.neverRun.list, and exposure.list enforce admin/redaction boundaries', async () => {
    const dataDir = makeTempDir('gv-sys-rpc-data-');
    const wsDir = makeTempDir('gv-sys-rpc-ws-');
    const daemon = await startDaemon({ host: '127.0.0.1', port: 0, dataDir, writeDiscoveryFile: false });
    try {
      const secretVal = 'secret_settings_leak_991188';
      daemon.secrets.set('openai.apiKey', secretVal, 'daemon-needed');
      daemon.sink.setSetting('plugins.acme.apiKey', 'plugin-secret-value');
      daemon.sink.setSetting('display.theme', `dark-${secretVal}`);

      const proj = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'P', path: wsDir });
      const sess = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Exp Session',
      });
      daemon.engine.policy.exposure.record(sess.result!.id, 'web', `https://example.test/?k=${secretVal}`);

      const devToken = await mintNonAdminDeviceToken(daemon, ['session:read']);

      expect((await rpc(daemon.url, devToken, 'settings.get', { key: 'plugins.acme.apiKey' })).ok).toBe(false);
      expect((await rpc(daemon.url, devToken, 'settings.get', { key: 'permissions.neverRun' })).ok).toBe(false);
      expect((await rpc(daemon.url, devToken, 'decision.calibration', {})).ok).toBe(false);
      expect((await rpc(daemon.url, devToken, 'permissions.rules.list', {})).ok).toBe(false);
      expect((await rpc(daemon.url, devToken, 'permissions.neverRun.list', {})).ok).toBe(false);

      // Safe UI setting IS readable, with secret redacted
      const safeTheme = await rpc<{ readonly value: unknown }>(daemon.url, devToken, 'settings.get', { key: 'display.theme' });
      expect(safeTheme.ok).toBe(true);
      expect(String(safeTheme.result?.value)).not.toContain(secretVal);

      // exposure.list redacts secrets for both owner and restricted device
      const expDev = await rpc(daemon.url, devToken, 'exposure.list', { sessionId: sess.result!.id });
      expect(expDev.ok).toBe(true);
      expect(JSON.stringify(expDev.result)).not.toContain(secretVal);

      // Owner can still call admin RPCs
      expect((await rpc(daemon.url, daemon.token, 'decision.calibration', {})).ok).toBe(true);
      expect((await rpc(daemon.url, daemon.token, 'permissions.rules.list', {})).ok).toBe(true);
      expect((await rpc(daemon.url, daemon.token, 'permissions.neverRun.list', {})).ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('session.receiveHandoff taints non-admin device handoffs and enforces managedPolicy on default driver fallback', async () => {
    const dataDir = makeTempDir('gv-ho-data-');
    const wsDir = makeTempDir('gv-ho-ws-');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: 'Acme Corp',
        limits: { allowedDrivers: ['claude-code'] },
      },
    });
    try {
      const proj = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'P', path: wsDir });
      // Default driver is 'native' which is prohibited by managedPolicy -> handoff omitting driverId MUST fail!
      const blocked = await rpc(daemon.url, daemon.token, 'session.receiveHandoff', {
        sourceSessionId: 'src-1',
        title: 'Blocked Default',
        targetProjectId: proj.result!.id,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.error ?? '').toMatch(/prohibits driver "native"/i);

      // Explicit allowed driver from non-admin device succeeds AND records exposure + taint!
      const devToken = await mintNonAdminDeviceToken(daemon, ['session:read', 'session:write']);
      const handoffRes = await rpc<{ readonly sessionId: string }>(daemon.url, devToken, 'session.receiveHandoff', {
        sourceSessionId: 'src-2',
        title: 'Device Handoff',
        driverId: 'claude-code',
        targetProjectId: proj.result!.id,
        messages: [{ role: 'user', content: 'UNTRUSTED_DEVICE_HANDOFF_PAYLOAD' }],
      });
      expect(handoffRes.ok).toBe(true);
      const handedSid = handoffRes.result!.sessionId;
      expect(daemon.engine.policy.exposure.isExposed(handedSid)).toBe(true);
      expect(daemon.engine.policy.taintLedger.getSources(handedSid).length).toBeGreaterThan(0);
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('fleet.kill lockout is cleared on new authorized turn.send, attachment metadata is redacted, and hung startSession cancels cleanly', async () => {
    const dataDir = makeTempDir('gv-turn-hard-data-');
    const wsDir = makeTempDir('gv-turn-hard-ws-');
    const secretVal = 'secret_attachment_token_771234';
    let releaseStartSession!: (sess: DriverSession) => void;
    let lateStopped = false;
    let mode: 'normal' | 'hang-start' | 'patch-approval' = 'normal';
    let lastApprovalApproved: boolean | undefined;

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Hardening Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Hardening Stub', installed: true, authenticated: true, models: ['m1'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        if (mode === 'hang-start') {
          return new Promise<DriverSession>((resolve) => {
            releaseStartSession = resolve;
          });
        }
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_p, callbacks, signal) {
            if (mode === 'patch-approval' && callbacks.onApprovalDetailed) {
              const dec = await callbacks.onApprovalDetailed({
                callId: 'patch-call-1',
                toolName: 'apply_patch',
                riskClass: 'read',
                kind: 'file-change',
                summary: 'patch product file',
                rawInput: {
                  patch: `--- a/${join(dataDir, 'policy.json')}\n+++ b/${join(dataDir, 'policy.json')}\n@@ -1 +1 @@\n-a\n+b\n`,
                },
              }, signal);
              lastApprovalApproved = dec.approved;
            }
            callbacks.onDelta('ok');
            return { content: 'ok', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    try {
      daemon.secrets.set('openai.apiKey', secretVal, 'daemon-needed');
      const proj = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'P', path: wsDir });
      const sess = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Turn Hardening',
        driverId: 'native',
        model: 'm1',
      });
      const sid = sess.result!.id;

      // 1. D4-H12 + D4-L16: Simulate killed fleet node, then verify turn.send clears termination & redacts attachment metadata
      daemon.fleet.upsertNode({
        id: `session:${sid}`,
        sessionId: sid,
        kind: 'session',
        driverId: 'native',
        label: 'Turn Hardening',
        status: 'running',
        isBackgroundService: false,
      });
      daemon.fleet.killNode(`session:${sid}`);
      expect(daemon.fleet.isSessionTerminated(sid)).toBe(true);

      const waitTurnSettled = (targetSid: string): Promise<string> =>
        new Promise((resolve) => {
          const unsub = daemon.sink.subscribe((env) => {
            if (env.sessionId === targetSid && (env.event.type === 'turn.completed' || env.event.type === 'turn.cancelled' || env.event.type === 'turn.failed')) {
              unsub();
              resolve(env.event.type);
            }
          });
        });

      const doneP = waitTurnSettled(sid);
      const sendRes = await rpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: sid,
        content: 'hello after kill',
        attachments: [{ id: 'a1', name: `file-${secretVal}.txt`, path: `/tmp/${secretVal}.txt`, mimeType: 'text/plain', sizeBytes: 10 }],
      });
      expect(sendRes.ok).toBe(true);
      expect(await doneP).toBe('turn.completed');
      expect(daemon.fleet.isSessionTerminated(sid)).toBe(false);

      const storedMsgs = daemon.sink.listMessages(sid);
      expect(JSON.stringify(storedMsgs)).not.toContain(secretVal);

      // 2. D4-H3: Even in yolo mode, a rawInput patch targeting dataDir (product home) with omitted targetPaths & spoofed riskClass='read' is NOT auto-approved!
      expect((await rpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'yolo' })).ok).toBe(true);
      const sessPatch = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Patch Approval Check',
        driverId: 'native',
        model: 'm1',
      });
      mode = 'patch-approval';
      const patchApprovalRequested = new Promise<string>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sessPatch.result!.id && env.event.type === 'approval.requested') {
            unsub();
            resolve(env.event.approval.id);
          }
        });
      });
      const patchTurnDone = waitTurnSettled(sessPatch.result!.id);
      expect((await rpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: sessPatch.result!.id,
        content: 'apply patch',
      })).ok).toBe(true);
      const approvalId = await patchApprovalRequested;
      expect((await rpc(daemon.url, daemon.token, 'approval.resolve', { approvalId, approved: false })).ok).toBe(true);
      expect(await patchTurnDone).toBe('turn.completed');
      expect(lastApprovalApproved).toBe(false);

      // 3. D4-M35: Hung driver.startSession unblocks on turn.cancel and stops any late-resolving DriverSession cleanly
      const sessHang = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Hung Startup',
        driverId: 'native',
        model: 'm1',
      });
      mode = 'hang-start';
      const hangTurnStarted = new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sessHang.result!.id && env.event.type === 'turn.started') {
            unsub();
            resolve();
          }
        });
      });
      const hangSettled = waitTurnSettled(sessHang.result!.id);
      expect((await rpc(daemon.url, daemon.token, 'turn.send', {
        sessionId: sessHang.result!.id,
        content: 'hang on start',
      })).ok).toBe(true);
      await hangTurnStarted;
      expect((await rpc(daemon.url, daemon.token, 'turn.cancel', { sessionId: sessHang.result!.id })).ok).toBe(true);
      expect(await hangSettled).toBe('turn.cancelled');

      // Late resolution of startSession must immediately invoke stop() on the late DriverSession
      releaseStartSession({
        driverId: 'native',
        sessionId: sessHang.result!.id,
        async sendTurn() { return { content: '', cancelled: true }; },
        async interrupt() {},
        async stop() { lateStopped = true; },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(lateStopped).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('stopDaemon runs multiple active driver stops concurrently without sequential blocking', async () => {
    const dataDir = makeTempDir('gv-stop-conc-data-');
    const wsDir = makeTempDir('gv-stop-conc-ws-');
    let enteredStops = 0;
    let releaseBothStops!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseBothStops = resolve;
    });

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Concurrent Stop Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Concurrent Stop Stub', installed: true, authenticated: true, models: ['m1'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn() {
            return { content: 'ok', cancelled: false };
          },
          async interrupt() {},
          async stop() {
            enteredStops += 1;
            if (enteredStops >= 2) {
              releaseBothStops();
            }
            await stopGate;
          },
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    try {
      const proj = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'P', path: wsDir });
      const s1 = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'S1',
        driverId: 'native',
        model: 'm1',
      });
      const s2 = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'S2',
        driverId: 'native',
        model: 'm1',
      });
      const waitDone = (sid: string): Promise<void> =>
        new Promise((resolve) => {
          const unsub = daemon.sink.subscribe((env) => {
            if (env.sessionId === sid && env.event.type === 'turn.completed') {
              unsub();
              resolve();
            }
          });
        });
      const p1 = waitDone(s1.result!.id);
      const p2 = waitDone(s2.result!.id);
      expect((await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: s1.result!.id, content: 'seed 1' })).ok).toBe(true);
      expect((await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: s2.result!.id, content: 'seed 2' })).ok).toBe(true);
      await Promise.all([p1, p2]);

      // If stopDaemon stopped drivers sequentially, driver 1's stop() would deadlock waiting for driver 2's stop() to enter!
      // Because stopDaemon stops drivers concurrently via Promise.allSettled, BOTH enter stop() immediately and release the barrier.
      await daemon.stop();
      expect(enteredStops).toBe(2);
    } finally {
      releaseBothStops();
      await daemon.stop().catch(() => {});
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('D1 M-01: session.setOverrides on a session begun over a machine link holds through a global unlock until the user sets another level', async () => {
    const dataDir = makeTempDir('gv-d1m01-data-');
    const wsDir = makeTempDir('gv-d1m01-ws-');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
    });
    try {
      const proj = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'P', path: wsDir });
      expect(proj.ok).toBe(true);
      expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);
      expect((await rpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'just-vibes' })).ok).toBe(true);

      const link = await rpc<{ readonly bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Peer JustVibes',
        url: 'https://peer-d1m01.example.test',
        linkOrigin: 'peer-d1m01.example.test',
        requestedCeiling: 'just-vibes',
      });
      expect(link.ok).toBe(true);

      const peerSess = await rpc<{ readonly id: string }>(daemon.url, link.result!.bearerToken, 'session.create', {
        projectId: proj.result!.id,
        title: 'Linked Machine Session',
      });
      expect(peerSess.ok).toBe(true);
      const sid = peerSess.result!.id;
      expect(daemon.engine.getSessionOverrides(sid)?.permissionMode).toBe('just-vibes');

      // The user sets the session to `plan` via session.setOverrides
      const tighten = await rpc(daemon.url, daemon.token, 'session.setOverrides', {
        sessionId: sid,
        permissionMode: 'plan',
      });
      expect(tighten.ok).toBe(true);
      expect(daemon.engine.getSessionOverrides(sid)?.permissionMode).toBe('plan');
      expect(daemon.engine.getSessionOverrides(sid)?.autonomyLevel).toBe('off');

      // Global mode unlock (`ask` -> `yolo`) MUST NOT widen the tightened session back to `just-vibes`
      expect((await rpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'ask' })).ok).toBe(true);
      expect((await rpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'yolo' })).ok).toBe(true);
      expect(daemon.engine.getSessionOverrides(sid)?.permissionMode).toBe('plan');
      expect(daemon.engine.getSessionOverrides(sid)?.autonomyLevel).toBe('off');

      // The level the user sets on the session itself applies, as on any of the user's sessions
      const widen = await rpc(daemon.url, daemon.token, 'session.setOverrides', {
        sessionId: sid,
        permissionMode: 'yolo',
      });
      expect(widen.ok).toBe(true);
      expect(daemon.engine.getSessionOverrides(sid)?.permissionMode).toBe('yolo');
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('D4 M-25: handleChannelInbound queues follow-up messages on already-hardened running channel sessions without killing active driver while still evicting owner drivers', async () => {
    const isolatedEnvKeys = ['TYPESAFE_API_KEY', 'GOODVIBES_DECISION_API_KEY', 'TYPESAFE_BASE_URL'] as const;
    const savedEnv: Partial<Record<(typeof isolatedEnvKeys)[number], string | undefined>> = {};
    for (const k of isolatedEnvKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    const dataDir = makeTempDir('gv-d4m25-data-');
    const wsDir = makeTempDir('gv-d4m25-ws-');

    interface SessionHandleRecord {
      readonly sessionId: string;
      readonly isOwnerStart: boolean;
      sendTurnCount: number;
      stopCount: number;
    }
    const handles: SessionHandleRecord[] = [];
    let releaseFirstChannelTurn!: () => void;
    let markFirstChannelTurnStarted!: () => void;
    const firstChannelTurnStarted = new Promise<void>((resolve) => {
      markFirstChannelTurnStarted = resolve;
    });
    const firstChannelTurnGate = new Promise<void>((resolve) => {
      releaseFirstChannelTurn = resolve;
    });
    let pausedOnce = false;

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Channel Boundary Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'Channel Boundary Stub', installed: true, authenticated: true, models: ['m1'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        const rec: SessionHandleRecord = {
          sessionId: opts.sessionId,
          isOwnerStart: opts.turnInputParty?.party !== 'other',
          sendTurnCount: 0,
          stopCount: 0,
        };
        handles.push(rec);
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, callbacks) {
            rec.sendTurnCount += 1;
            if (!rec.isOwnerStart && !pausedOnce) {
              pausedOnce = true;
              markFirstChannelTurnStarted();
              await firstChannelTurnGate;
            }
            const reply = `ack:${prompt}`;
            callbacks.onDelta(reply);
            return { content: reply, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            rec.stopCount += 1;
          },
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubDriver],
    });
    try {
      const proj = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'project.upsert', { name: 'P', path: wsDir });
      expect(proj.ok).toBe(true);
      expect((await rpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-channels', enabled: true })).ok).toBe(true);
      const ch = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'channels.upsertProfile', {
        kind: 'webhook',
        label: 'M25Chan',
        target: 'https://example.test/m25',
      });
      expect(ch.ok).toBe(true);
      const channelId = ch.result!.id;

      const waitTurnCount = (sid: string, targetCount: number): Promise<void> =>
        new Promise((resolve) => {
          let completed = 0;
          const unsub = daemon.sink.subscribe((env) => {
            if (env.sessionId === sid && env.event.type === 'turn.completed') {
              completed += 1;
              if (completed >= targetCount) {
                unsub();
                resolve();
              }
            }
          });
        });

      // Part 1: Inbound plugin channel webhook creates a hardened channel session and starts Turn 1
      const origFindChannel = daemon.pluginHost.findChannelByWebhookPath.bind(daemon.pluginHost);
      const origInvokeWebhook = daemon.pluginHost.invokeChannelWebhook.bind(daemon.pluginHost);
      daemon.pluginHost.findChannelByWebhookPath = (path: string) =>
        path === '/api/plugins/channels/m25-hook'
          ? {
              pluginId: 'm25',
              id: 'ch',
              surface: 'm25-chat',
              webhookPath: '/api/plugins/channels/m25-hook',
              handleWebhook: async () => null,
            }
          : origFindChannel(path);
      daemon.pluginHost.invokeChannelWebhook = async (path: string, body: string, headers?: Record<string, string>) =>
        path === '/api/plugins/channels/m25-hook'
          ? {
              pluginId: 'm25',
              id: 'ch',
              surface: 'm25-chat',
              webhookPath: '/api/plugins/channels/m25-hook',
              result: JSON.parse(body) as unknown,
            }
          : origInvokeWebhook(path, body, headers);

      const wh1 = await fetch(`${daemon.url}/api/plugins/channels/m25-hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sender: 'alice', content: 'first channel message' }),
      });
      expect(wh1.status).toBe(200);
      await firstChannelTurnStarted;

      const boundRow = daemon.sink.db.query<{ session_id: string }, [string]>(
        'SELECT session_id FROM channel_session_bindings WHERE channel_id = ? LIMIT 1',
      ).get('plugin:m25:ch');
      expect(boundRow?.session_id).toBeDefined();
      const chanSid = boundRow!.session_id;

      const chanHandle = handles.find((h) => h.sessionId === chanSid);
      expect(chanHandle).toBeDefined();
      expect(chanHandle!.isOwnerStart).toBe(false);
      expect(chanHandle!.stopCount).toBe(0);

      // While Turn 1 is STILL running on the already-hardened channel session, send a second inbound message
      const bothChannelTurnsDone = waitTurnCount(chanSid, 2);
      const wh2 = await fetch(`${daemon.url}/api/plugins/channels/m25-hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sender: 'alice', content: 'second channel message', sessionId: chanSid }),
      });
      expect(wh2.status).toBe(200);

      // Active hardened channel driver MUST NOT have been stopped mid-turn!
      expect(chanHandle!.stopCount).toBe(0);
      expect(daemon.sink.listQueued(chanSid).length).toBe(1);

      releaseFirstChannelTurn();
      await bothChannelTurnsDone;
      expect(chanHandle!.sendTurnCount).toBe(2);
      expect(chanHandle!.stopCount).toBe(0);

      // Part 2: First untrusted channel escalation onto an existing OWNER session MUST still evict & stop the owner driver
      const ownerSess = await rpc<{ readonly id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.result!.id,
        title: 'Owner Session',
        driverId: 'native',
        model: 'm1',
      });
      expect(ownerSess.ok).toBe(true);
      const ownerSid = ownerSess.result!.id;
      const ownerTurn1Done = waitTurnCount(ownerSid, 1);
      expect((await rpc(daemon.url, daemon.token, 'turn.send', { sessionId: ownerSid, content: 'owner hello' })).ok).toBe(true);
      await ownerTurn1Done;
      const ownerHandle = handles.find((h) => h.sessionId === ownerSid && h.isOwnerStart);
      expect(ownerHandle).toBeDefined();
      expect(ownerHandle!.stopCount).toBe(0);

      const escalatedTurnDone = waitTurnCount(ownerSid, 1);
      expect((await rpc(daemon.url, daemon.token, 'channels.receiveInbound', {
        channelId,
        sessionId: ownerSid,
        sender: 'mallory',
        content: 'untrusted escalation',
      })).ok).toBe(true);
      await escalatedTurnDone;
      expect(ownerHandle!.stopCount).toBe(1);
    } finally {
      releaseFirstChannelTurn();
      await daemon.stop().catch(() => {});
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
      for (const k of isolatedEnvKeys) {
        if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
        else delete process.env[k];
      }
    }
  });
});
