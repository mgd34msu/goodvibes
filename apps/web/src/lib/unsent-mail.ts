/** What was typed into mails that are neither sent nor discarded yet, as the browser keeps it for all its tabs. */
import type { UnsentMail } from '@goodvibes/client-runtime';
import { storedIn } from './kept-drafts.ts';
import { safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

const PREFIX = 'gv_unsent_mail:';

interface OnThisPage {
  readonly mail: UnsentMail;
  /** What this page has last read or written in the storage of the browser. */
  readonly stored: string | undefined;
  /** False where the browser didn't store it. What is typed then stays as long as the page. */
  readonly isStored: boolean;
}

const onThisPage = new Map<string, OnThisPage>();

const storageKey = (hostId: string, id: string): string => `${PREFIX}${hostId}:${id}`;

function parse(stored: string | null): UnsentMail | undefined {
  if (!stored) return undefined;
  try {
    const mail = JSON.parse(stored) as UnsentMail;
    return typeof mail.to === 'string' && typeof mail.subject === 'string' && typeof mail.body === 'string' ? mail : undefined;
  } catch {
    return undefined;
  }
}

/** `id` is that of the answered mail or of the draft; a new mail has one of its own. */
export function unsentMail(hostId: string, id: string): UnsentMail | undefined {
  const key = storageKey(hostId, id);
  const stored = safeGetLocalStorage(key);
  const own = onThisPage.get(key);
  if (own && (stored !== null || !own.isStored)) return own.mail;
  // Without it in the storage, another tab has sent, saved or discarded it
  onThisPage.delete(key);
  const mail = parse(stored);
  if (stored && mail) onThisPage.set(key, { mail, stored, isStored: true });
  return mail;
}

export function keepUnsentMail(hostId: string, id: string, mail: UnsentMail): void {
  const key = storageKey(hostId, id);
  const text = JSON.stringify(mail);
  const isStored = safeSetLocalStorage(key, text);
  onThisPage.set(key, { mail, stored: isStored ? text : onThisPage.get(key)?.stored, isStored });
}

/** What another tab has typed there in the meantime stays. */
export function forgetUnsentMail(hostId: string, id: string): void {
  const key = storageKey(hostId, id);
  if (safeGetLocalStorage(key) === onThisPage.get(key)?.stored) safeRemoveLocalStorage(key);
  onThisPage.delete(key);
}

/** The ids of those that this page has, and with `isAll` of those that other tabs have, or had before they were closed. */
export function unsentMailIds(hostId: string, isAll: boolean): readonly string[] {
  const prefix = storageKey(hostId, '');
  if (isAll) for (const id of storedIn(prefix)) unsentMail(hostId, id);
  return [...onThisPage.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

/** For a sign-out. */
export function forgetAllUnsentMails(): void {
  onThisPage.clear();
  for (const id of storedIn(PREFIX)) safeRemoveLocalStorage(`${PREFIX}${id}`);
}
