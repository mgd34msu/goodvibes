/**
 * The storage in which a browser keeps what is typed takes about five million characters of all chats, forms and mails
 * together. What has no room there stands in the browser's database, which has room for as much as the disk, and `LARGE`
 * stands in its place. It is read before the page begins, so that it is there at once like all the rest.
 */
import { useSyncExternalStore } from 'react';
import {
  alsoForgotten, openBrowserStore, runOnStore, safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage, storedIn, withBrowserStore,
} from './safe-browser.ts';

declare global {
  interface Window {
    /** Whether something is still being written. The desktop app doesn't end before that. */
    goodvibesKeeps?: boolean;
  }
}

export const LARGE = '\u0001';
/** Before the name of what one window holds for itself. The others don't need it, and it always stands in the database. */
export const OF_WINDOW = 'gv_own:';

const DATABASE = 'goodvibes-texts';
const STORE = 'texts';
/** Stays open once there is something in it, so that the last words still get there when the page is closed right after them. */
let database: IDBDatabase | undefined;

/** What is in the database, by its name in the storage. */
const large = new Map<string, string>();
/** The names under which something has to be written into the database, or taken out of it. */
const due = new Set<string>();
let writing: Promise<void> | undefined;
/** The names of what the browser could keep nowhere. */
let unkept: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

interface Told {
  readonly key: string;
  readonly text: string;
}
const channel = typeof window === 'undefined' || typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('goodvibes-large');

const isLarge = (key: string): boolean => safeGetLocalStorage(key) === LARGE;

function noteUnkept(key: string, isUnkept: boolean): void {
  if (unkept.has(key) === isUnkept) return;
  unkept = new Set(isUnkept ? [...unkept, key] : [...unkept].filter((one) => one !== key));
  for (const listener of listeners) listener();
}

async function writeDue(): Promise<void> {
  const gone = [...due].filter((key) => !isLarge(key));
  const texts = [...due].flatMap((key): Told[] => {
    const text = isLarge(key) ? large.get(key) : undefined;
    return text === undefined ? [] : [{ key, text }];
  });
  due.clear();
  for (const told of texts) if (!told.key.startsWith(OF_WINDOW)) channel?.postMessage(told);
  const isKept = database !== undefined && await runOnStore(database, STORE, 'readwrite', (store) => {
    for (const key of gone) store.delete(key);
    for (const { key, text } of texts) store.put(text, key);
    const written = store.count();
    // It is kept then although the page may not be there any more to hear of it
    store.transaction.commit();
    return written;
  }) !== undefined;
  for (const { key } of texts) if (!due.has(key)) noteUnkept(key, !isKept);
  if (isKept) return;
  database?.close();
  database = undefined;
}

/** Writes the newest of each, one after the other, however fast somebody types. */
async function write(): Promise<void> {
  window.goodvibesKeeps = true;
  while (due.size > 0) {
    database ??= await openBrowserStore(DATABASE, STORE);
    await writeDue();
  }
  writing = undefined;
  window.goodvibesKeeps = false;
}

/** What stands in the copy for all windows. */
export function sharedText(key: string): string | null {
  const text = safeGetLocalStorage(key);
  return text === LARGE ? large.get(key) ?? null : text;
}

/**
 * Puts a text where all windows and the next page find it. Nothing stands there when it is empty, or can't be kept.
 * @returns whether that is done, or will be
 */
export function shareText(key: string, text: string): boolean | Promise<boolean> {
  const wasLarge = large.delete(key) || isLarge(key);
  const isIn = text !== '' && !key.startsWith(OF_WINDOW) && safeSetLocalStorage(key, text);
  const isNowLarge = text !== '' && !isIn && safeSetLocalStorage(key, LARGE);
  if (isNowLarge) large.set(key, text);
  else if (!isIn) safeRemoveLocalStorage(key);
  if (wasLarge || isNowLarge) {
    due.add(key);
    writing ??= write();
  }
  if (!isNowLarge) noteUnkept(key, text !== '' && !isIn);
  return isNowLarge ? writing!.then(() => !unkept.has(key)) : text === '' || isIn;
}

/** Resolves once all of it is kept. Undefined when it is. */
export const untilTextsAreKept = (): Promise<void> | undefined => writing;

/** Takes out of the database what a page left there that was closed right after it had taken the text away. */
export async function dropLeftOver(): Promise<void> {
  const keys = await withBrowserStore(DATABASE, STORE, 'readonly', (store) => store.getAllKeys()) ?? [];
  for (const key of keys.map(String)) if (!isLarge(key)) due.add(key);
  if (due.size > 0) writing ??= write();
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
/** Whether something that is typed is lost when the page is closed or loaded again. */
export const hasUnkept = (): boolean => unkept.size > 0;
const readUnkept = (): ReadonlySet<string> => unkept;
export const useUnkept = (): ReadonlySet<string> => useSyncExternalStore(subscribe, readUnkept, readUnkept);

alsoForgotten((isForgotten) => { for (const key of [...large.keys(), ...unkept]) if (isForgotten(key)) void shareText(key, ''); });

if (channel) {
  channel.addEventListener('message', ({ data: { key, text } }: MessageEvent<Told>) => {
    // What was typed here since is newer
    if (!due.has(key)) large.set(key, text);
  });
  window.addEventListener('storage', ({ key }) => {
    if (key !== null && !isLarge(key)) large.delete(key);
  });
  window.addEventListener('pagehide', () => {
    if (database && due.size > 0) void writeDue();
  });
}

const before = storedIn('').filter(isLarge);
if (before.length > 0) database = await openBrowserStore(DATABASE, STORE);
if (database) {
  await runOnStore(database, STORE, 'readonly', (store) => {
    for (const key of before) {
      const reading: IDBRequest<string | undefined> = store.get(key);
      reading.onsuccess = () => { if (reading.result !== undefined) large.set(key, reading.result); };
    }
    return store.count();
  });
}
