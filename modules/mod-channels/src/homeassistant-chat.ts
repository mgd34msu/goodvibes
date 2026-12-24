import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';

/**
 * Home Assistant conversation/chat runtime lifted from v3 `platform/channels/homeassistant-chat.ts`.
 *
 * What arrives from Home Assistant is the user, typed or spoken, so both may take turns in one
 * conversation. A conversation stays with the device that started it.
 */

export type HomeAssistantInputMode = 'typed' | 'spoken';

export interface HomeAssistantTurnInput {
  readonly conversationId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly deviceId: string;
  readonly area?: string | undefined;
  readonly text: string;
  readonly inputMode: HomeAssistantInputMode;
}

export interface HomeAssistantTurnResult {
  readonly conversationId: string;
  readonly deduplicated: boolean;
  readonly reply: string;
}

export interface HomeAssistantSessionEntry {
  readonly conversationId: string;
  readonly deviceId: string;
  readonly area?: string | undefined;
  readonly lastActiveAt: number;
  readonly turnCount: number;
}

const MAX_HA_SESSIONS = 500;
const MAX_HA_SEEN_MESSAGES = 2_000;
const MAX_HA_CONVERSATION_ID_LEN = 128;
const MAX_HA_TURN_TEXT_CHARS = 16_384;
const CORE_SESSION_ID_PREFIX_RE = /^(?:sess|session)[_:-]/i;

function normalizeHaConversationId(raw?: string): string {
  if (raw === undefined) {
    return `ha_${randomUUID().slice(0, 10)}`;
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error('Refused Home Assistant turn: conversationId contains control characters');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return `ha_${randomUUID().slice(0, 10)}`;
  }
  if (trimmed.length > MAX_HA_CONVERSATION_ID_LEN) {
    throw new Error(`Refused Home Assistant turn: conversationId exceeds maximum length (${MAX_HA_CONVERSATION_ID_LEN})`);
  }
  if (CORE_SESSION_ID_PREFIX_RE.test(trimmed)) {
    throw new Error('Refused Home Assistant turn: conversationId cannot reference a core session ID');
  }
  return trimmed.startsWith('ha_') || trimmed.startsWith('ha:')
    ? trimmed
    : `ha:${trimmed}`;
}

/** Drop entries older than `ttlMs`, then the oldest ones over `maxSize`. */
function pruneMap<T>(map: Map<string, T>, maxSize: number, ttlMs: number, nowMs: number, lastUsedAt: (value: T) => number): void {
  for (const [k, value] of map.entries()) {
    if (nowMs - lastUsedAt(value) > ttlMs) map.delete(k);
  }
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export class HomeAssistantChatRuntime {
  private readonly sessions = new Map<string, HomeAssistantSessionEntry>();
  private readonly seenMessages = new Map<string, number>();

  constructor(
    private readonly options?: {
      readonly sessionTtlMs?: number | undefined;
      readonly dedupTtlMs?: number | undefined;
      readonly getExtraSecrets?: (() => readonly string[]) | undefined;
      readonly onTurn?: ((ctx: {
        readonly conversationId: string;
        readonly deviceId: string;
        readonly area?: string | undefined;
        readonly text: string;
      }) => Promise<string> | string) | undefined;
    },
  ) {}

  private prune(nowMs: number): void {
    pruneMap(this.sessions, MAX_HA_SESSIONS, this.options?.sessionTtlMs ?? 30 * 60_000, nowMs, (s) => s.lastActiveAt);
    pruneMap(this.seenMessages, MAX_HA_SEEN_MESSAGES, this.options?.dedupTtlMs ?? 5 * 60_000, nowMs, (ts) => ts);
  }

  async handleTurn(input: HomeAssistantTurnInput, nowMs = Date.now()): Promise<HomeAssistantTurnResult> {
    this.prune(nowMs);
    const deviceId = input.deviceId.trim();
    if (!deviceId) {
      throw new Error('Home Assistant turn requires a non-empty deviceId');
    }
    const conversationId = normalizeHaConversationId(input.conversationId);
    const existing = this.sessions.get(conversationId);
    if (existing && existing.deviceId !== deviceId) {
      throw new Error(`Refused Home Assistant turn: conversation "${conversationId}" is bound to another device`);
    }

    const dedupKey = input.messageId ? `${deviceId}:${input.messageId}` : undefined;
    if (dedupKey) {
      if (this.seenMessages.has(dedupKey)) {
        return { conversationId, deduplicated: true, reply: '' };
      }
      this.seenMessages.set(dedupKey, nowMs);
    }

    const area = input.area ?? existing?.area;
    const safeText = redactLocalText(input.text.trim(), this.options?.getExtraSecrets?.()).slice(0, MAX_HA_TURN_TEXT_CHARS);
    // Refresh Map insertion order on active turns so size-cap eviction removes least-recently-used sessions.
    this.sessions.delete(conversationId);
    this.sessions.set(conversationId, {
      conversationId,
      deviceId,
      ...(area ? { area } : {}),
      lastActiveAt: nowMs,
      turnCount: (existing?.turnCount ?? 0) + 1,
    });
    this.prune(nowMs);

    let reply: string;
    try {
      reply = this.options?.onTurn
        ? await this.options.onTurn({
            conversationId,
            deviceId,
            ...(area ? { area } : {}),
            text: safeText,
          })
        : `Received: ${safeText}`;
    } catch (err) {
      if (dedupKey) this.seenMessages.delete(dedupKey);
      throw err;
    }

    return {
      conversationId,
      deduplicated: false,
      reply: redactLocalText(reply, this.options?.getExtraSecrets?.()).slice(0, MAX_HA_TURN_TEXT_CHARS),
    };
  }

  listSessions(): HomeAssistantSessionEntry[] {
    this.prune(Date.now());
    return [...this.sessions.values()];
  }
}
