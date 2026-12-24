import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import { ChannelManager } from '@goodvibes/mod-channels';
import { RemoteAccessService } from '@goodvibes/mod-remote-access';
import { startDaemon } from './server.ts';

function createEchoDriver(replyPrefix: string, startedModes: Array<string | undefined> = []): AgentDriver {
  const capabilities = {
    streaming: true,
    tools: false,
    steer: false,
    rollback: false,
    usageProbe: false,
  };
  return {
    id: 'native',
    displayName: 'Test Echo Native',
    capabilities,
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'Test Echo Native',
        installed: true,
        authenticated: true,
        models: ['stub'],
        capabilities,
      };
    },
    async startSession(opts) {
      startedModes.push(opts.permissionMode);
      return {
        driverId: 'native',
        sessionId: opts.sessionId,
        async sendTurn(prompt, callbacks) {
          const text = `${replyPrefix}: ${prompt.slice(-40)}`;
          callbacks.onDelta(text);
          return {
            content: text,
            cancelled: false,
          };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

describe('daemon-channel-bridge workstream 3: project targeting, session reuse, and reply-back', () => {
  test('routes inbound messages to configured channel projectId, reuses bound session per sender, and sends redacted reply back on turn completion', async () => {
    const isolatedEnvKeys = ['TYPESAFE_API_KEY', 'GOODVIBES_DECISION_API_KEY', 'TYPESAFE_BASE_URL'] as const;
    const savedEnv: Partial<Record<(typeof isolatedEnvKeys)[number], string | undefined>> = {};
    for (const k of isolatedEnvKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }

    const dir = mkdtempSync(join(tmpdir(), 'gv-ch-bridge-w3-'));
    const projADir = join(dir, 'proj-a');
    const projBDir = join(dir, 'proj-b');
    mkdirSync(projADir, { recursive: true });
    mkdirSync(projBDir, { recursive: true });

    const secretReplyValue = 'gv_channel_reply_secret_123456';
    const startedModes: Array<string | undefined> = [];
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [createEchoDriver(`Assistant answer (${secretReplyValue})`, startedModes)],
      managedPolicy: null,
    });

    const sentReplies: Array<{ channelId: string; text: string }> = [];
    const replyWaiters: Array<() => void> = [];
    const waitForReplies = (channelId: string, targetCount: number): Promise<void> => {
      const current = (): number => sentReplies.filter((r) => r.channelId === channelId).length;
      if (current() >= targetCount) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const check = (): void => {
          if (current() >= targetCount) {
            resolve();
          } else {
            replyWaiters.push(check);
          }
        };
        replyWaiters.push(check);
      });
    };

    const origSend = ChannelManager.prototype.send;
    ChannelManager.prototype.send = async function (channelId: string, text: string) {
      sentReplies.push({ channelId, text });
      while (replyWaiters.length > 0) {
        replyWaiters.shift()?.();
      }
      return { delivered: true };
    } as ChannelManager['send'];

    try {
      const projA = daemon.engine.upsertProject({ name: 'Project A', path: projADir });
      const projB = daemon.engine.upsertProject({ name: 'Project B', path: projBDir });
      daemon.secrets.set('TEST_BRIDGE_SECRET', secretReplyValue);
      daemon.secrets.set('SLACK_SIGNING_SECRET', 'slack-test-signing-key', 'daemon-needed');

      // Make Project B the most recently active session so we prove channel projectId overrides fallback!
      daemon.engine.createSession({ projectId: projB.id, title: 'Recent Project B Session' });

      const enableRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method: 'modules.setEnabled', params: { moduleId: 'mod-channels', enabled: true } }),
      });
      expect(enableRes.ok).toBe(true);

      const upsertRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({
          method: 'channels.upsertProfile',
          params: {
            kind: 'slack',
            label: 'Project A Thread',
            target: 'C_PROJA_THREAD',
            enabled: true,
            projectId: projA.id,
          },
        }),
      });
      const upsertJson = (await upsertRes.json()) as { ok: boolean; result?: { id: string; projectId?: string; accountCode?: string } };
      expect(upsertJson.ok).toBe(true);
      const slackChId = upsertJson.result!.id;
      expect(upsertJson.result?.projectId).toBe(projA.id);

      const sessBefore = new Set(daemon.sink.listSessions().map((s) => s.id));

      const sendSlackWebhook = async (ts: string, text: string, user = 'U_BOB'): Promise<number | undefined> => {
        const rawBody = JSON.stringify({
          type: 'event_callback',
          event_id: `ev_${ts}`,
          event: { type: 'message', channel: 'C_PROJA_THREAD', user, text, ts },
        });
        const reqTs = String(Math.floor(Date.now() / 1000));
        const sig = `v0=${createHmac('sha256', 'slack-test-signing-key').update(`v0:${reqTs}:${rawBody}`).digest('hex')}`;
        const r = await fetch(`${daemon.url}/api/webhooks/slack`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-slack-request-timestamp': reqTs,
            'x-slack-signature': sig,
          },
          body: rawBody,
        });
        expect(r.status).toBe(200);
        return ((await r.json()) as { ok?: boolean; accepted?: number }).accepted;
      };

      // 0. The webhook passes nothing on until an account is added; the code adds it and is not passed on either
      expect(await sendSlackWebhook('1700000000.0001', 'Before my account is added')).toBe(0);
      expect(await sendSlackWebhook('1700000000.0002', upsertJson.result!.accountCode!)).toBe(0);
      expect(await sendSlackWebhook('1700000000.0003', 'From an account that is not added', 'U_ALICE')).toBe(0);
      expect(daemon.sink.listSessions().filter((s) => !sessBefore.has(s.id))).toEqual([]);

      // 1. First Slack webhook message (no sessionId) -> creates session in Project A and replies back redacted!
      const reply1Done = waitForReplies(slackChId, 1);
      expect(await sendSlackWebhook('1700000001.0001', 'First message for Project A')).toBe(1);
      await reply1Done;

      const newSessionsAfter1 = daemon.sink.listSessions().filter((s) => !sessBefore.has(s.id));
      expect(newSessionsAfter1.length).toBe(1);
      const boundSession = newSessionsAfter1[0]!;
      expect(boundSession.projectId).toBe(projA.id);

      const firstReply = sentReplies.find((r) => r.channelId === slackChId)!;
      expect(firstReply.text).toContain('Assistant answer');
      expect(firstReply.text).not.toContain(secretReplyValue);

      // 2. Follow-up Slack message from same channel & sender MUST reuse the exact same bound session and reply back!
      const reply2Done = waitForReplies(slackChId, 2);
      expect(await sendSlackWebhook('1700000002.0002', 'Follow-up question in same chat')).toBe(1);
      await reply2Done;

      const newSessionsAfter2 = daemon.sink.listSessions().filter((s) => !sessBefore.has(s.id));
      expect(newSessionsAfter2.length).toBe(1);
      expect(newSessionsAfter2[0]!.id).toBe(boundSession.id);

      // Both ran at the user's level (High here) in one program, and marked nothing as read from outside
      expect(startedModes).toEqual(['jev-decides']);
      expect(daemon.sink.listExposures()).toEqual([]);
    } finally {
      ChannelManager.prototype.send = origSend;
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
      for (const k of isolatedEnvKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  });

  test('matches chat replies by exact turn/message ID (owner turn never steals reply), routes plugin channel replies, and notifies chat on failure/cancellation', async () => {
    const isolatedEnvKeys = ['TYPESAFE_API_KEY', 'GOODVIBES_DECISION_API_KEY', 'TYPESAFE_BASE_URL'] as const;
    const savedEnv: Partial<Record<(typeof isolatedEnvKeys)[number], string | undefined>> = {};
    for (const k of isolatedEnvKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }

    const dir = mkdtempSync(join(tmpdir(), 'gv-ch-bridge-r423-'));
    const projDir = join(dir, 'repo');
    mkdirSync(projDir, { recursive: true });

    const ownerGate: { release: (() => void) | null } = { release: null };
    let notifyOwnerTurnStarted: (() => void) | null = null;
    const ownerTurnStarted = new Promise<void>((resolve) => {
      notifyOwnerTurnStarted = resolve;
    });

    const cancelGate: { release: (() => void) | null } = { release: null };
    let notifyCancelTurnStarted: (() => void) | null = null;
    const cancelTurnStarted = new Promise<void>((resolve) => {
      notifyCancelTurnStarted = resolve;
    });

    const failureSecret = 'gv_fail_notice_secret_987654';
    const capabilities = {
      streaming: true,
      tools: false,
      steer: false,
      rollback: false,
      usageProbe: false,
    };
    const controlledDriver: AgentDriver = {
      id: 'native',
      displayName: 'Controlled Bridge Driver',
      capabilities,
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'Controlled Bridge Driver',
          installed: true,
          authenticated: true,
          models: ['stub'],
          capabilities,
        };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, callbacks, signal) {
            if (prompt.includes('OWNER_BLOCKED_TURN')) {
              notifyOwnerTurnStarted?.();
              await new Promise<void>((resolve) => {
                ownerGate.release = resolve;
                signal?.addEventListener('abort', () => { resolve(); }, { once: true });
              });
              const out = 'PRIVATE_OWNER_ANSWER';
              callbacks.onDelta(out);
              return { content: out, cancelled: false };
            }
            if (prompt.includes('FAIL_THIS_TURN')) {
              throw new Error(`Provider outage with secret ${failureSecret}`);
            }
            if (prompt.includes('CANCEL_THIS_TURN')) {
              notifyCancelTurnStarted?.();
              await new Promise<void>((resolve) => {
                cancelGate.release = resolve;
                if (signal?.aborted) {
                  resolve();
                  return;
                }
                signal?.addEventListener('abort', () => { resolve(); }, { once: true });
              });
              return { content: '', cancelled: true };
            }
            const out = `REPLY_FOR:${prompt}`;
            callbacks.onDelta(out);
            return { content: out, cancelled: false };
          },
          async interrupt() {
            cancelGate.release?.();
          },
          async stop() {
            ownerGate.release?.();
            cancelGate.release?.();
          },
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [controlledDriver],
      managedPolicy: null,
    });

    const sentChannelReplies: Array<{ channelId: string; text: string }> = [];
    const sentPluginReplies: Array<{ channelId: string; payload: Readonly<Record<string, unknown>> }> = [];
    const waiters: Array<() => void> = [];
    const wakeWaiters = (): void => {
      while (waiters.length > 0) waiters.shift()?.();
    };
    const waitUntil = (pred: () => boolean): Promise<void> => {
      if (pred()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const check = (): void => {
          if (pred()) resolve();
          else waiters.push(check);
        };
        waiters.push(check);
      });
    };

    const origSend = ChannelManager.prototype.send;
    ChannelManager.prototype.send = async function (channelId: string, text: string) {
      sentChannelReplies.push({ channelId, text });
      wakeWaiters();
      return { delivered: true };
    } as ChannelManager['send'];

    const origPluginSend = daemon.pluginHost.sendChannelMessage.bind(daemon.pluginHost);
    const origFindWebhook = daemon.pluginHost.findChannelByWebhookPath.bind(daemon.pluginHost);
    const origInvokeWebhook = daemon.pluginHost.invokeChannelWebhook.bind(daemon.pluginHost);
    daemon.pluginHost.sendChannelMessage = async (
      channelId: string,
      payload: Readonly<Record<string, unknown>>,
    ) => {
      sentPluginReplies.push({ channelId, payload });
      wakeWaiters();
      return { pluginId: 'acme', id: 'room-1', surface: 'acme', result: { delivered: true } };
    };
    daemon.pluginHost.findChannelByWebhookPath = (pathname: string) => {
      if (pathname === '/api/plugins/channels/acme-chat') {
        return {
          pluginId: 'acme',
          id: 'room-1',
          surface: 'acme',
          webhookPath: '/api/plugins/channels/acme-chat',
          handleWebhook: async () => ({}),
        };
      }
      return origFindWebhook(pathname);
    };
    daemon.pluginHost.invokeChannelWebhook = async (webhookPath: string, rawBody: string, headers: Readonly<Record<string, string>>) => {
      if (webhookPath === '/api/plugins/channels/acme-chat') {
        const parsed = JSON.parse(rawBody) as { sender?: string; content?: string };
        return {
          pluginId: 'acme',
          id: 'room-1',
          surface: 'acme',
          webhookPath,
          result: {
            inbound: [{ sender: parsed.sender ?? 'plugin-user', content: parsed.content ?? '' }],
          },
        };
      }
      return origInvokeWebhook(webhookPath, rawBody, headers);
    };

    try {
      daemon.engine.configureOutboxWorker({ retryBaseMs: 0, retryMaxMs: 0 });
      const proj = daemon.engine.upsertProject({ name: 'Bridge Repo', path: projDir });
      daemon.secrets.set('FAIL_NOTICE_TEST_SECRET', failureSecret);
      daemon.secrets.set('SLACK_SIGNING_SECRET', 'slack-r423-signing-key', 'daemon-needed');

      const enableRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method: 'modules.setEnabled', params: { moduleId: 'mod-channels', enabled: true } }),
      });
      expect(enableRes.ok).toBe(true);

      const upsertRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({
          method: 'channels.upsertProfile',
          params: {
            kind: 'slack',
            label: 'Slack Ops',
            target: 'C_SLACK_OPS',
            allowedSenderIds: ['U_ALICE'],
            enabled: true,
            projectId: proj.id,
          },
        }),
      });
      const upsertJson = (await upsertRes.json()) as { ok: boolean; result?: { id: string } };
      expect(upsertJson.ok).toBe(true);
      const slackChId = upsertJson.result!.id;

      const sendSlackWebhook = async (ts: string, text: string): Promise<void> => {
        const rawBody = JSON.stringify({
          type: 'event_callback',
          event_id: `ev_r423_${ts}`,
          event: { type: 'message', channel: 'C_SLACK_OPS', user: 'U_ALICE', text, ts },
        });
        const reqTs = String(Math.floor(Date.now() / 1000));
        const sig = `v0=${createHmac('sha256', 'slack-r423-signing-key').update(`v0:${reqTs}:${rawBody}`).digest('hex')}`;
        const r = await fetch(`${daemon.url}/api/webhooks/slack`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-slack-request-timestamp': reqTs,
            'x-slack-signature': sig,
          },
          body: rawBody,
        });
        expect(r.status).toBe(200);
      };

      // 1. Seed a bound session via initial Slack message so U_ALICE has an existing channel-bound session
      const initDone = waitUntil(() => sentChannelReplies.some((r) => r.channelId === slackChId && r.text.includes('INIT_HELLO')));
      await sendSlackWebhook('1700001000.0001', 'INIT_HELLO');
      await initDone;
      const boundSession = daemon.sink.listSessions().find((s) => s.title.includes('U_ALICE'))!;
      expect(boundSession).toBeDefined();

      // 2. Owner starts a turn directly on that same bound session (blocks until released)
      daemon.engine.sendMessage(boundSession.id, 'OWNER_BLOCKED_TURN', { explicitOwnerTurn: true });
      await ownerTurnStarted;

      // 3. While owner turn is running, Slack message arrives and gets queued
      await sendSlackWebhook('1700001001.0002', 'QUEUED_CHAT_QUESTION');
      expect(daemon.sink.listQueued(boundSession.id).length).toBe(1);

      // 4. Owner turn finishes first — its PRIVATE_OWNER_ANSWER MUST NOT be sent to Slack!
      const queuedReplyDone = waitUntil(() =>
        sentChannelReplies.some((r) => r.channelId === slackChId && r.text.includes('QUEUED_CHAT_QUESTION')),
      );
      ownerGate.release?.();
      await queuedReplyDone;

      expect(sentChannelReplies.some((r) => r.text.includes('PRIVATE_OWNER_ANSWER'))).toBe(false);
      expect(sentChannelReplies.some((r) => r.channelId === slackChId && r.text.includes('QUEUED_CHAT_QUESTION'))).toBe(true);

      // 5. Failed channel turn sends sanitized failure notice (with vault secret redacted) back to chat
      const failReplyDone = waitUntil(() =>
        sentChannelReplies.some((r) => r.channelId === slackChId && r.text.includes('Turn failed')),
      );
      await sendSlackWebhook('1700001002.0003', 'FAIL_THIS_TURN');
      await failReplyDone;
      const failReply = sentChannelReplies.find((r) => r.channelId === slackChId && r.text.includes('Turn failed'))!;
      expect(failReply.text).not.toContain(failureSecret);

      // 6. Cancelled channel turn sends cancellation notice back to chat
      const cancelReplyDone = waitUntil(() =>
        sentChannelReplies.some((r) => r.channelId === slackChId && r.text.includes('cancelled')),
      );
      await sendSlackWebhook('1700001003.0004', 'CANCEL_THIS_TURN');
      await cancelTurnStarted;
      expect(daemon.engine.cancelTurn(boundSession.id)).toBe(true);
      await cancelReplyDone;

      // 7. Plugin channel inbound via /api/webhooks/plugin/... (`plugin:<pluginId>:<registeredChannelId>`) routes reply via pluginHost.sendChannelMessage
      const pluginReplyDone = waitUntil(() => sentPluginReplies.some((r) => r.channelId === 'acme:room-1'));
      const pluginWhRes = await fetch(`${daemon.url}/api/plugins/channels/acme-chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sender: 'plugin-user', content: 'HELLO_PLUGIN_CHANNEL' }),
      });
      expect(pluginWhRes.status).toBe(200);
      await pluginReplyDone;
      const pluginReply = sentPluginReplies.find((r) => r.channelId === 'acme:room-1')!;
      expect(String(pluginReply.payload['text'])).toContain('HELLO_PLUGIN_CHANNEL');
      expect(String(pluginReply.payload['content'])).toContain('HELLO_PLUGIN_CHANNEL');
      expect(typeof pluginReply.payload['sessionId']).toBe('string');
      expect(typeof pluginReply.payload['turnId']).toBe('string');
    } finally {
      ChannelManager.prototype.send = origSend;
      daemon.pluginHost.sendChannelMessage = origPluginSend;
      daemon.pluginHost.findChannelByWebhookPath = origFindWebhook;
      daemon.pluginHost.invokeChannelWebhook = origInvokeWebhook;
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
      for (const k of isolatedEnvKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  });

  test('dispatches redacted scoped push notifications on turn.failed to admin and session:read devices only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ch-bridge-fail-push-'));
    const projDir = join(dir, 'repo');
    mkdirSync(projDir, { recursive: true });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [createEchoDriver('ok')],
      managedPolicy: null,
    });

    const callRpc = async <T = unknown>(method: string, params: Record<string, unknown>): Promise<{ ok: boolean; result?: T }> => {
      const res = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method, params }),
      });
      return (await res.json()) as { ok: boolean; result?: T };
    };

    const waitUntil = async (pred: () => boolean, maxTicks = 500): Promise<void> => {
      for (let i = 0; i < maxTicks; i += 1) {
        if (pred()) return;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      throw new Error('Timed out waiting for turn.failed push notification');
    };

    const origProtoDispatch = RemoteAccessService.prototype.dispatchPush;
    try {
      const proj = daemon.engine.upsertProject({ name: 'Push Repo', path: projDir });
      const vaultSecret = 'gv_turn_failed_push_secret_99112233';
      daemon.secrets.set('TURN_FAIL_PUSH_SECRET', vaultSecret, 'daemon-needed');

      expect((await callRpc('modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);

      const pairDevice = async (name: string, scopes: string[]): Promise<string> => {
        const offer = await callRpc<{ code: string }>('remote.createPairingCode', { scopes });
        expect(offer.ok).toBe(true);
        const redeemed = await callRpc<{ device: { id: string } }>('remote.redeemPairingCode', {
          code: offer.result!.code,
          deviceName: name,
          principalId: 'owner',
        });
        expect(redeemed.ok).toBe(true);
        return redeemed.result!.device.id;
      };

      const adminDevId = await pairDevice('Admin Phone', ['session:read', 'session:write', 'admin']);
      const readerDevId = await pairDevice('Reader Tablet', ['session:read']);
      const writeOnlyDevId = await pairDevice('WriteOnly Kiosk', ['session:write']);

      const pushed: Array<{ deviceId: string; title: string; body: string; data?: Readonly<Record<string, unknown>> | undefined }> = [];
      RemoteAccessService.prototype.dispatchPush = async function (input) {
        pushed.push({ deviceId: input.deviceId, title: input.title, body: input.body, data: input.data });
        return { sent: 1 };
      } as RemoteAccessService['dispatchPush'];

      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Failed Push Session' });
      daemon.sink.commit([{
        sessionId: sess.id,
        event: {
          type: 'turn.failed',
          sessionId: sess.id,
          turnId: 'turn_fail_push_1',
          assistantMessageId: 'msg_fail_push_1',
          error: `Provider HTTP 500 while calling upstream with ${vaultSecret} and trailing detail`,
        },
      }]);

      await waitUntil(() => pushed.filter((p) => p.data?.['kind'] === 'failure').length >= 2);

      const failurePushes = pushed.filter((p) => p.data?.['kind'] === 'failure');
      expect(failurePushes.map((p) => p.deviceId).sort()).toEqual([adminDevId, readerDevId].sort());
      expect(failurePushes.some((p) => p.deviceId === writeOnlyDevId)).toBe(false);
      for (const fp of failurePushes) {
        expect(fp.title).toBe('GoodVibes turn failed');
        expect(fp.body).toContain('Provider HTTP 500');
        expect(fp.body).not.toContain(vaultSecret);
        expect(fp.data).toEqual({
          kind: 'failure',
          sessionId: sess.id,
          turnId: 'turn_fail_push_1',
        });
      }
    } finally {
      RemoteAccessService.prototype.dispatchPush = origProtoDispatch;
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
