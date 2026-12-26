import { safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

/** What was typed into a mail that is neither sent nor discarded yet. */
export interface UnsentMail {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  /** The sender that was chosen; missing while it is the usual one. */
  readonly from?: string | undefined;
  /** The mail it answers. */
  readonly answers?: { readonly id: string; readonly subject: string } | undefined;
}

const PREFIX = 'gv_unsent_mail:';

/** For browsers that store nothing: what is typed then stays as long as the page. */
const kept = new Map<string, UnsentMail>();

const storageKey = (hostId: string, id: string): string => `${PREFIX}${hostId}:${id}`;

function parse(stored: string | null): UnsentMail | undefined {
  if (!stored) return undefined;
  try {
    const { to, subject, body, from, answers } = JSON.parse(stored) as Partial<UnsentMail>;
    if (typeof to !== 'string' || typeof subject !== 'string' || typeof body !== 'string') return undefined;
    return { to, subject, body, ...(from === undefined ? {} : { from }), ...(answers ? { answers } : {}) };
  } catch {
    return undefined;
  }
}

/** `id` is that of the answered mail or of the draft; a new mail has one of its own. */
export function unsentMail(hostId: string, id: string): UnsentMail | undefined {
  const key = storageKey(hostId, id);
  return kept.get(key) ?? parse(safeGetLocalStorage(key));
}

export function keepUnsentMail(hostId: string, id: string, mail: UnsentMail): void {
  const key = storageKey(hostId, id);
  kept.set(key, mail);
  safeSetLocalStorage(key, JSON.stringify(mail));
}

export function forgetUnsentMail(hostId: string, id: string): void {
  const key = storageKey(hostId, id);
  kept.delete(key);
  safeRemoveLocalStorage(key);
}

/** For a sign-out. */
export function forgetAllUnsentMails(): void {
  kept.clear();
  try {
    for (const key of Object.keys(window.localStorage)) if (key.startsWith(PREFIX)) safeRemoveLocalStorage(key);
  } catch {
    // No storage, so nothing is kept in it.
  }
}
