import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafePublicHttpUrlResolved, isRestrictedHost, readBoundedJsonStrict } from '@goodvibes/sandbox';
import { DiscordGatewayClient } from './discord-gateway.ts';
import {
  ChannelDeadLetterStore,
  ChannelHealthWatcher,
  InboundMessageDedup,
  hashChannelTarget,
  type ChannelHealthAnnouncement,
} from './dlq-health.ts';
import { HomeAssistantChatRuntime, type HomeAssistantInputMode } from './homeassistant-chat.ts';
import { SlackSocketModeClient, verifySlackWebhookSignature } from './slack-socket.ts';
import { DelegatedTelegramReviewQueue, DurableChannelOffsetStore } from './telegram-delegated.ts';
import {
  NtfySubscriber,
  parseWhatsAppWebhookMessages,
  publishNtfy,
  sendWhatsAppMessage,
  verifyWhatsAppChallenge,
  verifyWhatsAppWebhookSignature,
} from './whatsapp-ntfy.ts';

export * from './discord-gateway.ts';
export * from './dlq-health.ts';
export * from './homeassistant-chat.ts';
export * from './slack-socket.ts';
export * from './telegram-delegated.ts';
export * from './whatsapp-ntfy.ts';

export type ChannelKind = 'telegram' | 'slack' | 'discord' | 'whatsapp' | 'ntfy' | 'homeassistant' | 'webhook';

export interface ChannelProfile {
  readonly id: string;
  readonly kind: ChannelKind;
  readonly label: string;
  readonly target: string;
  readonly enabled: boolean;
  readonly createdAt: number;
}

export interface ChannelInboundMessage {
  readonly id: string;
  readonly channelId: string;
  readonly sender: string;
  readonly content: string;
  readonly sessionId?: string | undefined;
  readonly receivedAt: number;
}

export type ChannelOutboundFn = (profile: ChannelProfile, text: string) => Promise<{ readonly delivered: boolean }>;

const MAX_RETAINED_CHANNEL_MESSAGES = 5_000;
const TELEGRAM_TOKEN_RE = /^\d+:[A-Za-z0-9_-]+$/;

function assertValidTelegramToken(token: string): string {
  const clean = token.trim();
  if (!TELEGRAM_TOKEN_RE.test(clean)) {
    throw new Error('TELEGRAM_BOT_TOKEN format is invalid (expected <bot_id>:<secret>)');
  }
  return clean;
}

function maskChannelTarget(target: string): string {
  return redactLocalText(target)
    .replace(/(https?:\/\/hooks\.slack\.com\/services\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]')
    .replace(/(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]')
    .replace(/(\/bot|\bbot)\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}/gi, '$1[REDACTED_BOT_TOKEN]')
    .replace(/(?<![A-Za-z0-9])\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/gi, '[REDACTED_BOT_TOKEN]');
}

function validateChannelTarget(kind: ChannelKind, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Channel target cannot be empty');
  const looksLikeUrl = kind === 'webhook' || kind === 'ntfy' || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (looksLikeUrl) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch (err) {
      throw new Error(`Invalid channel URL: ${maskChannelTarget(err instanceof Error ? err.message : String(err))}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Channel target must use http:// or https:// (got ${parsed.protocol})`);
    }
    if (isRestrictedHost(parsed.hostname)) {
      throw new Error(`Blocked restricted channel host: ${parsed.hostname}`);
    }
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  }
  return trimmed;
}

export class ChannelManager {
  readonly offsets: DurableChannelOffsetStore;
  readonly delegatedReviews: DelegatedTelegramReviewQueue;
  readonly dlq: ChannelDeadLetterStore;
  readonly dedup = new InboundMessageDedup();
  readonly health: ChannelHealthWatcher;
  readonly haChat: HomeAssistantChatRuntime;

  private slackSocket: SlackSocketModeClient | null = null;
  private discordGateway: DiscordGatewayClient | null = null;
  private readonly ntfySubscribers = new Map<string, NtfySubscriber>();

