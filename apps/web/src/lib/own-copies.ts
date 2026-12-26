/**
 * What is written and not sent yet, as the browser keeps it: once for all windows, where the newest text stands, and once
 * for the window it was written in. A window opens with its own again, and takes away from the shared copy only what it
 * holds itself. So two windows on one chat or one form don't lose each other's words.
 */
import {
  safeGetLocalStorage,
  safeGetSessionStorage,
  safeRemoveLocalStorage,
  safeRemoveSessionStorage,
  safeSetLocalStorage,
  safeSetSessionStorage,
} from './safe-browser.ts';

const OWN = 'own:';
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

function namesIn(storage: () => Storage, prefix: string): readonly string[] {
  try {
    return Object.keys(storage()).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
  } catch {
    // No storage, so nothing is kept in it.
    return [];
  }
}

/** What the names that begin with `prefix` go on with. */
export const storedIn = (prefix: string): readonly string[] =>
  [...new Set([...namesIn(() => window.localStorage, prefix), ...namesIn(() => window.sessionStorage, OWN + prefix)])];

interface Told {
  readonly key: string;
  readonly done: unknown;
}
const channel = typeof window === 'undefined' || typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('goodvibes-written');

/** Tells the other windows what is done with under `key`, as it was sent or discarded in this one. */
export function tellWindows(key: string, done?: unknown): void {
  channel?.postMessage({ key, done } satisfies Told);
}

export function hearWindows(prefix: string, hear: (key: string, done: unknown) => void): void {
  channel?.addEventListener('message', ({ data }: MessageEvent<Told>) => {
    if (data.key.startsWith(prefix)) hear(data.key, data.done);
  });
}

if (channel) {
  window.addEventListener('storage', ({ key, newValue }) => {
    const own = key && SHARED_AGAIN.test(key) ? ownCopy(key) : null;
    if (key === null || own === null) return;
    if (newValue === null) {
      safeSetLocalStorage(key, own);
    } else if (HAS_FIELDS.test(key)) {
      const text = textOf({ ...fieldsOf(own), ...fieldsOf(newValue) });
      if (text !== newValue && Object.keys(fieldsOf(own)).some((name) => !(name in fieldsOf(newValue)))) safeSetLocalStorage(key, text);
    }
  });
}

/** The copies of this window, for the one that takes its place when the desktop app is started again. */
export const ownCopies = (): string => JSON.stringify(Object.fromEntries(namesIn(() => window.sessionStorage, OWN).map((key) => [key, ownCopy(key)])));

export function takeOwnCopies(copies: string): void {
  for (const [key, text] of Object.entries(fieldsOf(copies))) if (typeof text === 'string') setOwnCopy(key, text);
}
