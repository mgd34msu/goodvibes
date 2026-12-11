import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineModule, type SessionRecord } from '@goodvibes/contracts';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import type { AgentDriver } from '@goodvibes/driver-core';
import { startDaemon } from './server.ts';

describe('daemon + client-runtime end-to-end WebSocket sync', () => {
  test('streams deltas, shows queued follow-ups live, enforces bearer auth, and toggles opt-in modules', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-daemon-'));
    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((r) => { releaseFirstTurn = r; });
    let turnNum = 0;

    const fakeNative: AgentDriver = {
      id: 'native',
      displayName: 'GoodVibes Native',
      capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'GoodVibes Native', installed: true, authenticated: true, models: ['openai/gpt-4.1'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, cb) {
            turnNum += 1;
            cb.onToolCall({ callId: `c${turnNum}`, toolName: 'read', status: 'running', label: 'Reading README.md', startedAt: Date.now() });
            cb.onDelta(`Echo(${turnNum}): `);
            if (turnNum === 1) await firstTurnGate;
            cb.onDelta(prompt);
            cb.onToolResult(`c${turnNum}`, 'done', 'README.md');
            return { content: `Echo(${turnNum}): ${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const optInDemo = {
      manifest: {
        id: 'mod-demo',
        name: 'Demo Opt-In',
        version: '4.0.0-alpha.1',
        kind: 'tool-pack' as const,
        description: 'Demo module for live enable/disable',
        capabilities: ['demo.ping'],
      },
      create: () => defineModule({
        manifest: optInDemo.manifest,
        setup(ctx) {
          ctx.registerRpc({
            method: 'demo.ping',
            riskClass: 'read',
            description: 'Ping',
            inputSchema: z.object({}).optional(),
            handler: async () => ({ pong: true }),
          });
        },
      }),
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir,
      customDrivers: [fakeNative],
      optInCatalog: [optInDemo],
    });

    try {
      // Unauthenticated WS upgrade is refused
      const unauth = await fetch(`${daemon.url}/api/rpc`, { method: 'POST', body: '{}' });
      expect(unauth.status).toBe(401);

      const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
      await client.connect();

      const proj = await client.call<{ id: string }>('project.upsert', { name: 'demo', path: dataDir });
      const sess = await client.call<SessionRecord>('session.create', { projectId: proj.id, title: 'Live Test' });

      // Wait for turn 1 delta, then enqueue turn 2 while turn 1 is still running
      let resolveTurn2Done!: () => void;
      const turn2Done = new Promise<void>((r) => { resolveTurn2Done = r; });
      let resolveQueuedVisible!: () => void;
      const queuedVisible = new Promise<void>((r) => { resolveQueuedVisible = r; });
      let completedTurns = 0;

      client.subscribeEvents((env) => {
        if (env.event.type === 'queue.enqueued') resolveQueuedVisible();
        if (env.event.type === 'turn.completed') {
          completedTurns += 1;
          if (completedTurns === 2) resolveTurn2Done();
        }
      });

      await client.call('turn.send', { sessionId: sess.id, content: 'first prompt' });
      await client.call('turn.send', { sessionId: sess.id, content: 'queued follow-up' });
      await queuedVisible;

      // Queued follow-up MUST be immediately visible in client state before turn 1 finishes!
      expect(client.getState().queuedBySession[sess.id]?.[0]?.content).toBe('queued follow-up');

      // Release turn 1 -> turn 2 drains automatically
      releaseFirstTurn();
      await turn2Done;

      const msgs = client.getState().messagesBySession[sess.id] ?? [];
      expect(msgs.some((m) => m.content === 'Echo(1): first prompt')).toBe(true);
      expect(msgs.some((m) => m.content === 'Echo(2): queued follow-up')).toBe(true);
      expect(msgs.some((m) => m.tools?.[0]?.label === 'Reading README.md')).toBe(true);

      // Background services (like daemon heartbeat) are hidden by default in fleet.list
      const fleetRes = await client.call<{ nodes: Array<{ id: string; isBackgroundService: boolean }> }>('fleet.list', {});
      expect(fleetRes.nodes.some((n) => n.isBackgroundService)).toBe(false);
      const fleetAll = await client.call<{ nodes: Array<{ id: string; isBackgroundService: boolean }> }>('fleet.list', { includeBackground: true });
      expect(fleetAll.nodes.some((n) => n.id === 'svc_daemon_heartbeat')).toBe(true);

      // Opt-in module live toggle
      await client.call('modules.setEnabled', { moduleId: 'mod-demo', enabled: true });
      const pong = await client.call<{ pong: boolean }>('demo.ping', {});
      expect(pong.pong).toBe(true);
      await client.call('modules.setEnabled', { moduleId: 'mod-demo', enabled: false });
      await expect(client.call('demo.ping', {})).rejects.toThrow(/Unknown RPC method/);

      // Remote-access pairing HTTP redeem + paired device token auth
      await client.call('modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true });
      const offer = await client.call<{ code: string }>('remote.createPairingCode', {});
      const redeemResp = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: offer.code, deviceName: 'Phone', principalId: 'owner' }),
      });
      expect(redeemResp.status).toBe(200);
      const redeemed = (await redeemResp.json()) as { ok: boolean; bearerToken: string; device: { id: string } };
      expect(redeemed.ok).toBe(true);
      expect(redeemed.bearerToken.startsWith('gvdev_')).toBe(true);
      const authedRpc = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${redeemed.bearerToken}` },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(authedRpc.status).toBe(200);
      // Paired device without `admin` scope MUST be rejected with 403 on admin RPCs
      const blockedAdmin = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${redeemed.bearerToken}` },
        body: JSON.stringify({ method: 'permissions.setMode', params: { mode: 'yolo' } }),
      });
      expect(blockedAdmin.status).toBe(403);
      // Paired device with default ['session:read', 'session:write'] MUST be rejected with 403 on exec and network RPCs
      const blockedExec = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${redeemed.bearerToken}` },
        body: JSON.stringify({ method: 'pty.create', params: { cwd: dataDir } }),
      });
      expect(blockedExec.status).toBe(403);
      const blockedNet = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${redeemed.bearerToken}` },
        body: JSON.stringify({ method: 'remote.dispatchPush', params: { deviceId: redeemed.device.id, title: 'hi', body: 'test' } }),
      });
      expect(blockedNet.status).toBe(403);

      // Write-only paired device cannot read shell.snapshot via HTTP or WS subscribe
      const writeOnlyOffer = await client.call<{ code: string }>('remote.createPairingCode', { scopes: ['session:write'] });
      const writeOnlyRedeem = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: writeOnlyOffer.code, deviceName: 'WriteOnly', principalId: 'owner' }),
      });
      const writeOnly = (await writeOnlyRedeem.json()) as { bearerToken: string; device: { id: string } };
      const blockedRead = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${writeOnly.bearerToken}` },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(blockedRead.status).toBe(403);

      // Revoking device immediately invalidates bearer token
      await client.call('remote.revokeDevice', { deviceId: redeemed.device.id });
      const afterRevoke = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${redeemed.bearerToken}` },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(afterRevoke.status).toBe(401);

      client.disconnect();
    } finally {
      await daemon.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