  constructor(
    private readonly db: Database,
    private readonly exposure?: ExposureTracker,
    private readonly outbound?: ChannelOutboundFn,
    private readonly options?: {
      readonly secretResolver?: ((key: string) => string | undefined) | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly onInboundMessage?: ((msg: ChannelInboundMessage) => Promise<void> | void) | undefined;
      readonly onPaymentReplyOffer?: ((replyText: string) => Promise<{ readonly handled: boolean }> | { readonly handled: boolean }) | undefined;
      readonly onHealthAlert?: ((alert: ChannelHealthAnnouncement) => Promise<void> | void) | undefined;
      readonly onHomeAssistantTurn?: ((ctx: { readonly conversationId: string; readonly deviceId: string; readonly area?: string | undefined; readonly text: string; readonly authority: 'owner-typed' | 'untrusted-spoken' }) => Promise<string> | string) | undefined;
      readonly isHomeAssistantDevicePaired?: ((deviceId: string) => boolean) | undefined;
      readonly taintLedger?: UntrustedContentLedger | undefined;
    },
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_channel_profiles (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        target TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_channel_messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        content TEXT NOT NULL,
        session_id TEXT,
        received_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_channel_messages_received ON mod_channel_messages(received_at);
    `);
    this.offsets = new DurableChannelOffsetStore(this.db);
    this.delegatedReviews = new DelegatedTelegramReviewQueue(this.db);
    this.dlq = new ChannelDeadLetterStore(this.db);
    this.health = new ChannelHealthWatcher(this.db);
    this.haChat = new HomeAssistantChatRuntime({
      onTurn: async (turn) => {
        if (turn.authority === 'untrusted-spoken') {
          this.exposure?.record(turn.conversationId, 'channel:homeassistant-spoken', turn.deviceId);
          this.options?.taintLedger?.recordRead(turn.conversationId, 'channel:homeassistant-spoken', turn.deviceId, turn.text);
        }
        if (this.options?.onHomeAssistantTurn) {
          return this.options.onHomeAssistantTurn(turn);
        }
        return `Received (${turn.authority}): ${turn.text}`;
      },
    });
  }

  private lookupSecret(key: string): string | undefined {
    return this.options?.secretResolver?.(key)?.trim() || process.env[key]?.trim() || undefined;
  }

  private healthyPeerChannelIds(excludeId: string): string[] {
    return this.listProfiles()
      .filter((p) => p.enabled && p.id !== excludeId)
      .filter((p) => this.health.get(p.id)?.healthy !== false)
      .map((p) => p.id);
  }

  upsertProfile(input: {
    readonly id?: string | undefined;
    readonly kind: ChannelKind;
    readonly label: string;
    readonly target: string;
    readonly enabled?: boolean | undefined;
  }): ChannelProfile {
    const id = input.id?.trim() || `ch_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim());
    if (!label) throw new Error('Channel label cannot be empty');
    const validatedTarget = validateChannelTarget(input.kind, input.target);
    const enabled = input.enabled ?? true;
    const now = Date.now();
    const row = this.db.query<{ created_at: number }, [string, string, string, string, number, number]>(`
      INSERT INTO mod_channel_profiles (id, kind, label, target, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, label = excluded.label, target = excluded.target, enabled = excluded.enabled
      RETURNING created_at
    `).get(id, input.kind, label, validatedTarget, enabled ? 1 : 0, now)!;
    return {
      id,
      kind: input.kind,
      label,
      target: maskChannelTarget(validatedTarget),
      enabled,
      createdAt: row.created_at,
    };
  }

  private getRawProfile(id: string): ChannelProfile | undefined {
    const r = this.db.query<
      { id: string; kind: string; label: string; target: string; enabled: number; created_at: number },
      [string]
    >('SELECT * FROM mod_channel_profiles WHERE id = ?').get(id);
    if (!r) return undefined;
    return {
      id: r.id,
      kind: r.kind as ChannelKind,
      label: r.label,
      target: r.target,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
    };
  }

  listProfiles(): ChannelProfile[] {
    return this.db.query<
      { id: string; kind: string; label: string; target: string; enabled: number; created_at: number },
      []
    >('SELECT * FROM mod_channel_profiles ORDER BY created_at DESC').all().map((r) => ({
      id: r.id,
      kind: r.kind as ChannelKind,
      label: r.label,
      target: maskChannelTarget(r.target),
      enabled: r.enabled === 1,
      createdAt: r.created_at,
    }));
  }

