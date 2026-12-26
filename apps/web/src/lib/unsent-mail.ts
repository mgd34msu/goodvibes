/** What was typed into mails that are neither sent nor discarded yet, as the browser keeps it. */
import type { UnsentMail } from '@goodvibes/client-runtime';
import { MAILS } from './kept-names.ts';
import { alsoForgotten, safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

/** For browsers that store nothing: what is typed then stays as long as the page. */
const kept = new Map<string, UnsentMail>();

const storageKey = (hostId: string, id: string): string => `${MAILS}${hostId}:${id}`;

function parse(stored: string | null): UnsentMail | undefined {
  if (!stored) return undefined;
  try {
    const { to, subject, body, from, answers, draftId, files, takenOff } = JSON.parse(stored) as Partial<UnsentMail>;
    if (typeof to !== 'string' || typeof subject !== 'string' || typeof body !== 'string') return undefined;
    return {
      to, subject, body,
      ...(from === undefined ? {} : { from }), ...(answers ? { answers } : {}), ...(draftId ? { draftId } : {}),
      ...(files ? { files } : {}), ...(takenOff ? { takenOff } : {}),
    };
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

alsoForgotten((isForgotten) => {
  for (const key of kept.keys()) if (isForgotten(key)) kept.delete(key);
});
