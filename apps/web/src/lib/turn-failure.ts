import type { MessageRecord, SessionRecord } from '@goodvibes/contracts';
import {
  safeGetSessionStorage,
  safeRemoveSessionStorage,
  safeSetSessionStorage,
} from './safe-browser.ts';

export const FAILURES_STORAGE_KEY = 'gv_last_failure_by_session';

export function loadPersistedTurnFailures(): Record<string, string> {
  const raw = safeGetSessionStorage(FAILURES_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function savePersistedTurnFailures(failures: Readonly<Record<string, string>>): void {
  const entries = Object.entries(failures);
  if (entries.length === 0) {
    safeRemoveSessionStorage(FAILURES_STORAGE_KEY);
    return;
  }
  safeSetSessionStorage(FAILURES_STORAGE_KEY, JSON.stringify(failures));
}

export function clearPersistedTurnFailures(): void {
  safeRemoveSessionStorage(FAILURES_STORAGE_KEY);
}

export function reconcileTurnFailures(params: {
  readonly failures: Readonly<Record<string, string>>;
  readonly sessions: readonly SessionRecord[];
  readonly messagesBySession: Readonly<Record<string, readonly MessageRecord[]>>;
  readonly sessionListAuthoritative: boolean;
}): { readonly next: Record<string, string>; readonly changed: boolean } {
  const { failures, sessions, messagesBySession, sessionListAuthoritative } = params;
  const sessionIds = new Set(sessions.map((s) => s.id));
  const next: Record<string, string> = {};
  let changed = false;

  for (const [sid, err] of Object.entries(failures)) {
    if (sessionListAuthoritative && !sessionIds.has(sid)) {
      changed = true;
      continue;
    }
    const msgs = messagesBySession[sid];
    const trailing = msgs && msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
    if (trailing?.role === 'assistant' && trailing.deliveryState === 'sent') {
      changed = true;
      continue;
    }
    next[sid] = err;
  }

  return { next, changed };
}

export interface FailedAssistantDisplay {
  readonly suppressBubble: boolean;
  readonly displayContent: string;
  readonly extractedError?: string | undefined;
}

const ERROR_SUFFIX_MARKER = '\n\n> **Error:** ';
const ERROR_BLOCKQUOTE_PREFIX = '> **Error:** ';
const ERROR_LINE_PREFIX = 'Error: ';

/**
 * Prepares a trailing failed assistant message for rendering alongside `TurnFailureRow`:
 * - Strips only the duplicate trailing `\n\n> **Error:** ...` suffix (or sole error stub)
 *   already displayed in `TurnFailureRow`.
 * - Suppresses the `<article>` ONLY when it has NO executed tool cards, NO thinking/reasoning,
 *   NO attachments, and NO non-error partial content.
 */
export function prepareFailedAssistantDisplay(params: {
  readonly message: MessageRecord;
  readonly thinkingText?: string | undefined;
  readonly liveFailure?: string | undefined;
}): FailedAssistantDisplay {
  const { message, thinkingText, liveFailure } = params;
  const raw = message.content;
  const trimmed = raw.trim();
  const live = liveFailure?.trim() || undefined;

  let displayContent = raw;
  let extractedError: string | undefined = live;

  const markerIdx = raw.lastIndexOf(ERROR_SUFFIX_MARKER);
  if (markerIdx >= 0) {
    displayContent = raw.slice(0, markerIdx).trimEnd();
    const afterMarker = raw.slice(markerIdx + ERROR_SUFFIX_MARKER.length).trim();
    extractedError = live ?? (afterMarker || undefined);
  } else if (trimmed.startsWith(ERROR_BLOCKQUOTE_PREFIX)) {
    displayContent = '';
    const afterPrefix = trimmed.slice(ERROR_BLOCKQUOTE_PREFIX.length).trim();
    extractedError = live ?? (afterPrefix || undefined);
  } else if (
    live
    && (trimmed === live
      || trimmed === `${ERROR_LINE_PREFIX}${live}`
      || trimmed === `${ERROR_BLOCKQUOTE_PREFIX}${live}`)
  ) {
    displayContent = '';
    extractedError = live;
  } else if (trimmed.startsWith(ERROR_LINE_PREFIX) && !live) {
    displayContent = '';
    const afterPrefix = trimmed.slice(ERROR_LINE_PREFIX.length).trim();
    extractedError = afterPrefix || undefined;
  } else if (!trimmed) {
    displayContent = '';
    extractedError = live;
  } else if (!extractedError) {
    extractedError = trimmed;
  }

  const hasTools = (message.tools?.length ?? 0) > 0;
  const hasThinking = Boolean(thinkingText && thinkingText.trim().length > 0);
  const hasAttachments = (message.attachments?.length ?? 0) > 0;
  const hasPartialContent = displayContent.trim().length > 0;
  const suppressBubble = !hasTools && !hasThinking && !hasAttachments && !hasPartialContent;

  return {
    suppressBubble,
    displayContent,
    ...(extractedError ? { extractedError } : {}),
  };
}