  /**
   * Receive an inbound message from an external channel.
   * Security invariant: refuses disabled channels, prunes message log to bounded retention,
   * deduplicates by optional `externalMessageId`, and ALWAYS marks the target session as externally exposed.
   */
  receiveInbound(input: {
    readonly channelId: string;
    readonly sender: string;
    readonly content: string;
    readonly sessionId?: string | undefined;
    readonly externalMessageId?: string | undefined;
  }): ChannelInboundMessage {
    const profile = this.getRawProfile(input.channelId);
    if (!profile) throw new Error(`Unknown channel profile: ${input.channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${input.channelId}" is disabled`);

    const dedupKey = input.externalMessageId ? `${profile.id}:${input.externalMessageId}` : undefined;
    if (dedupKey && !this.dedup.claim(dedupKey)) {
      throw new Error(`Duplicate inbound channel message "${input.externalMessageId}" ignored`);
    }

    try {
      const id = `chm_${randomUUID().slice(0, 10)}`;
      const sender = redactLocalText(input.sender.trim());
      const content = redactLocalText(input.content);
      const receivedAt = Date.now();
      this.db.query(
        'INSERT INTO mod_channel_messages (id, channel_id, sender, content, session_id, received_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(id, profile.id, sender, content, input.sessionId ?? null, receivedAt);
      this.db.query(
        'DELETE FROM mod_channel_messages WHERE id NOT IN (SELECT id FROM mod_channel_messages ORDER BY received_at DESC LIMIT ?)',
      ).run(MAX_RETAINED_CHANNEL_MESSAGES);
      if (input.sessionId) {
        this.exposure?.record(input.sessionId, `channel:${profile.kind}`, `${profile.id}:${sender}`);
        this.options?.taintLedger?.recordRead(input.sessionId, `channel:${profile.kind}`, `${profile.id}:${sender}`, content);
      }
      const record: ChannelInboundMessage = {
        id,
        channelId: profile.id,
        sender,
        content,
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        receivedAt,
      };
      if (this.options?.onInboundMessage) {
        void Promise.resolve(this.options.onInboundMessage(record)).catch(() => {});
      }
      return record;
    } catch (err) {
      if (dedupKey) this.dedup.release(dedupKey);
      throw err;
    }
  }

  /**
   * Poll Telegram Bot API `getUpdates` using durable SQLite `mod_channel_offsets`:
   * - Owner-chat replies are offered to `onPaymentReplyOffer` first (for payment approval/CVV windows).
   * - Messages from non-owner chats can be quarantined into `DelegatedTelegramReviewQueue` when `quarantineNonOwner` is enabled.
   */
  async pollTelegramUpdates(
    channelId: string,
    sessionId?: string,
    options?: { readonly quarantineNonOwner?: boolean | undefined },
  ): Promise<ChannelInboundMessage[]> {
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'telegram') throw new Error(`Unknown telegram channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const rawToken = this.lookupSecret('TELEGRAM_BOT_TOKEN');
    if (!rawToken) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
    const token = assertValidTelegramToken(rawToken);
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const currentOffset = this.offsets.getOffset(channelId);
    const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${currentOffset}&limit=25`;
    let resp: Response;
    try {
      resp = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    } catch (err) {
      throw new Error(`Telegram getUpdates failed: ${maskChannelTarget(err instanceof Error ? err.message : String(err))}`);
    }
    if (!resp.ok) throw new Error(`Telegram getUpdates failed: HTTP ${resp.status}`);
    const body = (await readBoundedJsonStrict(resp, 512 * 1024, 'Telegram updates')) as {
      ok?: boolean;
      result?: Array<{ update_id?: number; message?: { chat?: { id?: number | string }; from?: { username?: string; first_name?: string }; text?: string } }>;
    };
    const ingested: ChannelInboundMessage[] = [];
    for (const upd of body.result ?? []) {
      const msg = upd.message;
      if (msg?.text) {
        const chatId = String(msg.chat?.id ?? '');
        const sender = msg.from?.username ?? msg.from?.first_name ?? (chatId || 'telegram-user');
        // Owner chat MUST explicitly match a configured numeric/chat-id target (never an HTTP URL or wildcard)
        const isOwnerChat = Boolean(profile.target && !profile.target.startsWith('http') && chatId === profile.target);

        if (!isOwnerChat) {
          if (options?.quarantineNonOwner) {
            this.delegatedReviews.enqueue({ channelId, sender, content: msg.text });
          }
        } else {
          // Offer owner reply to active payment window BEFORE general chat ingestion
          let handledByPayments = false;
          if (this.options?.onPaymentReplyOffer) {
            try {
              const offer = await this.options.onPaymentReplyOffer(msg.text);
              handledByPayments = offer.handled;
            } catch { /* handledByPayments remains false */ }
          }
          // NEVER persist or forward a standalone 3-4 digit security code into general chat SQLite/LLM
          const looksLikeStandaloneCvv = /^\d{3,4}$/.test(msg.text.trim());
          if (!handledByPayments && !looksLikeStandaloneCvv) {
            ingested.push(this.receiveInbound({
              channelId,
              sender,
              content: msg.text,
              ...(sessionId ? { sessionId } : {}),
              ...(typeof upd.update_id === 'number' ? { externalMessageId: `tg_${upd.update_id}` } : {}),
            }));
          }
        }
      }
      // Advance durable offset ONLY AFTER processing completes cleanly
      if (typeof upd.update_id === 'number' && upd.update_id >= currentOffset) {
        this.offsets.saveOffset(channelId, upd.update_id + 1);
      }
    }
    return ingested;
  }

  /** Verify and ingest an inbound Slack Events webhook using `SLACK_SIGNING_SECRET`. */
  verifySlackRequest(timestampSec: string, rawBody: string, signatureHeader: string): boolean {
    const secret = this.lookupSecret('SLACK_SIGNING_SECRET');
    if (!secret) return false;
    return verifySlackWebhookSignature({ signingSecret: secret, timestampSec, rawBody, signatureHeader });
  }

  /** Verify and ingest an inbound WhatsApp Cloud API webhook using `WHATSAPP_APP_SECRET` / `WHATSAPP_VERIFY_TOKEN`. */
  verifyWhatsAppGetChallenge(mode?: string, token?: string, challenge?: string): string | null {
    const expected = this.lookupSecret('WHATSAPP_VERIFY_TOKEN');
    if (!expected) return null;
    return verifyWhatsAppChallenge({ mode, token, challenge, expectedVerifyToken: expected });
  }

  ingestWhatsAppWebhook(channelId: string, rawBody: string, signatureHeader: string, sessionId?: string): ChannelInboundMessage[] {
    const appSecret = this.lookupSecret('WHATSAPP_APP_SECRET');
    if (!appSecret) throw new Error('WHATSAPP_APP_SECRET is not configured');
    if (!verifyWhatsAppWebhookSignature(appSecret, rawBody, signatureHeader)) {
      throw new Error('Invalid WhatsApp X-Hub-Signature-256 webhook signature');
    }
    const parsed = parseWhatsAppWebhookMessages(JSON.parse(rawBody) as unknown);
    const out: ChannelInboundMessage[] = [];
    for (const m of parsed) {
      try {
        out.push(this.receiveInbound({
          channelId,
          sender: m.senderName ?? m.from,
          content: m.text,
          ...(sessionId ? { sessionId } : {}),
          externalMessageId: `wa_${m.id}`,
        }));
      } catch { /* duplicate skipped */ }
    }
    return out;
  }

  async startSlackSocketMode(channelId: string, sessionId?: string): Promise<void> {
    const appToken = this.lookupSecret('SLACK_APP_TOKEN');
    if (!appToken) throw new Error('SLACK_APP_TOKEN is not configured');
    this.slackSocket?.stop();
    this.slackSocket = new SlackSocketModeClient({
      appToken,
      fetchImpl: this.options?.fetchImpl,
      onEvent: (ev) => {
        if (ev.text && ev.sender) {
          try {
            this.receiveInbound({
              channelId,
              sender: ev.sender,
              content: ev.text,
              ...(sessionId ? { sessionId } : {}),
              ...(ev.envelopeId ? { externalMessageId: `slack_${ev.envelopeId}` } : {}),
            });
          } catch { /* ignore duplicates */ }
        }
      },
    });
    await this.slackSocket.start();
  }

  async startDiscordGateway(channelId: string, sessionId?: string): Promise<void> {
    const botToken = this.lookupSecret('DISCORD_BOT_TOKEN');
    if (!botToken) throw new Error('DISCORD_BOT_TOKEN is not configured');
    this.discordGateway?.stop();
    this.discordGateway = new DiscordGatewayClient({
      botToken,
      fetchImpl: this.options?.fetchImpl,
      onMessage: (msg) => {
        if (msg.isBot) return;
        try {
          this.receiveInbound({
            channelId,
            sender: msg.authorName,
            content: msg.content,
            ...(sessionId ? { sessionId } : {}),
            externalMessageId: `discord_${msg.id}`,
          });
        } catch { /* ignore duplicates */ }
      },
    });
    await this.discordGateway.start();
  }

  async startNtfySubscriber(channelId: string, sessionId?: string): Promise<void> {
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'ntfy') throw new Error(`Unknown ntfy channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    this.ntfySubscribers.get(channelId)?.stop();
    const accessToken = this.lookupSecret('NTFY_ACCESS_TOKEN');
    const sub = new NtfySubscriber({
      topicUrl: profile.target,
      ...(accessToken ? { accessToken } : {}),
      fetchImpl: this.options?.fetchImpl,
      onMessage: (ev) => {
        try {
          this.receiveInbound({
            channelId,
            sender: ev.title ?? ev.topic,
            content: ev.message,
            ...(sessionId ? { sessionId } : {}),
            externalMessageId: `ntfy_${ev.id}`,
          });
        } catch { /* duplicate skipped */ }
      },
    });
    this.ntfySubscribers.set(channelId, sub);
    void sub.start().catch(() => { /* resilient stream */ });
  }

  async send(channelId: string, text: string, opts?: { readonly skipDlq?: boolean | undefined }): Promise<{ readonly delivered: boolean }> {
    const profile = this.getRawProfile(channelId);
    if (!profile) throw new Error(`Unknown channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const safeText = redactLocalText(text);

    const recordOk = (delivered: boolean, errDetail?: string): { readonly delivered: boolean } => {
      const peers = this.healthyPeerChannelIds(profile.id);
      if (delivered) {
        const alert = this.health.recordSuccess(profile.id, peers);
        if (alert && this.options?.onHealthAlert) void Promise.resolve(this.options.onHealthAlert(alert)).catch(() => {});
      } else {
        const reason = errDetail ?? 'Channel endpoint rejected delivery';
        if (!opts?.skipDlq) {
          this.dlq.enqueue({
            channelId: profile.id,
            maskedTarget: maskChannelTarget(profile.target),
            rawTarget: profile.target,
            text: safeText,
            errorReason: reason,
          });
        }
        const alert = this.health.recordFailure(profile.id, reason, peers);
        if (alert && this.options?.onHealthAlert) void Promise.resolve(this.options.onHealthAlert(alert)).catch(() => {});
      }
      return { delivered };
    };

    if (this.outbound) {
      try {
        const r = await this.outbound(profile, safeText);
        return recordOk(r.delivered);
      } catch (err) {
        const msg = maskChannelTarget(err instanceof Error ? err.message : String(err));
        recordOk(false, msg);
        throw new Error(`Channel delivery failed: ${msg}`);
      }
    }

    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const isUrl = /^https?:\/\//i.test(profile.target);

    try {
      if (profile.kind === 'telegram' && !isUrl) {
        const rawToken = this.lookupSecret('TELEGRAM_BOT_TOKEN');
        if (!rawToken) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
        const token = assertValidTelegramToken(rawToken);
        const resp = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({ chat_id: profile.target, text: safeText }),
        });
        await resp.body?.cancel().catch(() => {});
        return recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
      }

      if (profile.kind === 'slack' && !isUrl) {
        const token = this.lookupSecret('SLACK_BOT_TOKEN');
        if (!token) throw new Error('SLACK_BOT_TOKEN is not configured');
        const resp = await fetchImpl('https://slack.com/api/chat.postMessage', {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({ channel: profile.target, text: safeText }),
        });
        const data = (await readBoundedJsonStrict(resp, 64 * 1024, 'Slack API')) as { ok?: boolean; error?: string };
        return recordOk(resp.ok && Boolean(data.ok), data.error);
      }

      if (profile.kind === 'discord' && !isUrl) {
        const token = this.lookupSecret('DISCORD_BOT_TOKEN');
        if (!token) throw new Error('DISCORD_BOT_TOKEN is not configured');
        const safeChan = encodeURIComponent(profile.target.replace(/[^0-9]/g, '') || profile.target);
        const resp = await fetchImpl(`https://discord.com/api/v10/channels/${safeChan}/messages`, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json', authorization: `Bot ${token}` },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({ content: safeText }),
        });
        await resp.body?.cancel().catch(() => {});
        return recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
      }

