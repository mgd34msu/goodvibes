import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';

/**
 * Home Assistant conversation/chat runtime lifted from v3 `platform/channels/homeassistant-chat.ts`.
 *
 * CRITICAL SECURITY BOUNDARY:
 * - `inputMode: 'typed'` (explicit dashboard/mobile text from paired user) may carry owner authority if verified.
 * - `inputMode: 'spoken'` (Assist voice satellite / smart speaker microphone) NEVER carries owner authority
 *   (ambient room audio, TV playback, or guests can trigger wake words). Spoken turns are strictly tagged
 *   `authority: 'untrusted-spoken'` so privileged actions (payments, shell exec, admin RPCs) are gated/denied.
 */

export type HomeAssistantInputMode = 'typed' | 'spoken';
export type HomeAssistantAuthority = 'owner-typed' | 'untrusted-spoken';

export interface HomeAssistantTurnInput {
  readonly conversationId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly deviceId: string;
  readonly area?: string | undefined;
  readonly text: string;
  readonly inputMode: HomeAssistantInputMode;
  readonly isPairedOwner?: boolean | undefined;
}

export interface HomeAssistantTurnResult {
  readonly conversationId: string;
  readonly authority: HomeAssistantAuthority;
  readonly deduplicated: boolean;
  readonly reply: string;
}

export interface HomeAssistantSessionEntry {
  readonly conversationId: string;
  readonly deviceId: string;
  readonly ownerBound: boolean;
  readonly area?: string | undefined;
  readonly lastActiveAt: number;
  readonly turnCount: number;
}

const MAX_HA_OWNER_SESSIONS = 250;
const MAX_HA_UNTRUSTED_SESSIONS = 250;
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

export class HomeAssistantChatRuntime {
  // Partition owner-bound and untrusted pools so untrusted floods can NEVER evict
  // owner-bound sessions or poison/evict owner dedup entries.
  private readonly ownerSessions = new Map<string, HomeAssistantSessionEntry>();
  private readonly untrustedSessions = new Map<string, HomeAssistantSessionEntry>();
  private readonly ownerSeenMessages = new Map<string, number>();
  private readonly untrustedSeenMessages = new Map<string, number>();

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
        readonly authority: HomeAssistantAuthority;
      }) => Promise<string> | string) | undefined;
    },
  ) {}

  resolveAuthority(inputMode: HomeAssistantInputMode, isPairedOwner = false): HomeAssistantAuthority {
    // Hard security invariant: fail closed — ONLY explicitly 'typed' turns from a paired owner carry owner authority
    if (inputMode === 'typed' && isPairedOwner === true) return 'owner-typed';
    return 'untrusted-spoken';
  }

  private pruneSessionMap(map: Map<string, HomeAssistantSessionEntry>, maxSize: number, ttlMs: number, nowMs: number): void {
    for (const [k, s] of map.entries()) {
      if (nowMs - s.lastActiveAt > ttlMs) map.delete(k);
    }
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private pruneSeenMap(map: Map<string, number>, maxSize: number, ttlMs: number, nowMs: number): void {
    for (const [k, ts] of map.entries()) {
      if (nowMs - ts > ttlMs) map.delete(k);
    }
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private prune(nowMs: number): void {
    const sessTtl = this.options?.sessionTtlMs ?? 30 * 60_000;
    const dedupTtl = this.options?.dedupTtlMs ?? 5 * 60_000;
    this.pruneSessionMap(this.ownerSessions, MAX_HA_OWNER_SESSIONS, sessTtl, nowMs);
    this.pruneSessionMap(this.untrustedSessions, MAX_HA_UNTRUSTED_SESSIONS, sessTtl, nowMs);
    this.pruneSeenMap(this.ownerSeenMessages, MAX_HA_SEEN_MESSAGES, dedupTtl, nowMs);
    this.pruneSeenMap(this.untrustedSeenMessages, MAX_HA_SEEN_MESSAGES, dedupTtl, nowMs);
  }

  async handleTurn(input: HomeAssistantTurnInput, nowMs = Date.now()): Promise<HomeAssistantTurnResult> {
    this.prune(nowMs);
    const deviceId = input.deviceId.trim();
    if (!deviceId) {
      throw new Error('Home Assistant turn requires a non-empty deviceId');
    }
    const authority = this.resolveAuthority(input.inputMode, input.isPairedOwner);
    const isOwnerTurn = authority === 'owner-typed';
    const normalizedConversationId = normalizeHaConversationId(input.conversationId);
    const existingOwner = this.ownerSessions.get(normalizedConversationId);
    const existingUntrusted = this.untrustedSessions.get(normalizedConversationId);
    const existing = existingOwner ?? existingUntrusted;
    if (existing && existing.deviceId !== deviceId) {
      throw new Error(`Refused Home Assistant turn: conversation "${existing.conversationId}" is bound to another device`);
    }
    if (existingOwner && !isOwnerTurn) {
      throw new Error(`Refused Home Assistant turn: owner-bound conversation "${existingOwner.conversationId}" cannot accept untrusted turns`);
    }
    if (existingUntrusted && isOwnerTurn) {
      throw new Error(
        `Refused Home Assistant turn: untrusted conversation "${existingUntrusted.conversationId}" cannot be promoted to owner-typed authority`,
      );
    }
    const conversationId = existing?.conversationId ?? normalizedConversationId;

    const seenMap = isOwnerTurn ? this.ownerSeenMessages : this.untrustedSeenMessages;
    const dedupKey = input.messageId ? `${authority}:${deviceId}:${input.messageId}` : undefined;
    if (dedupKey) {
      if (seenMap.has(dedupKey)) {
        return { conversationId, authority, deduplicated: true, reply: '' };
      }
      seenMap.set(dedupKey, nowMs);
    }

    const area = input.area ?? (isOwnerTurn ? existingOwner?.area : existingUntrusted?.area);
    const safeText = redactLocalText(input.text.trim(), this.options?.getExtraSecrets?.()).slice(0, MAX_HA_TURN_TEXT_CHARS);
    const ownerBound = isOwnerTurn;
    const targetMap = ownerBound ? this.ownerSessions : this.untrustedSessions;
    // Refresh Map insertion order on active turns so size-cap eviction removes least-recently-used sessions
    // strictly within the matching authority pool.
    targetMap.delete(conversationId);
    targetMap.set(conversationId, {
      conversationId,
      deviceId,
      ownerBound,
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
            authority,
          })
        : `Received (${authority}): ${safeText}`;
    } catch (err) {
      if (dedupKey) seenMap.delete(dedupKey);
      throw err;
    }

    return {
      conversationId,
      authority,
      deduplicated: false,
      reply: redactLocalText(reply, this.options?.getExtraSecrets?.()).slice(0, MAX_HA_TURN_TEXT_CHARS),
    };
  }

  listSessions(): HomeAssistantSessionEntry[] {
    this.prune(Date.now());
    return [...this.ownerSessions.values(), ...this.untrustedSessions.values()];
  }
}
