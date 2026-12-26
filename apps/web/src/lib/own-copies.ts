/**
 * What is written and not sent yet, as the browser keeps it: once for all windows, where the newest text stands, and once
 * for the window it was written in. A window opens with its own again, and takes away from the shared copy only what it
 * holds itself. So two windows on one chat or one form don't lose each other's words.
 */
import {
  alsoForgotten,
  safeGetLocalStorage,
  safeGetSessionStorage,
  safeRemoveLocalStorage,
  safeRemoveSessionStorage,
  safeSetLocalStorage,
  safeSetSessionStorage,
  storedIn,
} from './safe-browser.ts';

const OWN = 'own:';
/** Before the id of a session: the service that has it. */
export const SERVICE_PREFIX = 'gv_draft_for:';
const OF_SESSION = /^gv_(?:draft|sent|edited):/;
/** What is put back into the shared copy when another window drops its own there. What belongs to no chat yet goes on in the window that has it. */
const SHARED_AGAIN = /^gv_(?:draft:(?!new:)|sent:|edited:|form:|unsent_mail:)/;
const HAS_FIELDS = /^gv_(?:edited|form):/;

export type Fields = Readonly<Record<string, unknown>>;

/** What was written in this window. */
export const ownCopy = (key: string): string | null => safeGetSessionStorage(OWN + key);

export function setOwnCopy(key: string, text: string): void {
  if (text === '' || !safeSetSessionStorage(OWN + key, text)) safeRemoveSessionStorage(OWN + key);
}

export const keptText = (key: string): string | null => ownCopy(key) ?? safeGetLocalStorage(key);

/** @param was what this window held there until now */
export function keepText(key: string, now: string, was: string): void {
  setOwnCopy(key, now);
  if (now !== '' && safeSetLocalStorage(key, now)) return;
  // Nothing is left of what was kept before when it can't be written
  if (safeGetLocalStorage(key) === was) safeRemoveLocalStorage(key);
}

export function fieldsOf(stored: string | null): Fields {
  try {
    const fields: unknown = JSON.parse(stored ?? '{}');
    return fields !== null && typeof fields === 'object' ? (fields as Fields) : {};
  } catch {
    return {};
  }
}

const isEmpty = (value: unknown): boolean => value === undefined || value === '';
const textOf = (fields: Fields): string => (Object.values(fields).every(isEmpty) ? '' : JSON.stringify(fields));

/** As `keepText`, for several fields under one key. Those that this window doesn't change stay as another has written them. */
export function keepFields(key: string, now: Fields, was: Fields): void {
  setOwnCopy(key, textOf(now));
  const shared: Record<string, unknown> = { ...fieldsOf(safeGetLocalStorage(key)) };
  for (const name of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (now[name] === was[name]) continue;
    if (!isEmpty(now[name])) shared[name] = now[name];
    else if (JSON.stringify(shared[name]) === JSON.stringify(was[name])) delete shared[name];
  }
  const text = textOf(shared);
  if (text === '' || !safeSetLocalStorage(key, text)) safeRemoveLocalStorage(key);
}

export function forgetText(key: string): void {
  safeRemoveSessionStorage(OWN + key);
  safeRemoveLocalStorage(key);
}

function ownNames(): readonly string[] {
  try {
    return Object.keys(window.sessionStorage).filter((key) => key.startsWith(OWN)).map((key) => key.slice(OWN.length));
  } catch {
    // No storage, so nothing is kept in it.
    return [];
  }
}

/** What the names that begin with `prefix` go on with, in both copies. */
export const keptIn = (prefix: string): readonly string[] =>
  [...new Set([...storedIn(prefix), ...ownNames().filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))])];

const forgetOwn = (isForgotten: (key: string) => boolean): void => { for (const key of ownNames()) if (isForgotten(key)) setOwnCopy(key, ''); };
alsoForgotten(forgetOwn);

/** Holds something else each time after somebody has signed out, or a computer has removed this device. */
const FORGOTTEN = 'gv_forgotten';
const noteHeard = (): void => setOwnCopy(FORGOTTEN, safeGetLocalStorage(FORGOTTEN) ?? '');

/** To be called when something is forgotten. A window that is closed by now, and is opened again later, doesn't bring back its copies. */
export function voidClosedWindows(): void {
  safeSetLocalStorage(FORGOTTEN, String(Date.now()));
  noteHeard();
}

function checkOwn(): void {
  if ((ownCopy(FORGOTTEN) ?? '') !== (safeGetLocalStorage(FORGOTTEN) ?? '')) forgetOwn(() => true);
  noteHeard();
}
checkOwn();

interface Told {
  readonly key: string;
  readonly done: unknown;
}
const channel = typeof window === 'undefined' || typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('goodvibes-written');

/** Tells the other windows what is done with under `key`, as it was sent or discarded in this one. */
export function tellWindows(key: string, done?: unknown): void {
  channel?.postMessage({ key, done } satisfies Told);
}

/** @returns what ends it */
export function hearWindows(prefix: string, hear: (key: string, done: unknown) => void): () => void {
  const onMessage = ({ data }: MessageEvent<Told>): void => {
    if (data.key.startsWith(prefix)) hear(data.key, data.done);
  };
  channel?.addEventListener('message', onMessage);
  return () => channel?.removeEventListener('message', onMessage);
}

/** Puts what this window holds under `key` into the shared copy, where nothing stands now, with the service it is for. */
export function shareAgain(key: string): void {
  const own = SHARED_AGAIN.test(key) ? ownCopy(key) : null;
  if (own === null) return;
  safeSetLocalStorage(key, own);
  const note = key.replace(OF_SESSION, SERVICE_PREFIX);
  const service = ownCopy(note);
  if (note !== key && service !== null) safeSetLocalStorage(note, service);
}

if (channel) {
  window.addEventListener('storage', ({ key, newValue }) => {
    if (key === FORGOTTEN) return noteHeard();
    if (key === null) return;
    if (newValue === null) return shareAgain(key);
    const own = fieldsOf(HAS_FIELDS.test(key) ? ownCopy(key) : null);
    const shared = fieldsOf(newValue);
    if (Object.keys(own).some((name) => !(name in shared))) safeSetLocalStorage(key, textOf({ ...own, ...shared }));
  });
}

/** The copies of this window, for the one that takes its place when the desktop app is started again. */
export const ownCopies = (): string => JSON.stringify(Object.fromEntries(ownNames().map((key) => [key, ownCopy(key)])));

export function takeOwnCopies(copies: string): void {
  for (const [key, text] of Object.entries(fieldsOf(copies))) if (typeof text === 'string') setOwnCopy(key, text);
  checkOwn();
}
