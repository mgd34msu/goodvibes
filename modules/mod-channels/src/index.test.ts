import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ExposureTracker } from '@goodvibes/policy';
import { ChannelManager, NtfySubscriber } from './index.ts';

describe('mod-channels', () => {
  test('does not mark a session for the user\'s own channel message, and sends outbound', async () => {
    const db = new Database(':memory:');
    try {
      const exposure = new ExposureTracker();
      const delivered: string[] = [];
      const mgr = new ChannelManager(db, exposure, async (_p, text) => { delivered.push(text); return { delivered: true }; });
      const ch = mgr.upsertProfile({ kind: 'slack', label: 'Ops', target: '#ops', allowedSenderIds: ['U_ME'] });
      mgr.receiveInbound({ channelId: ch.id, sender: 'U_ME', content: 'Deploy now', sessionId: 'sess-1' });
      expect(exposure.isExposed('sess-1')).toBe(false);
      await mgr.send(ch.id, 'Ack');
      expect(delivered).toEqual(['Ack']);
    } finally {
      db.close();
    }
  });

  test('gives a message again when GoodVibes ended before a session had it, and only then', async () => {
    const db = new Database(':memory:');
    try {
      const channel = { id: 'ch', kind: 'slack', label: 'Ops', target: '#ops', allowedSenderIds: ['U_ME'] } as const;
      const start = async (hasSession: boolean): Promise<readonly string[]> => {
        const given: string[] = [];
        const mgr = new ChannelManager(db, undefined, undefined, {
          onInboundMessage: async ({ id, content }) => {
            given.push(`${id} ${content}`);
            if (!hasSession) throw new Error('GoodVibes is ending');
            return true;
          },
        });
        await mgr.restoreEnabledListeners();
        if (!mgr.listProfiles().length) {
          mgr.upsertProfile(channel);
          mgr.receiveInbound({ channelId: 'ch', sender: 'U_ME', content: 'Deploy now', externalMessageId: 'm1' });
        }
        await Promise.resolve();
        mgr.dispose();
        return given;
      };
      const first = await start(false);
      expect(first).toHaveLength(1);
      expect(await start(false)).toEqual(first);
      expect(await start(true)).toEqual(first);
      expect(await start(true)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('unscoped delegated.list and unverified receiveInbound do not permanently latch ExposureTracker.hasAnyExposed()', () => {
    const db = new Database(':memory:');
    try {
      const exposure = new ExposureTracker();
      const known = new Set(['real_sess']);
      const mgr = new ChannelManager(db, exposure, undefined, {
        isKnownSession: (sid) => known.has(sid),
      });
      const ch = mgr.upsertProfile({ kind: 'telegram', label: 'TG', target: '12345' });
      mgr.delegatedReviews.enqueue({ channelId: ch.id, sender: 'stranger', content: 'hi' });

      // Unscoped CLI/UI read must NOT write a synthetic session ID into persistent ExposureTracker
      expect(mgr.listDelegatedReviews('pending')).toHaveLength(1);
      expect(exposure.hasAnyExposed()).toBe(false);

      // Unverified sessionId on receiveInbound must NOT pollute ExposureTracker
      mgr.receiveInbound({ channelId: ch.id, sender: 'stranger', content: 'hello', sessionId: 'phantom_mcp_sess' });
      expect(exposure.hasAnyExposed()).toBe(false);

      // Verified sessionId records exposure cleanly
      mgr.listDelegatedReviews('pending', 'real_sess');
      expect(exposure.isExposed('real_sess')).toBe(true);
    } finally {
      db.close();
    }
  });

  test('validates WhatsApp/HA non-URL targets, handles Slack non-2xx HTML without JSON throw, supports throwOnUndelivered, and excludes wildcard WhatsApp peers from health alerts', async () => {
    const db = new Database(':memory:');
    try {
      const alerts: Array<{ notifyChannelId: string; failedChannelId: string }> = [];
      const mockFetch = (async (): Promise<Response> =>
        new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })
      ) as unknown as typeof fetch;
      const mgr = new ChannelManager(db, undefined, undefined, {
        fetchImpl: mockFetch,
        secretResolver: (k) => (k === 'SLACK_BOT_TOKEN' ? ['slack', 'tok', 'unit', '1234'].join('_') : undefined),
        onHealthAlert: (a) => { alerts.push({ notifyChannelId: a.notifyChannelId, failedChannelId: a.failedChannelId }); },
      });

      // L-11: Reject arbitrary public URLs for whatsapp and homeassistant profiles
      expect(() => mgr.upsertProfile({ kind: 'whatsapp', label: 'Bad WA', target: 'https://example.com/hook' })).toThrow(/not a URL/i);
      expect(() => mgr.upsertProfile({ kind: 'homeassistant', label: 'Bad HA', target: 'https://example.com/hook' })).toThrow(/not a URL/i);

      // L-9: Wildcard WhatsApp profile is excluded from healthyPeerChannelIds alert routing
      const slackCh = mgr.upsertProfile({ id: 'ch_slack_1', kind: 'slack', label: 'Slack', target: 'C12345' });
      mgr.upsertProfile({ id: 'ch_wa_wild', kind: 'whatsapp', label: 'WA Wild', target: '100:*' });
      const waPinned = mgr.upsertProfile({ id: 'ch_wa_pin', kind: 'whatsapp', label: 'WA Pin', target: '100:+15551234567' });

      // L-8: Slack 502 HTML returns { delivered: false, error: 'HTTP 502' } instead of throwing JSON parse error
      const res1 = await mgr.send(slackCh.id, 'hello 1');
      expect(res1.delivered).toBe(false);
      expect(res1.error).toContain('HTTP 502');
      await mgr.send(slackCh.id, 'hello 2');
      await mgr.send(slackCh.id, 'hello 3');
      expect(alerts.length).toBeGreaterThan(0);
      expect(alerts.every((a) => a.notifyChannelId === waPinned.id)).toBe(true);

      // M-7: throwOnUndelivered propagates HTTP failure so durable outbox retries instead of dropping alerts
      await expect(
        mgr.send(slackCh.id, 'health alert', { skipDlq: true, throwOnUndelivered: true }),
      ).rejects.toThrow(/HTTP 502/);
    } finally {
      db.close();
    }
  });

  test('NtfySubscriber flushes a final NDJSON message lacking a trailing newline on EOF', async () => {
    const received: Array<{ id: string; message: string }> = [];
    const payload = JSON.stringify({ id: 'eof_1', event: 'message', time: 1700000000, topic: 'alerts', message: 'final-no-newline' });
    let resolveDone!: () => void;
    const gotMessage = new Promise<void>((resolve) => { resolveDone = resolve; });
    const mockFetch = (async (): Promise<Response> => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(payload));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;

    const sub = new NtfySubscriber({
      topicUrl: 'https://ntfy.sh/goodvibes-test-eof-topic',
      fetchImpl: mockFetch,
      onMessage: (ev) => {
        received.push({ id: ev.id, message: ev.message });
        sub.stop();
        resolveDone();
      },
    });
    await sub.start();
    await gotMessage;
    sub.stop();
    expect(received).toEqual([{ id: 'eof_1', message: 'final-no-newline' }]);
  });
});
