import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafePublicHttpUrlResolved, isRestrictedHost, readBoundedJsonStrict } from '@goodvibes/sandbox';

export type ChannelKind = 'telegram' | 'slack' | 'discord' | 'webhook';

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
  const looksLikeUrl = kind === 'webhook' || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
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
  private telegramUpdateOffset = 0;

  constructor(
    private readonly db: Database,
    private readonly exposure?: ExposureTracker,
    private readonly outbound?: ChannelOutboundFn,
    private readonly options?: {
      readonly secretResolver?: ((key: string) => string | undefined) | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly onInboundMessage?: ((msg: ChannelInboundMessage) => Promise<void> | void) | undefined;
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
  }

  private lookupSecret(key: string): string | undefined {
    return this.options?.secretResolver?.(key)?.trim() || process.env[key]?.trim() || undefined;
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
   * and ALWAYS marks the target session as externally exposed.
   */
  receiveInbound(input: {
    readonly channelId: string;
    readonly sender: string;
    readonly content: string;
    readonly sessionId?: string | undefined;
  }): ChannelInboundMessage {
    const profile = this.getRawProfile(input.channelId);
    if (!profile) throw new Error(`Unknown channel profile: ${input.channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${input.channelId}" is disabled`);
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
  }

  /** Poll Telegram Bot API `getUpdates` for inbound messages and ingest them safely. */
  async pollTelegramUpdates(channelId: string, sessionId?: string): Promise<ChannelInboundMessage[]> {
    const profile = this.getRawProfile(channelId);
    if (!profile || profile.kind !== 'telegram') throw new Error(`Unknown telegram channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const rawToken = this.lookupSecret('TELEGRAM_BOT_TOKEN');
    if (!rawToken) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
    const token = assertValidTelegramToken(rawToken);
    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${this.telegramUpdateOffset}&limit=25`;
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
      if (typeof upd.update_id === 'number' && upd.update_id >= this.telegramUpdateOffset) {
        this.telegramUpdateOffset = upd.update_id + 1;
      }
      const msg = upd.message;
      if (!msg?.text) continue;
      if (profile.target && !profile.target.startsWith('http') && String(msg.chat?.id ?? '') !== profile.target) {
        continue;
      }
      const sender = msg.from?.username ?? msg.from?.first_name ?? String(msg.chat?.id ?? 'telegram-user');
      ingested.push(this.receiveInbound({ channelId, sender, content: msg.text, ...(sessionId ? { sessionId } : {}) }));
    }
    return ingested;
  }

  async send(channelId: string, text: string): Promise<{ readonly delivered: boolean }> {
    const profile = this.getRawProfile(channelId);
    if (!profile) throw new Error(`Unknown channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const safeText = redactLocalText(text);
    if (this.outbound) return this.outbound(profile, safeText);

    const fetchImpl = this.options?.fetchImpl ?? fetch;
    const isUrl = /^https?:\/\//i.test(profile.target);

    try {
      // Platform-native Bot API delivery when target is a chat/channel ID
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
        return { delivered: resp.ok };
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
        const data = (await readBoundedJsonStrict(resp, 64 * 1024, 'Slack API')) as { ok?: boolean };
        return { delivered: resp.ok && Boolean(data.ok) };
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
        return { delivered: resp.ok };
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
      return { delivered: resp.ok };
    } catch (err) {
      throw new Error(`Channel delivery failed: ${maskChannelTarget(err instanceof Error ? err.message : String(err))}`);
    }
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
      description: 'Telegram Bot API, Slack Bot/Webhook, Discord Bot/Webhook, and generic webhook channels with strict inbound taint exposure',
      capabilities: ['channels.upsertProfile', 'channels.listProfiles', 'channels.receiveInbound', 'channels.pollTelegram', 'channels.send'],
    },
    setup(ctx) {
      getManager();
      ctx.registerRpc({
        method: 'channels.upsertProfile',
        riskClass: 'admin',
        description: 'Register or update a messaging channel profile',
        inputSchema: z.object({
          id: z.string().trim().min(1).optional(),
          kind: z.enum(['telegram', 'slack', 'discord', 'webhook']),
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
        }),
        handler: async (p) => getManager().receiveInbound(p),
      });
      ctx.registerRpc({
        method: 'channels.pollTelegram',
        riskClass: 'network',
        description: 'Poll Telegram Bot API for new inbound messages on a configured Telegram channel',
        inputSchema: z.object({ channelId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => ({ messages: await getManager().pollTelegramUpdates(p.channelId, p.sessionId) }),
      });
      ctx.registerRpc({
        method: 'channels.send',
        riskClass: 'network',
        description: 'Send a message through an enabled channel profile',
        inputSchema: z.object({ channelId: z.string().min(1), text: z.string().min(1) }),
        handler: async (p) => getManager().send(p.channelId, p.text),
      });
      ctx.registerTool?.({
        name: 'channel_send',
        description: 'Send a message through an enabled GoodVibes messaging channel (Slack, Discord, Telegram, Webhook).',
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
  });
}
