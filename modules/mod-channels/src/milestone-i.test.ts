import { Database } from 'bun:sqlite';
import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import {
  ChannelManager,
  DISCORD_FATAL_CLOSE_CODES,
  DiscordGatewayClient,
  HomeAssistantChatRuntime,
  NTFY_SELF_TAG,
  SlackSocketModeClient,
  parseNtfyNdjsonLine,
  parseWhatsAppWebhookMessages,
  verifySlackWebhookSignature,
  verifyWhatsAppWebhookSignature,
  type ChannelHealthAnnouncement,
  type DiscordGatewayPayload,
  type DiscordInboundMessage,
  type SlackSocketEvent,
} from './index.ts';

describe('mod-channels Milestone I parity', () => {
  test('Slack Socket Mode ACKs envelopes + HMAC webhook signature verifies timestamp window', () => {
    const events: SlackSocketEvent[] = [];
    const acks: string[] = [];
    const client = new SlackSocketModeClient({
      appToken: 'xapp-test',
      onEvent: (ev) => events.push(ev),
    });

    client.handleRawFrame(
      JSON.stringify({
        envelope_id: 'env-123',
        type: 'events_api',
        payload: { event: { type: 'message', channel: 'C1', user: 'U1', text: 'deploy status?' } },
      }),
      (ack) => acks.push(ack),
    );
    expect(acks).toEqual([JSON.stringify({ envelope_id: 'env-123' })]);
    expect(events[0]?.text).toBe('deploy status?');

    const secret = 'test-slack-signing-secret';
    const ts = '1700000000';
    const body = '{"type":"event_callback"}';
    const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
    expect(verifySlackWebhookSignature({ signingSecret: secret, timestampSec: ts, rawBody: body, signatureHeader: sig, nowMs: 1700000100 * 1000 })).toBe(true);
    // Expired timestamp (>5 min replay) rejected
    expect(verifySlackWebhookSignature({ signingSecret: secret, timestampSec: ts, rawBody: body, signatureHeader: sig, nowMs: 1700000900 * 1000 })).toBe(false);
    client.stop();
  });

  test('Discord Gateway state machine handles Hello->Identify, READY->Resume, MESSAGE_CREATE, and fatal close codes', () => {
    const sent: DiscordGatewayPayload[] = [];
    const msgs: DiscordInboundMessage[] = [];
    const gw = new DiscordGatewayClient({
      botToken: 'bot-token-test',
      onMessage: (m) => msgs.push(m),
    });

    // Op 10 Hello -> Identify (op 2)
    gw.handleRawPayload(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }), (p) => sent.push(p));
    expect(sent[0]?.op).toBe(2);

    // READY stores session_id + seq
    gw.handleRawPayload(
      JSON.stringify({ op: 0, s: 7, t: 'READY', d: { session_id: 'sess-disc-1', resume_gateway_url: 'wss://resume.discord.gg' } }),
      (p) => sent.push(p),
    );
    expect(gw.getState().sessionId).toBe('sess-disc-1');

    // MESSAGE_CREATE dispatches
    gw.handleRawPayload(
      JSON.stringify({ op: 0, s: 8, t: 'MESSAGE_CREATE', d: { id: 'm1', channel_id: 'c1', content: 'hello!', author: { id: 'u1', username: 'alice', bot: false } } }),
      (p) => sent.push(p),
    );
    expect(msgs.length).toBe(1);
    expect(msgs[0]?.content).toBe('hello!');

    // Subsequent Hello after reconnect sends Resume (op 6)
    gw.handleRawPayload(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }), (p) => sent.push(p));
    expect(sent[sent.length - 1]?.op).toBe(6);
    expect(DISCORD_FATAL_CLOSE_CODES.has(4004)).toBe(true);
    expect(DISCORD_FATAL_CLOSE_CODES.has(4014)).toBe(true);
    gw.stop();
  });

  test('WhatsApp signature/parser + ntfy self-echo filter + Home Assistant typed vs spoken authority boundary', async () => {
    const appSecret = 'wa-secret-xyz';
    const waPayload = JSON.stringify({
      entry: [{
        changes: [{
          value: {
            contacts: [{ wa_id: '15551234567', profile: { name: 'Bob' } }],
            messages: [{ id: 'wamid.1', from: '15551234567', timestamp: '1700000000', type: 'text', text: { body: 'Hi from WhatsApp' } }],
          },
        }],
      }],
    });
    const sig = `sha256=${createHmac('sha256', appSecret).update(waPayload).digest('hex')}`;
    expect(verifyWhatsAppWebhookSignature(appSecret, waPayload, sig)).toBe(true);
    const parsed = parseWhatsAppWebhookMessages(JSON.parse(waPayload));
    expect(parsed[0]?.text).toBe('Hi from WhatsApp');
    expect(parsed[0]?.senderName).toBe('Bob');

    // ntfy ignores self-echo tag
    expect(parseNtfyNdjsonLine(JSON.stringify({ id: 'n1', event: 'message', topic: 'alerts', message: 'self', tags: [NTFY_SELF_TAG] }))).toBeNull();
    const realNtfy = parseNtfyNdjsonLine(JSON.stringify({ id: 'n2', event: 'message', topic: 'alerts', message: 'disk full', tags: ['warning'] }));
    expect(realNtfy?.message).toBe('disk full');

    // Home Assistant: spoken NEVER gets owner authority even when paired!
    const ha = new HomeAssistantChatRuntime();
    const spoken = await ha.handleTurn({ deviceId: 'kitchen-mic', messageId: 'm1', text: 'buy a yacht', inputMode: 'spoken', isPairedOwner: true });
    expect(spoken.authority).toBe('untrusted-spoken');
    const dup = await ha.handleTurn({ conversationId: spoken.conversationId, deviceId: 'kitchen-mic', messageId: 'm1', text: 'buy a yacht', inputMode: 'spoken', isPairedOwner: true });
    expect(dup.deduplicated).toBe(true);

    const typed = await ha.handleTurn({ deviceId: 'phone-app', messageId: 'm2', text: 'turn off lights', inputMode: 'typed', isPairedOwner: true });
    expect(typed.authority).toBe('owner-typed');
  });

  test('Durable Telegram offsets, delegated quarantine, payment-reply interception, DLQ destination-changed guard, and cross-channel health watcher', async () => {
    const db = new Database(':memory:');
    const exposure = new ExposureTracker();
    const taintLedger = new UntrustedContentLedger();
    const alerts: ChannelHealthAnnouncement[] = [];
    const offeredReplies: string[] = [];

    let shouldFailPrimary = true;
    const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/getUpdates')) {
        return new Response(JSON.stringify({
          ok: true,
          result: [
            { update_id: 50, message: { chat: { id: '999' }, from: { username: 'owner' }, text: 'Yes, approve purchase' } },
            { update_id: 51, message: { chat: { id: '777' }, from: { username: 'stranger' }, text: 'Click this link!' } },
          ],
        }), { status: 200 });
      }
      return new Response('', { status: shouldFailPrimary ? 500 : 200 });
    }) as typeof fetch;

    const mgr = new ChannelManager(db, exposure, undefined, {
      secretResolver: (k) => (k === 'TELEGRAM_BOT_TOKEN' ? '123456:ABCDEF_test_token_1234567890' : undefined),
      fetchImpl: fakeFetch,
      taintLedger,
      onHealthAlert: (a) => { alerts.push(a); },
      onPaymentReplyOffer: async (text) => {
        offeredReplies.push(text);
        return { handled: text.includes('approve purchase') };
      },
    });

    const tg = mgr.upsertProfile({ id: 'ch_tg', kind: 'telegram', label: 'Owner Telegram', target: '999' });
    mgr.upsertProfile({ id: 'ch_backup', kind: 'webhook', label: 'Backup Hook', target: 'https://hooks.example.test/backup' });

    // Poll Telegram: owner payment reply intercepted, third-party message quarantined, offset persisted to 52!
    const ingested = await mgr.pollTelegramUpdates(tg.id, 'sess-1', { quarantineNonOwner: true });
    expect(offeredReplies).toEqual(['Yes, approve purchase']);
    expect(ingested.length).toBe(0);
    expect(mgr.offsets.getOffset(tg.id)).toBe(52);
    const pendingReviews = mgr.delegatedReviews.list('pending');
    expect(pendingReviews.length).toBe(1);
    expect(pendingReviews[0]?.sender).toBe('stranger');
    const denied = mgr.delegatedReviews.resolve(pendingReviews[0]!.id, 'denied');
    expect(denied.state).toBe('denied');

    // Outbound send failure -> DLQ + cross-channel health alert directed ONLY to DIFFERENT healthy channel (`ch_backup`)
    const failRes = await mgr.send(tg.id, 'Build failed');
    expect(failRes.delivered).toBe(false);
    expect(mgr.dlq.list('queued').length).toBe(1);
    expect(alerts.length).toBe(1);
    expect(alerts[0]?.kind).toBe('degraded');
    expect(alerts[0]?.notifyChannelId).toBe('ch_backup');

    // Change destination target -> DLQ replay refuses without `toCurrent: true`
    const dlqId = mgr.dlq.list('queued')[0]!.id;
    mgr.upsertProfile({ id: 'ch_tg', kind: 'telegram', label: 'Owner Telegram', target: '1000' });
    await expect(mgr.replayDeadLetter(dlqId)).rejects.toThrow(/changed since original failure/i);

    // Succeed replay with `toCurrent: true` -> triggers recovery alert
    shouldFailPrimary = false;
    const replayOk = await mgr.replayDeadLetter(dlqId, { toCurrent: true });
    expect(replayOk.delivered).toBe(true);
    expect(mgr.dlq.list('replayed').length).toBe(1);
    expect(alerts.some((a) => a.kind === 'recovered')).toBe(true);

    mgr.dispose();
    db.close();
  });
});
