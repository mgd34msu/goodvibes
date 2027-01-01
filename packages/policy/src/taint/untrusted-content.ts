import { randomUUID } from 'node:crypto';
import { firstChars } from '@goodvibes/contracts';

export interface RetainedTaintSource {
  readonly id: string;
  readonly surface: string;
  readonly origin: string;
  readonly text: string;
  readonly recordedAt: number;
}

const MAX_SOURCES_PER_SESSION = 64;
/** `fetch` gives back up to 128 KB of a page, which grows a little when secrets in it are replaced. */
const MAX_RETAINED_SOURCE_CHARS = 160 * 1024;

/**
 * What each session has read from outside, such as web pages, mails and the answers of MCP servers. It goes along when a
 * session moves to another machine. Older texts drop off past 64 for a session.
 * Ignores empty reads so reading nothing never falsely taints a session.
 */
export class UntrustedContentLedger {
  private readonly bySession = new Map<string, RetainedTaintSource[]>();
  private readonly incomplete = new Set<string>();

  /** True when any retained source was truncated past MAX_RETAINED_SOURCE_CHARS or evicted past MAX_SOURCES_PER_SESSION. */
  isIncomplete(sessionId: string): boolean {
    return this.incomplete.has(sessionId);
  }

  /** `isPartial` says that more was read than `text` holds, such as the inside of a picture. */
  recordRead(
    sessionId: string,
    surface: string,
    origin: string,
    text: string,
    options?: { readonly isPartial?: boolean | undefined },
  ): RetainedTaintSource | null {
    const trimmed = text.trim();
    if (options?.isPartial) this.incomplete.add(sessionId);
    if (!trimmed) return null;
    let bounded = trimmed;
    if (trimmed.length > MAX_RETAINED_SOURCE_CHARS) {
      bounded = firstChars(trimmed, MAX_RETAINED_SOURCE_CHARS);
      this.incomplete.add(sessionId);
    }
    const list = this.bySession.get(sessionId) ?? [];
    const entry: RetainedTaintSource = {
      id: randomUUID(),
      surface,
      origin,
      text: bounded,
      recordedAt: Date.now(),
    };
    list.push(entry);
    if (list.length > MAX_SOURCES_PER_SESSION) {
      list.splice(0, list.length - MAX_SOURCES_PER_SESSION);
      this.incomplete.add(sessionId);
    }
    this.bySession.set(sessionId, list);
    return entry;
  }

  getSources(sessionId: string): readonly RetainedTaintSource[] {
    return this.bySession.get(sessionId) ?? [];
  }

  hasSources(sessionId: string): boolean {
    return (this.bySession.get(sessionId)?.length ?? 0) > 0;
  }

  inherit(fromSessionId: string, toSessionId: string): void {
    const src = this.bySession.get(fromSessionId);
    if (src && src.length > 0) {
      const dst = this.bySession.get(toSessionId) ?? [];
      const existingIds = new Set(dst.map((e) => e.id));
      for (const item of src) {
        if (!existingIds.has(item.id)) dst.push(item);
      }
      if (dst.length > MAX_SOURCES_PER_SESSION) {
        dst.splice(0, dst.length - MAX_SOURCES_PER_SESSION);
        this.incomplete.add(toSessionId);
      }
      this.bySession.set(toSessionId, dst);
    }
    if (this.incomplete.has(fromSessionId)) this.incomplete.add(toSessionId);
  }

  clear(sessionId: string): void {
    this.bySession.delete(sessionId);
    this.incomplete.delete(sessionId);
  }
}
