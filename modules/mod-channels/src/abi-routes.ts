import type { ModuleContext } from '@goodvibes/contracts';
import type { ChannelManager } from './index.ts';
import { slackMessageId } from './missed-messages.ts';
import { isDroppedInbound } from './own-accounts.ts';
import { verifySlackWebhookSignature } from './slack-socket.ts';
import {
  parseWhatsAppWebhookMessages,
  verifyWhatsAppChallenge,
  verifyWhatsAppWebhookSignature,
} from './whatsapp-ntfy.ts';

export const MOD_CHANNELS_OWNED_TABLES = [
  'mod_channel_profiles',
  'mod_channel_messages',
  'mod_channel_dlq',
  'mod_channel_dedup',
  'mod_channel_health',
  'mod_channel_offsets',
  'mod_channel_fetched_updates',
  'mod_channel_waiting_messages',
  'mod_channel_delegated_reviews',
] as const;

const SLACK_WEBHOOK_ALLOWED_SUBTYPES: ReadonlySet<string> = new Set(['file_share', 'thread_broadcast']);

/** Slack and WhatsApp send a message again later, as long as they are not told that it has arrived. */
const NOT_TAKEN_NOW = { status: 503, body: { ok: false, code: 'NOT_TAKEN', message: 'GoodVibes can not take messages at the moment' } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function headerCI(headers: Readonly<Record<string, string>> | undefined, name: string): string {
  if (!headers) return '';
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return '';
}

export interface ChannelsAbiHandlerOptions {
  readonly getActiveManager: () => ChannelManager | null;
  readonly resolveSecretAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly warmSecrets?: (() => Promise<void>) | undefined;
}

export function registerChannelsAbiHandlers(
  ctx: ModuleContext,
  opts: ChannelsAbiHandlerOptions,
): (channelId: string, text: string, idempotencyKey?: string) => Promise<void> {
  ctx.getStorageNamespace?.()?.registerOwnedTables(MOD_CHANNELS_OWNED_TABLES);

  ctx.registerOutboxHandler?.('channels.outbound', async (payload) => {
    const activeChannels = opts.getActiveManager();
    if (!activeChannels || !isRecord(payload)) return;
    const channelId = typeof payload['channelId'] === 'string' ? payload['channelId'].trim() : '';
    const text = typeof payload['text'] === 'string' ? payload['text'] : '';
    if (!channelId || !text) return;
    await opts.warmSecrets?.();
    await activeChannels.send(channelId, text, { skipDlq: true, throwOnUndelivered: true });
  }, { replayClass: 'process_bound' });

  const enqueueOutbound = async (channelId: string, text: string, idempotencyKey?: string): Promise<void> => {
    if (ctx.enqueueOutbox) {
      ctx.enqueueOutbox(
        'channels.outbound',
        { channelId, text },
        {
          replayClass: 'process_bound',
          ...(idempotencyKey ? { idempotencyKey } : {}),
        },
      );
      return;
    }
    const activeChannels = opts.getActiveManager();
    if (activeChannels) {
      await activeChannels.send(channelId, text, { skipDlq: true }).catch(() => {});
    }
  };

  ctx.registerHttpRoute?.({
    method: 'POST',
    path: '/api/webhooks/slack',
    auth: 'public',
    description: 'Verified Slack Events API webhook receiver (HMAC-SHA256)',
    handler: async (req) => {
      const signingSecret =
        (await opts.resolveSecretAsync?.('SLACK_SIGNING_SECRET'))
        ?? (await opts.resolveSecretAsync?.('slack.signingSecret'));
      if (!signingSecret) {
        return {
          status: 503,
          body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'SLACK_SIGNING_SECRET is not configured' },
        };
      }
      const ts = headerCI(req.headers, 'x-slack-request-timestamp');
      const sig = headerCI(req.headers, 'x-slack-signature');
      if (typeof req.rawBody !== 'string' || !ts || !sig || !verifySlackWebhookSignature({ signingSecret, timestampSec: ts, rawBody: req.rawBody, signatureHeader: sig })) {
        return {
          status: 401,
          body: { ok: false, code: 'INVALID_SIGNATURE', message: 'Invalid Slack X-Slack-Signature' },
        };
      }
      const payload = isRecord(req.body) ? req.body : null;
      if (!payload) {
        return {
          status: 400,
          body: { ok: false, code: 'INVALID_WEBHOOK', message: 'Expected JSON object payload' },
        };
      }
      if (payload['type'] === 'url_verification' && typeof payload['challenge'] === 'string') {
        return { status: 200, body: { challenge: payload['challenge'] } };
      }
      let accepted = 0;
      if (payload['type'] === 'event_callback' && isRecord(payload['event'])) {
        const ev = payload['event'];
        const evType = typeof ev['type'] === 'string' ? ev['type'] : '';
        const text = typeof ev['text'] === 'string' ? ev['text'].trim() : '';
        const rawSubtype = ev['subtype'];
        const disallowedSubtype =
          rawSubtype !== undefined
          && (typeof rawSubtype !== 'string' || !SLACK_WEBHOOK_ALLOWED_SUBTYPES.has(rawSubtype));
        const isBot = Boolean(ev['bot_id']) || disallowedSubtype;
        const slackChannel = typeof ev['channel'] === 'string' ? ev['channel'].trim() : '';
        const sender = typeof ev['user'] === 'string' ? ev['user'].trim() : '';
        if (!isBot && text && slackChannel && sender && (evType === 'message' || evType === 'app_mention')) {
          const clientMsgId = typeof ev['client_msg_id'] === 'string' ? ev['client_msg_id'].trim() : '';
          const eventTs = typeof ev['ts'] === 'string' ? ev['ts'].trim() : '';
          const eventId = typeof payload['event_id'] === 'string' ? payload['event_id'].trim() : '';
          // Prioritize client_msg_id -> (channel, ts) -> event_id so dual `message` + `app_mention`
          // deliveries for the same Slack message deduplicate cleanly (matching startSlackSocketMode).
          const stableExternalId = slackMessageId(slackChannel, { clientMsgId, ts: eventTs })
            ?? (eventId ? `slack_ev_${eventId}` : undefined);
          const activeChannels = opts.getActiveManager();
          if (!activeChannels) return NOT_TAKEN_NOW;
          const profiles = activeChannels
            .listProfiles()
            .filter((p) => p.kind === 'slack' && p.enabled && !/^https?:\/\//i.test(p.target.trim()));
          const matched = profiles.find((p) => p.target.trim() === slackChannel);
          try {
            const isTaken = await activeChannels.receiveFromSlack({
              slackChannel, sender, content: text, event: evType, id: stableExternalId, writtenAt: eventTs || undefined,
            }, matched?.id);
            if (isTaken) accepted += 1;
          } catch (err) {
            if (!isDroppedInbound(err)) throw err;
          }
        }
      }
      return { status: 200, body: { ok: true, accepted } };
    },
  });

  ctx.registerHttpRoute?.({
    method: 'GET',
    path: '/api/webhooks/whatsapp',
    auth: 'public',
    description: 'WhatsApp Cloud API webhook verification challenge',
    handler: async (req) => {
      const expectedVerifyToken =
        (await opts.resolveSecretAsync?.('WHATSAPP_VERIFY_TOKEN'))
        ?? (await opts.resolveSecretAsync?.('whatsapp.verifyToken'));
      if (!expectedVerifyToken) {
        return {
          status: 503,
          body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'WHATSAPP_VERIFY_TOKEN is not configured' },
        };
      }
      const challenge = verifyWhatsAppChallenge({
        mode: req.query?.['hub.mode'],
        token: req.query?.['hub.verify_token'],
        challenge: req.query?.['hub.challenge'],
        expectedVerifyToken,
      });
      if (!challenge) {
        return {
          status: 403,
          body: { ok: false, code: 'FORBIDDEN', message: 'Invalid WhatsApp webhook verification challenge' },
        };
      }
      return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: challenge };
    },
  });

  ctx.registerHttpRoute?.({
    method: 'POST',
    path: '/api/webhooks/whatsapp',
    auth: 'public',
    description: 'Verified WhatsApp Cloud API HMAC-SHA256 webhook receiver',
    handler: async (req) => {
      const appSecret =
        (await opts.resolveSecretAsync?.('WHATSAPP_APP_SECRET'))
        ?? (await opts.resolveSecretAsync?.('whatsapp.appSecret'));
      if (!appSecret) {
        return {
          status: 503,
          body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'WHATSAPP_APP_SECRET is not configured' },
        };
      }
      const sig = headerCI(req.headers, 'x-hub-signature-256');
      if (typeof req.rawBody !== 'string' || !sig || !verifyWhatsAppWebhookSignature(appSecret, req.rawBody, sig)) {
        return {
          status: 401,
          body: { ok: false, code: 'INVALID_SIGNATURE', message: 'Invalid WhatsApp X-Hub-Signature-256' },
        };
      }
      const rawBody = req.rawBody;
      let accepted = 0;
      const activeChannels = opts.getActiveManager();
      if (!activeChannels) return NOT_TAKEN_NOW;
      const profiles = activeChannels.listProfiles().filter((p) => p.kind === 'whatsapp' && p.enabled);
      if (profiles.length === 0) return { status: 200, body: { ok: true, accepted: parseWhatsAppWebhookMessages(req.body).length } };
      let hasFailed = false;
      for (const prof of profiles) {
        try {
          const ingested = await activeChannels.ingestWhatsAppWebhookAsync(
            prof.id,
            rawBody,
            sig,
            undefined,
            { resolvedAppSecret: appSecret },
          );
          accepted += ingested.length;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/signature/i.test(msg)) {
            return { status: 401, body: { ok: false, code: 'INVALID_SIGNATURE', message: msg } };
          }
          if (/json|payload/i.test(msg)) {
            return { status: 400, body: { ok: false, code: 'INVALID_WEBHOOK', message: msg } };
          }
          if (/not configured|external secret reference/i.test(msg)) {
            return { status: 503, body: { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: msg } };
          }
          // The channel may have been removed or turned off this moment. Otherwise the message is still wanted.
          hasFailed ||= activeChannels.getProfile(prof.id)?.enabled === true;
        }
      }
      return hasFailed ? NOT_TAKEN_NOW : { status: 200, body: { ok: true, accepted } };
    },
  });

  return enqueueOutbound;
}
