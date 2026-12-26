import type { MessageRecord, SessionRecord } from '@goodvibes/contracts';
import { saysNoAnswer } from '@goodvibes/contracts/no-answer';
import { endedForSignIn } from '@goodvibes/contracts/programs';
import {
  safeGetSessionStorage,
  safeRemoveSessionStorage,
  safeSetSessionStorage,
} from './safe-browser.ts';

export const FAILURES_STORAGE_KEY = 'gv_last_failure_by_session';

export type TurnFailureCategory =
  | 'auth'
  | 'rate-limit'
  | 'context-length'
  | 'network'
  | 'model'
  | 'policy'
  | 'unknown';

export interface ClassifiedTurnFailure {
  readonly category: TurnFailureCategory;
  readonly title: string;
  readonly guidance: string;
  readonly rawDetail: string;
  readonly canRetry: boolean;
  readonly canSwitchModel: boolean;
  readonly canSignIn: boolean;
}

const MAX_CLASSIFY_CHARS = 8192;

export function classifyTurnFailure(rawError: string): ClassifiedTurnFailure {
  const text = rawError.trim() || 'No reason was given.';
  const lower = text.slice(0, MAX_CLASSIFY_CHARS).toLowerCase();

  if (lower.startsWith('your message is too large for')) {
    return {
      category: 'context-length',
      title: 'Message too large',
      guidance: text,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  if (endedForSignIn(text)) {
    return {
      category: 'auth',
      title: 'Sign-in needed',
      guidance: text,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: false,
      canSignIn: true,
    };
  }

  const connectionFailed: ClassifiedTurnFailure = {
    category: 'network',
    title: 'The model could not be reached',
    guidance: 'Check your connection, or whether the model on this computer is running, and try again.',
    rawDetail: text,
    canRetry: true,
    canSwitchModel: true,
    canSignIn: false,
  };
  // Before the words below, which may be in an address. What the other models said comes after the reason itself.
  if (saysNoAnswer(text.slice(0, MAX_CLASSIFY_CHARS).split(' (fallbacks failed: ')[0] ?? '')) return connectionFailed;

  if (
    /\b(401|403|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication|not logged in|oauth|token expired|missing\b[^\n]{0,80}api[_\s-]?key)\b/.test(lower)
  ) {
    return {
      category: 'auth',
      title: 'Sign-in needed',
      guidance: 'The API key or the sign-in for this model is missing or no longer valid.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: true,
    };
  }

  if (/\b(429|rate[_\s-]?limit|too many requests|quota|overloaded|capacity)\b/.test(lower)) {
    return {
      category: 'rate-limit',
      title: 'Limit reached',
      guidance: 'The provider takes no more requests for now. Wait a while and try again, or take another model.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  if (/\b(context[_\s-]?length|maximum context|too many tokens|prompt is too long|token limit)\b/.test(lower)) {
    return {
      category: 'context-length',
      title: 'The chat is too long for this model',
      guidance: 'Shorten the chat, or take a model that takes more at once, and try again.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  if (/\b(policy|denied|never-run|blocked|approval|tainted|exposure)\b/.test(lower)) {
    return {
      category: 'policy',
      title: 'Not allowed',
      guidance: 'If you want it done, change the permission level or the never-run list in Settings under Permissions.',
      rawDetail: text,
      canRetry: false,
      canSwitchModel: false,
      canSignIn: false,
    };
  }

  if (/\b(econnrefused|enotfound|etimedout|timeout|network|fetch failed|socket|disconnected|502|503|504)\b/.test(lower)) {
    return connectionFailed;
  }

  if (/\b(404|model not found|does not exist|unsupported model|invalid model)\b/.test(lower)) {
    return {
      category: 'model',
      title: 'The provider does not have this model',
      guidance: 'Take another model.',
      rawDetail: text,
      canRetry: false,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  return {
    category: 'unknown',
    title: 'The agent could not finish',
    guidance: 'The details say why. Try again, or take another model.',
    rawDetail: text,
    canRetry: true,
    canSwitchModel: true,
    canSignIn: false,
  };
}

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
