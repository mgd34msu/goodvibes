import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import { ChannelManager } from '@goodvibes/mod-channels';
import { startDaemon } from './server.ts';

function createEchoDriver(replyPrefix: string): AgentDriver {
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
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [createEchoDriver(`Assistant answer (${secretReplyValue})`)],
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
      const upsertJson = (await upsertRes.json()) as { ok: boolean; result?: { id: string; projectId?: string } };
      expect(upsertJson.ok).toBe(true);
      const slackChId = upsertJson.result!.id;
      expect(upsertJson.result?.projectId).toBe(projA.id);

      const sessBefore = new Set(daemon.sink.listSessions().map((s) => s.id));

      const sendSlackWebhook = async (ts: string, text: string): Promise<void> => {
        const rawBody = JSON.stringify({
          type: 'event_callback',
          event_id: `ev_${ts}`,
          event: { type: 'message', channel: 'C_PROJA_THREAD', user: 'U_BOB', text, ts },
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
        const json = (await r.json()) as { ok?: boolean; accepted?: number };
        expect(json.accepted).toBe(1);
      };

      // 1. First Slack webhook message (no sessionId) -> creates session in Project A and replies back redacted!
      const reply1Done = waitForReplies(slackChId, 1);
      await sendSlackWebhook('1700000001.0001', 'First message for Project A');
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
      await sendSlackWebhook('1700000002.0002', 'Follow-up question in same chat');
      await reply2Done;

      const newSessionsAfter2 = daemon.sink.listSessions().filter((s) => !sessBefore.has(s.id));
      expect(newSessionsAfter2.length).toBe(1);
      expect(newSessionsAfter2[0]!.id).toBe(boundSession.id);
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
});
