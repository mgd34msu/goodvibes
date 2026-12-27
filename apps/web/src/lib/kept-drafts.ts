/**
 * Where the browser keeps what was written and isn't sent yet, and how it is forgotten. Signing out has to do that at
 * once, so it is here from the start. All else about it is in `drafts.ts`, which comes with the chat.
 */
import { isOfService, type GoodVibesClient } from '@goodvibes/client-runtime';
import { shareText } from './large-texts.ts';
import { forgetAside, keptIn, keptText, ownCopy, SERVICE_PREFIX, setOwnCopy, shareAgain } from './own-copies.ts';
import { forgetStored, safeGetLocalStorage, withBrowserStore } from './safe-browser.ts';

export const TEXT_PREFIX = 'gv_draft:';
export const SENT_PREFIX = 'gv_sent:';
export const EDITED_PREFIX = 'gv_edited:';
/** Which files the browser was given to keep and has not kept yet. In the copy of a window: which of the kept ones are its own. */
export const FILES_PREFIX = 'gv_draft_files:';
/** Begins the key of what is typed while there is no session yet. The computer comes after it. */
export const BEFORE_SESSION = 'new:';
const PREFIXES = [TEXT_PREFIX, SENT_PREFIX, EDITED_PREFIX, SERVICE_PREFIX, FILES_PREFIX];

/** Runs one request on the kept files. Undefined where the browser keeps none. */
export function withFiles<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return withBrowserStore('goodvibes-drafts', 'files', mode, run);
}

/**
 * Resolves once every file is kept that a window of this app has in a message, or can't be. The browser writes them one after
 * the other, and a large one takes a while.
 */
export const untilFilesAreKept = (): Promise<unknown> => withFiles('readwrite', (store) => store.count());

interface KeptFile {
  readonly id: string;
}
/** The ids of the kept files that belong to what is written in this window. Undefined when nothing is. */
export const ownFilesOf = (key: string): readonly string[] | undefined => JSON.parse(ownCopy(FILES_PREFIX + key) ?? 'null') ?? undefined;

/** The files of all windows are kept together, so a window only puts its own there and takes them away. False when that failed. */
export async function changeKeptFiles(key: string, stays: (file: KeptFile) => boolean, files: readonly KeptFile[] = []): Promise<boolean> {
  return await withFiles('readwrite', (store) => {
    const reading = store.get(key) as IDBRequest<readonly KeptFile[] | undefined>;
    reading.onsuccess = () => {
      const kept = (reading.result ?? []).filter(stays);
      const now = [...kept, ...files.filter(({ id }) => !kept.some((one) => one.id === id))];
      if (now.length > 0) store.put(now, key);
      else store.delete(key);
    };
    return store.count();
  }) !== undefined;
}

/** The service whose session something was written in, if that is known: in this window, and in the newest of what is kept for all. */
export const serviceOf = (sessionId: string): string | undefined => keptText(SERVICE_PREFIX + sessionId) ?? undefined;
export const sharedServiceOf = (sessionId: string): string | undefined => safeGetLocalStorage(SERVICE_PREFIX + sessionId) ?? undefined;

type Forget = (sessionId?: string, serviceId?: string) => void;
const forgetters: Forget[] = [];
/** Has `forget` called for what the page itself still holds: of a session, else of a service, else of all of them. */
export function alsoForget(forget: Forget): void {
  forgetters.push(forget);
}
const forgetShown: Forget = (...of) => forgetters.forEach((forget) => forget(...of));

/** Two windows can have the same session open on two computers, after a backup. So what this window holds is looked at for itself. */
function forgetIts(sessionId: string, isIts: (service: string | undefined) => boolean): void {
  const isOwn = isIts(serviceOf(sessionId));
  const isShared = isIts(sharedServiceOf(sessionId));
  if (!isOwn && !isShared) return;
  const own = ownFilesOf(sessionId) ?? [];
  void changeKeptFiles(sessionId, ({ id }) => !(own.includes(id) ? isOwn : isShared));
  const names = PREFIXES.map((prefix) => prefix + sessionId);
  for (const name of names) forgetAside(name, isIts);
  if (isShared) for (const name of names) void shareText(name, '');
  for (const name of names) {
    if (isOwn) setOwnCopy(name, '');
    else shareAgain(name);
  }
  if (isOwn) forgetShown(sessionId);
}

/** The service says that this session is deleted. `hasOthers` is for drafts that nobody knows the service of. */
export function forgetDeletedDraft(client: Pick<GoodVibesClient, 'getState'>, sessionId: string, hasOthers: boolean): void {
  forgetIts(sessionId, (service) => isOfService(client.getState().serviceId, { service }, hasOthers));
}

/** This service has removed this device. */
export async function forgetDraftsOf(environmentId: string, serviceId: string, hasOthers: boolean): Promise<void> {
  forgetShown(undefined, serviceId);
  const withFile = await withFiles('readonly', (store) => store.getAllKeys()) ?? [];
  for (const key of new Set([...PREFIXES.flatMap(keptIn), ...withFile.map(String)])) {
    forgetIts(key, (service) => key === BEFORE_SESSION + environmentId || isOfService(serviceId, { service }, hasOthers));
  }
}

let signedOutAt = -Infinity;
/** Whether somebody has signed out since `time`. What was under way then isn't kept any more. */
export const hasSignedOutSince = (time: number): boolean => signedOutAt > time;

/** For a sign-out. */
export function forgetAllDrafts(): void {
  signedOutAt = performance.now();
  for (const prefix of PREFIXES) forgetStored(prefix);
  void withFiles('readwrite', (store) => store.clear());
  forgetShown();
}
