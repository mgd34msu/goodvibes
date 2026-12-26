/**
 * Where the browser keeps what was written and isn't sent yet, and how it is forgotten. Signing out has to do that at
 * once, so it is here from the start. All else about it is in `drafts.ts`, which comes with the chat.
 */
import { isOfService, type GoodVibesClient } from '@goodvibes/client-runtime';
import { forgetStored, safeGetLocalStorage, safeRemoveLocalStorage, storedIn, withBrowserStore } from './safe-browser.ts';

export const TEXT_PREFIX = 'gv_draft:';
export const SENT_PREFIX = 'gv_sent:';
export const EDITED_PREFIX = 'gv_edited:';
export const SERVICE_PREFIX = 'gv_draft_for:';
/** Which files the browser was given to keep and has not kept yet. */
export const FILES_PREFIX = 'gv_draft_files:';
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

/** The service whose session something was written in, if that is known. */
export const serviceOf = (sessionId: string): string | undefined => safeGetLocalStorage(SERVICE_PREFIX + sessionId) ?? undefined;

type Forget = (sessionId?: string, serviceId?: string) => void;
const forgetters: Forget[] = [];
/** Has `forget` called for what the page itself still holds: of a session, else of a service, else of all of them. */
export function alsoForget(forget: Forget): void {
  forgetters.push(forget);
}
const forgetShown: Forget = (...of) => forgetters.forEach((forget) => forget(...of));

export function forgetDraft(sessionId: string): void {
  for (const prefix of PREFIXES) safeRemoveLocalStorage(prefix + sessionId);
  void withFiles('readwrite', (store) => store.delete(sessionId));
  forgetShown(sessionId);
}

/** The service says that this session is deleted. `hasOthers` is for drafts that nobody knows the service of. */
export function forgetDeletedDraft(client: Pick<GoodVibesClient, 'getState'>, sessionId: string, hasOthers: boolean): void {
  if (isOfService(client.getState().serviceId, { service: serviceOf(sessionId) }, hasOthers)) forgetDraft(sessionId);
}

/** This service has removed this device. */
export async function forgetDraftsOf(serviceId: string, hasOthers: boolean): Promise<void> {
  forgetShown(undefined, serviceId);
  const withFile = await withFiles('readonly', (store) => store.getAllKeys()) ?? [];
  for (const sessionId of new Set([...PREFIXES.flatMap(storedIn), ...withFile.map(String)])) {
    if (isOfService(serviceId, { service: serviceOf(sessionId) }, hasOthers)) forgetDraft(sessionId);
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