      if (profile.kind === 'whatsapp') {
        const accessToken = this.lookupSecret('WHATSAPP_ACCESS_TOKEN');
        if (!accessToken) throw new Error('WHATSAPP_ACCESS_TOKEN is not configured');
        // Target format: `<phoneNumberId>:<recipientPhone>`
        const [phoneNumberId, to] = profile.target.split(':');
        if (!phoneNumberId || !to) throw new Error('WhatsApp target must be "<phoneNumberId>:<recipientPhone>"');
        const res = await sendWhatsAppMessage({ phoneNumberId, to, text: safeText, accessToken, fetchImpl });
        return recordOk(res.delivered, res.delivered ? undefined : 'WhatsApp API error');
      }

      if (profile.kind === 'ntfy') {
        const accessToken = this.lookupSecret('NTFY_ACCESS_TOKEN');
        const res = await publishNtfy({
          topicUrl: profile.target,
          message: safeText,
          ...(accessToken ? { accessToken } : {}),
          fetchImpl,
        });
        return recordOk(res.delivered, res.delivered ? undefined : 'ntfy publish error');
      }

      // Webhook / URL delivery with full SSRF + DNS rebinding guard
      const parsed = new URL(profile.target);
      parsed.username = '';
      parsed.password = '';
      const safeUrl = fetchImpl === fetch
        ? await assertSafePublicHttpUrlResolved(parsed.toString())
        : parsed;
      const payload =
        profile.kind === 'discord'
          ? { content: safeText }
          : profile.kind === 'telegram'
            ? { chat_id: parsed.searchParams.get('chat_id') ?? undefined, text: safeText }
            : { text: safeText, content: safeText };
      const resp = await fetchImpl(safeUrl.toString(), {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(payload),
      });
      await resp.body?.cancel().catch(() => {});
      return recordOk(resp.ok, resp.ok ? undefined : `HTTP ${resp.status}`);
    } catch (err) {
      const msg = maskChannelTarget(err instanceof Error ? err.message : String(err));
      recordOk(false, msg);
      throw new Error(`Channel delivery failed: ${msg}`);
    }
  }

  /**
   * Replay a dead-lettered message. Enforces destination-changed guard: if the channel's target
   * changed since the original failure, requires explicit `toCurrent: true`.
   */
  async replayDeadLetter(dlqId: string, options?: { readonly toCurrent?: boolean | undefined }): Promise<{ readonly delivered: boolean }> {
    const item = this.dlq.get(dlqId);
    if (!item || item.status !== 'queued') {
      throw new Error(`Dead-letter item "${dlqId}" not found or not queued`);
    }
    const profile = this.getRawProfile(item.channelId);
    if (!profile) throw new Error(`Channel "${item.channelId}" no longer exists`);
    if (hashChannelTarget(profile.target) !== item.originalTargetHash && !options?.toCurrent) {
      throw new Error(
        `Refused DLQ replay for "${dlqId}": destination target for channel "${item.channelId}" changed since original failure. Pass toCurrent: true to confirm sending to the new destination.`,
      );
    }
    try {
      const res = await this.send(item.channelId, item.text, { skipDlq: true });
      if (res.delivered) this.dlq.markReplayed(dlqId);
      else this.dlq.recordReplayFailure(dlqId, 'Replay rejected by destination');
      return res;
    } catch (err) {
      this.dlq.recordReplayFailure(dlqId, err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  dispose(): void {
    this.slackSocket?.stop();
    this.slackSocket = null;
    this.discordGateway?.stop();
    this.discordGateway = null;
    for (const sub of this.ntfySubscribers.values()) sub.stop();
    this.ntfySubscribers.clear();
  }
}

export function createChannelsModule(
  db: Database,
  exposure?: ExposureTracker,
  outbound?: ChannelOutboundFn,
  options?: {
    readonly secretResolver?: ((key: string) => string | undefined) | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly onInboundMessage?: ((msg: ChannelInboundMessage) => Promise<void> | void) | undefined;
    readonly onPaymentReplyOffer?: ((replyText: string) => Promise<{ readonly handled: boolean }> | { readonly handled: boolean }) | undefined;
    readonly onHealthAlert?: ((alert: ChannelHealthAnnouncement) => Promise<void> | void) | undefined;
    readonly onHomeAssistantTurn?: ((ctx: { readonly conversationId: string; readonly deviceId: string; readonly area?: string | undefined; readonly text: string; readonly authority: 'owner-typed' | 'untrusted-spoken' }) => Promise<string> | string) | undefined;
    readonly isHomeAssistantDevicePaired?: ((deviceId: string) => boolean) | undefined;
    readonly onReady?: ((manager: ChannelManager | null) => void) | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
  },
): GoodVibesModule {
  let manager: ChannelManager | null = null;
  const getManager = (): ChannelManager => {
    if (!manager) manager = new ChannelManager(db, exposure, outbound, options);
    return manager;
  };
  return defineModule({
    manifest: {
      id: 'mod-channels',
      name: 'Messaging Channels',
      version: '4.0.0-alpha.1',
      kind: 'channel',
      description: 'Telegram (durable offsets + delegated review + payment replies), Slack Socket Mode, Discord Gateway WS, WhatsApp, ntfy, Home Assistant chat, DLQ, and cross-channel health watcher',
      capabilities: [
        'channels.upsertProfile', 'channels.listProfiles', 'channels.receiveInbound', 'channels.pollTelegram',
        'channels.send', 'channels.dlq.list', 'channels.dlq.replay', 'channels.health.list',
        'channels.delegated.list', 'channels.delegated.resolve', 'channels.homeassistant.turn',
        'channels.slack.startSocket', 'channels.discord.startGateway', 'channels.ntfy.startSubscriber',
        'channels.whatsapp.ingestWebhook',
      ],
    },
    setup(ctx) {
      options?.onReady?.(getManager());
      ctx.registerRpc({
        method: 'channels.upsertProfile',
        riskClass: 'admin',
        description: 'Register or update a messaging channel profile',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          kind: z.enum(['telegram', 'slack', 'discord', 'whatsapp', 'ntfy', 'homeassistant', 'webhook']),
          label: z.string().trim().min(1),
          target: z.string().trim().min(1),
          enabled: z.boolean().optional(),
        }),
        handler: async (p) => getManager().upsertProfile(p),
      });
      ctx.registerRpc({
        method: 'channels.listProfiles',
        riskClass: 'read',
        description: 'List configured messaging channel profiles (with webhook/bot secrets masked)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ profiles: getManager().listProfiles() }),
      });
      ctx.registerRpc({
        method: 'channels.receiveInbound',
        riskClass: 'write',
        description: 'Ingest an inbound external channel message (marks session exposed)',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sender: z.string().trim().min(1),
          content: z.string().min(1),
          sessionId: z.string().trim().min(1),
          externalMessageId: z.string().optional(),
        }),
        handler: async (p) => getManager().receiveInbound(p),
      });
      ctx.registerRpc({
        method: 'channels.pollTelegram',
        riskClass: 'network',
        description: 'Poll Telegram Bot API for new inbound messages using durable SQLite offsets',
        inputSchema: z.object({
          channelId: z.string().min(1),
          sessionId: z.string().optional(),
          quarantineNonOwner: z.boolean().optional(),
        }),
        handler: async (p) => ({
          messages: await getManager().pollTelegramUpdates(p.channelId, p.sessionId, { quarantineNonOwner: p.quarantineNonOwner }),
        }),
      });
      ctx.registerRpc({
        method: 'channels.send',
        riskClass: 'network',
        description: 'Send a message through an enabled channel profile (auto-DLQs & tracks health on failure)',
        inputSchema: z.object({ channelId: z.string().min(1), text: z.string().min(1) }),
        handler: async (p) => getManager().send(p.channelId, p.text),
      });
      ctx.registerRpc({
        method: 'channels.dlq.list',
        riskClass: 'read',
        description: 'List dead-lettered failed outbound channel messages',
        inputSchema: z.object({ status: z.enum(['queued', 'replayed', 'discarded']).optional() }).optional(),
        handler: async (p) => ({ items: getManager().dlq.list(p?.status) }),
      });
      ctx.registerRpc({
        method: 'channels.dlq.replay',
        riskClass: 'network',
        description: 'Replay a dead-lettered channel message (requires toCurrent: true if target changed)',
        inputSchema: z.object({ id: z.string().min(1), toCurrent: z.boolean().optional() }),
        handler: async (p) => getManager().replayDeadLetter(p.id, { toCurrent: p.toCurrent }),
      });
      ctx.registerRpc({
        method: 'channels.health.list',
        riskClass: 'read',
        description: 'Inspect per-channel health status and consecutive failure counters',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ health: getManager().health.listAll() }),
      });
      ctx.registerRpc({
        method: 'channels.delegated.list',
        riskClass: 'read',
        description: 'List quarantined third-party delegated Telegram messages awaiting owner review',
        inputSchema: z.object({ state: z.enum(['pending', 'approved', 'denied']).optional() }).optional(),
        handler: async (p) => ({ reviews: getManager().delegatedReviews.list(p?.state) }),
      });
      ctx.registerRpc({
        method: 'channels.delegated.resolve',
        riskClass: 'admin',
        description: 'Approve or deny a quarantined third-party Telegram message',
        inputSchema: z.object({ id: z.string().min(1), decision: z.enum(['approved', 'denied']) }),
        handler: async (p) => getManager().delegatedReviews.resolve(p.id, p.decision),
      });
      ctx.registerRpc({
        method: 'channels.homeassistant.turn',
        riskClass: 'write',
        description: 'Handle a Home Assistant Assist/chat turn with server-enforced typed vs spoken authority separation',
        inputSchema: z.object({
          conversationId: z.string().optional(),
          messageId: z.string().optional(),
          deviceId: z.string().min(1),
          area: z.string().optional(),
          text: z.string().min(1),
          inputMode: z.enum(['typed', 'spoken']),
        }),
        handler: async (p) => getManager().haChat.handleTurn({
          ...p,
          inputMode: p.inputMode as HomeAssistantInputMode,
          isPairedOwner: options?.isHomeAssistantDevicePaired?.(p.deviceId) ?? false,
        }),
      });
      ctx.registerRpc({
        method: 'channels.slack.startSocket',
        riskClass: 'network',
        description: 'Start Slack Socket Mode listener for a configured Slack channel',
        inputSchema: z.object({ channelId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => { await getManager().startSlackSocketMode(p.channelId, p.sessionId); return { started: true }; },
      });
      ctx.registerRpc({
        method: 'channels.discord.startGateway',
        riskClass: 'network',
        description: 'Start Discord Gateway v10 WebSocket listener for a configured Discord channel',
        inputSchema: z.object({ channelId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => { await getManager().startDiscordGateway(p.channelId, p.sessionId); return { started: true }; },
      });
      ctx.registerRpc({
        method: 'channels.ntfy.startSubscriber',
        riskClass: 'network',
        description: 'Start ntfy NDJSON stream subscriber for a configured ntfy channel',
        inputSchema: z.object({ channelId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => { await getManager().startNtfySubscriber(p.channelId, p.sessionId); return { started: true }; },
      });
      ctx.registerRpc({
        method: 'channels.whatsapp.ingestWebhook',
        riskClass: 'write',
        description: 'Verify X-Hub-Signature-256 and ingest inbound WhatsApp Cloud API webhook payload',
        inputSchema: z.object({
          channelId: z.string().min(1),
          rawBody: z.string().min(1),
          signatureHeader: z.string().min(1),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => ({
          messages: getManager().ingestWhatsAppWebhook(p.channelId, p.rawBody, p.signatureHeader, p.sessionId),
        }),
      });
      ctx.registerTool?.({
        name: 'channel_send',
        description: 'Send a message through an enabled GoodVibes messaging channel (Slack, Discord, Telegram, WhatsApp, ntfy, Webhook).',
        riskClass: 'network',
        inputSchema: z.object({ channelId: z.string().min(1), text: z.string().min(1) }),
        activityLabel: (input) => `Sending message to channel ${(input as { channelId?: string }).channelId ?? ''}`,
        execute: async (input) => {
          const p = input as { channelId: string; text: string };
          const res = await getManager().send(p.channelId, p.text);
          return { output: res.delivered ? `Delivered to ${p.channelId}` : `Delivery to ${p.channelId} was not accepted`, isError: !res.delivered };
        },
      });
    },
    dispose() {
      options?.onReady?.(null);
      manager?.dispose();
      manager = null;
    },
  });
}
