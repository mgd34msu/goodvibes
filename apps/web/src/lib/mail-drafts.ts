/** What was typed into mails that are neither sent nor discarded yet, as the browser keeps it. */
import type { UnsentMail } from '@goodvibes/client-runtime';
import { keepText } from './draft-autosave.ts';
import { MAILS } from './storage-keys.ts';
import { hearWindows, keptIn, keptText, ownCopy, tellWindows } from './draft-copies.ts';
import { alsoForgotten } from './safe-browser.ts';

/** What this window holds, as it is stored. Also for browsers that store nothing: what is typed then stays as long as the page. */
const kept = new Map<string, string>();
/** What was changed here. Of the others the newest text is read each time. */
const typed = new Set<string>();

const storageKey = (hostId: string, id: string): string => `${MAILS}${hostId}:${id}`;

function parse(stored: string): UnsentMail | undefined {
  if (!stored) return undefined;
  try {
    const mail = JSON.parse(stored) as UnsentMail;
    return typeof mail.to === 'string' && typeof mail.subject === 'string' && typeof mail.body === 'string' ? mail : undefined;
  } catch {
    return undefined;
  }
}

const textOf = (key: string): string => kept.get(key) ?? keptText(key) ?? '';

/** `id` is that of the answered mail or of the draft; a new mail has one of its own. */
export function unsentMail(hostId: string, id: string): UnsentMail | undefined {
  const key = storageKey(hostId, id);
  if (!typed.has(key)) kept.set(key, keptText(key) ?? '');
  return parse(textOf(key));
}

/** The ids of the mails that were typed in this window, and with `isAll` of those of other windows too, also of closed ones. */
export function unsentMailIds(hostId: string, isAll: boolean): readonly string[] {
  const prefix = storageKey(hostId, '');
  const here = [...typed].flatMap((key) => (key.startsWith(prefix) ? [key.slice(prefix.length)] : []));
  return [...new Set([...here, ...keptIn(prefix).filter((id) => isAll || ownCopy(prefix + id) !== null)])];
}

export function keepUnsentMail(hostId: string, id: string, mail: UnsentMail): void {
  const key = storageKey(hostId, id);
  const was = textOf(key);
  const text = JSON.stringify(mail);
  typed.add(key);
  kept.set(key, text);
  keepText(key, text, was);
}

function drop(key: string): void {
  typed.delete(key);
  kept.delete(key);
}

/** It was sent, kept as a draft or discarded. */
export function forgetUnsentMail(hostId: string, id: string): void {
  const key = storageKey(hostId, id);
  const was = textOf(key);
  drop(key);
  keepText(key, '', was);
  tellWindows(key, was);
}

hearWindows(MAILS, (key, done) => {
  const was = textOf(key);
  if (was !== done) return;
  drop(key);
  // What stands there now can be the text of a third window
  keepText(key, '', was);
});

alsoForgotten((isForgotten) => {
  for (const key of kept.keys()) if (isForgotten(key)) drop(key);
});
