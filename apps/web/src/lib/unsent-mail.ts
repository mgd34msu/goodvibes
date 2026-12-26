/** What was typed into mails that are neither sent nor discarded yet, as the browser keeps it. */
import type { UnsentMail } from '@goodvibes/client-runtime';
import { forgetText, hearWindows, keepText, keptText, storedIn, tellWindows } from './own-copies.ts';

const PREFIX = 'gv_unsent_mail:';

/** What this window holds, as it is stored. Also for browsers that store nothing: what is typed then stays as long as the page. */
const kept = new Map<string, string>();
/** What was changed here. Of the others the newest text is read each time. */
const typed = new Set<string>();

const storageKey = (hostId: string, id: string): string => `${PREFIX}${hostId}:${id}`;

function parse(stored: string): UnsentMail | undefined {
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

const textOf = (key: string): string => kept.get(key) ?? keptText(key) ?? '';

/** `id` is that of the answered mail or of the draft; a new mail has one of its own. */
export function unsentMail(hostId: string, id: string): UnsentMail | undefined {
  const key = storageKey(hostId, id);
  if (!typed.has(key)) kept.set(key, keptText(key) ?? '');
  return parse(textOf(key));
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

hearWindows(PREFIX, (key, done) => {
  if (textOf(key) !== done) return;
  drop(key);
  forgetText(key);
});

/** For a sign-out. */
export function forgetAllUnsentMails(): void {
  typed.clear();
  kept.clear();
  for (const id of storedIn(PREFIX)) forgetText(PREFIX + id);
}
