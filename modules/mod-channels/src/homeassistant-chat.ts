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
  readonly area?: string | undefined;
  readonly lastActiveAt: number;
  readonly turnCount: number;
}

const MAX_HA_SESSIONS = 500;
const MAX_HA_SEEN_MESSAGES = 2_000;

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
        readonly authority: HomeAssistantAuthority;
      }) => Promise<string> | string) | undefined;
    },
  ) {}

  resolveAuthority(inputMode: HomeAssistantInputMode, isPairedOwner = false): HomeAssistantAuthority {
    // Hard security invariant: spoken voice satellites NEVER carry owner authority
    if (inputMode === 'spoken') return 'untrusted-spoken';
    return isPairedOwner ? 'owner-typed' : 'untrusted-spoken';
  }

  private prune(nowMs: number): void {
    const sessTtl = this.options?.sessionTtlMs ?? 30 * 60_000;
    const dedupTtl = this.options?.dedupTtlMs ?? 5 * 60_000;
    for (const [k, s] of this.sessions.entries()) {
      if (nowMs - s.lastActiveAt > sessTtl) this.sessions.delete(k);
    }
    while (this.sessions.size > MAX_HA_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    for (const [k, ts] of this.seenMessages.entries()) {
      if (nowMs - ts > dedupTtl) this.seenMessages.delete(k);
    }
    while (this.seenMessages.size > MAX_HA_SEEN_MESSAGES) {
      const oldest = this.seenMessages.keys().next().value;
      if (oldest === undefined) break;
      this.seenMessages.delete(oldest);
    }
  }

  async handleTurn(input: HomeAssistantTurnInput, nowMs = Date.now()): Promise<HomeAssistantTurnResult> {
    this.prune(nowMs);
    const authority = this.resolveAuthority(input.inputMode, input.isPairedOwner);
    const existing = input.conversationId ? this.sessions.get(input.conversationId) : undefined;
    const conversationId = existing?.conversationId ?? (input.conversationId?.trim() || `ha_${randomUUID().slice(0, 10)}`);

    const dedupKey = input.messageId ? `${input.deviceId}:${input.messageId}` : undefined;
    if (dedupKey) {
      if (this.seenMessages.has(dedupKey)) {
        return { conversationId, authority, deduplicated: true, reply: '' };
      }
      this.seenMessages.set(dedupKey, nowMs);
    }

    const safeText = redactLocalText(input.text.trim(), this.options?.getExtraSecrets?.());
    this.sessions.set(conversationId, {
      conversationId,
      deviceId: input.deviceId,
      ...(input.area ? { area: input.area } : {}),
      lastActiveAt: nowMs,
      turnCount: (existing?.turnCount ?? 0) + 1,
    });

    let reply: string;
    try {
      reply = this.options?.onTurn
        ? await this.options.onTurn({
            conversationId,
            deviceId: input.deviceId,
            ...(input.area ? { area: input.area } : {}),
            text: safeText,
            authority,
          })
        : `Received (${authority}): ${safeText}`;
    } catch (err) {
      if (dedupKey) this.seenMessages.delete(dedupKey);
      throw err;
    }

    return {
      conversationId,
      authority,
      deduplicated: false,
      reply: redactLocalText(reply, this.options?.getExtraSecrets?.()),
    };
  }

  listSessions(): HomeAssistantSessionEntry[] {
    this.prune(Date.now());
    return [...this.sessions.values()];
  }
}
