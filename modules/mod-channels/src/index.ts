import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { ExposureTracker } from '@goodvibes/policy-jev';
import { redactLocalText } from '@goodvibes/redaction';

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
const RESTRICTED_WEBHOOK_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  '0.0.0.0',
  '100.100.100.200',
]);
const IP_LITERAL_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f]*:[0-9a-f:]+\]?)$/i;

function isPrivateOrMetadataHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || RESTRICTED_WEBHOOK_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const a = Number.parseInt(m[1]!, 10);
    const b = Number.parseInt(m[2]!, 10);
    const c = Number.parseInt(m[3]!, 10);
    return (
      a === 0
      || a === 10
      || a === 127
      || a >= 224
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && c === 0)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (host.includes(':')) {
    return (
      host === '::'
      || host === '::1'
      || host.startsWith('::ffff:')
      || host.startsWith('64:ff9b:')
      || host.startsWith('2002:')
      || host.startsWith('100::')
      || /^2001:0?(:|$)/i.test(host)
      || host.startsWith('fc')
      || host.startsWith('fd')
      || /^fe[89a-f][0-9a-f]:/i.test(host)
      || host.startsWith('ff')
      || host.includes(':5efe:')
      || host.includes('a9fe:')
      || host.includes('6464:64c8')
      || host.includes('169.254.')
      || /^::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?$/i.test(host)
    );
  }
  return false;
}

function maskChannelTarget(target: string): string {
  return redactLocalText(target)
    .replace(/(https?:\/\/hooks\.slack\.com\/services\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]')
    .replace(/(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s]+/gi, '$1[REDACTED_WEBHOOK]')
    .replace(/(\/bot|\bbot)\d{6,}:[A-Za-z0-9_-]{20,}/gi, '$1[REDACTED_BOT_TOKEN]')
    .replace(/(?<![A-Za-z0-9])\d{6,}:[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, '[REDACTED_BOT_TOKEN]');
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
    if (isPrivateOrMetadataHost(parsed.hostname)) {
      throw new Error(`Blocked restricted channel host: ${parsed.hostname}`);
    }
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  }
  return trimmed;
}

export class ChannelManager {
  constructor(
    private readonly db: Database,
    private readonly exposure?: ExposureTracker,
    private readonly outbound?: ChannelOutboundFn,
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
    }
    return {
      id,
      channelId: profile.id,
      sender,
      content,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      receivedAt,
    };
  }

  async send(channelId: string, text: string): Promise<{ readonly delivered: boolean }> {
    const profile = this.getRawProfile(channelId);
    if (!profile) throw new Error(`Unknown channel profile: ${channelId}`);
    if (!profile.enabled) throw new Error(`Channel "${channelId}" is disabled`);
    const safeText = redactLocalText(text);
    if (this.outbound) return this.outbound(profile, safeText);

    // Real SSRF-safe (including DNS-resolution check) outbound HTTP delivery
    if (profile.kind === 'webhook' || profile.kind === 'slack' || profile.kind === 'discord' || profile.kind === 'telegram') {
      try {
        const parsed = new URL(profile.target);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('Channel target must be an HTTP/HTTPS URL for live delivery');
        }
        if (isPrivateOrMetadataHost(parsed.hostname)) {
          throw new Error(`Blocked restricted outbound channel host: ${parsed.hostname}`);
        }
        parsed.username = '';
        parsed.password = '';
        const host = parsed.hostname.replace(/^\[|\]$/g, '');
        if (!IP_LITERAL_RE.test(host)) {
          const resolved = await dnsLookup(host, { all: true });
          for (const rec of resolved) {
            if (isPrivateOrMetadataHost(rec.address)) {
              throw new Error(`Blocked outbound channel host "${host}" resolving to restricted IP ${rec.address}`);
            }
          }
        }
        const payload =
          profile.kind === 'discord'
            ? { content: safeText }
            : profile.kind === 'telegram'
              ? { text: safeText }
              : { text: safeText };
        const resp = await fetch(parsed.toString(), {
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
    return { delivered: false };
  }
}

export function createChannelsModule(db: Database, exposure?: ExposureTracker, outbound?: ChannelOutboundFn): GoodVibesModule {
  let manager: ChannelManager | null = null;
  const getManager = (): ChannelManager => {
    if (!manager) manager = new ChannelManager(db, exposure, outbound);
    return manager;
  };
  return defineModule({
    manifest: {
      id: 'mod-channels',
      name: 'Messaging Channels',
      version: '4.0.0-alpha.1',
      kind: 'channel',
      description: 'Telegram, Slack, Discord, and webhook channel profiles with strict inbound taint exposure',
      capabilities: ['channels.upsertProfile', 'channels.listProfiles', 'channels.receiveInbound', 'channels.send'],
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
