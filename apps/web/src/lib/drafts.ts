import { useLayoutEffect, useMemo, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import { safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage, withBrowserStore } from './safe-browser.ts';

export interface DraftFile {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly dataBase64?: string | undefined;
  /** In place of `dataBase64`, for a file that is too large for a message and goes to the service in pieces. */
  readonly content?: Blob | undefined;
}

/** What is on its way, and the client that sends it. */
export interface Sending {
  readonly client: object;
  readonly text: string;
  readonly files: readonly DraftFile[];
}

/** How far the large files of a message are, which go before it. */
export interface FilesOnTheWay {
  readonly sentBytes: number;
  readonly totalBytes: number;
  readonly stop: () => void;
}

/** What stands in the message box of a session. */
interface Draft {
  readonly text: string;
  readonly files: readonly DraftFile[];
  readonly sending?: Sending | undefined;
  readonly onTheWay?: FilesOnTheWay | undefined;
}

const TEXT_PREFIX = 'gv_draft:';
const NOTHING: Draft = { text: '', files: [] };

const drafts = new Map<string, Draft>();
/** The kept files of a draft come a moment after its text. */
const loads = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

/** Runs one request on the kept files. Undefined where the browser keeps none. */
function withFiles<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  return withBrowserStore('goodvibes-drafts', 'files', mode, run);
}

function put(key: string, draft: Draft): void {
  drafts.set(key, draft);
  for (const listener of listeners) listener();
}

function draftOf(key: string): Draft {
  const known = drafts.get(key);
  if (known) return known;
  const draft: Draft = { text: safeGetLocalStorage(TEXT_PREFIX + key) ?? '', files: [] };
  drafts.set(key, draft);
  const load = withFiles<readonly DraftFile[] | undefined>('readonly', (store) => store.get(key)).then((files) => {
    if (files?.length && loads.get(key) === load) change(key, (now) => ({ ...now, files: [...files, ...now.files] }));
  });
  loads.set(key, load);
  return draft;
}

function change(key: string, next: (now: Draft) => Draft): void {
  const before = draftOf(key);
  const draft = next(before);
  if (draft.text !== before.text && (draft.text === '' || !safeSetLocalStorage(TEXT_PREFIX + key, draft.text))) {
    safeRemoveLocalStorage(TEXT_PREFIX + key);
  }
  if (draft.files !== before.files) {
    if (draft.files.length > 0) void withFiles('readwrite', (store) => store.put(draft.files, key));
    else void withFiles('readwrite', (store) => store.delete(key));
  }
  put(key, draft);
}

/** What was typed before there was a session goes on in the one that is there now. */
function moveDraft(from: string, to: string): void {
  const draft = draftOf(from);
  if (draft.text === '' && draft.files.length === 0 && !draft.sending) return;
  change(from, () => NOTHING);
  change(to, (now) => ({
    text: [now.text, draft.text].filter(Boolean).join('\n'),
    files: [...now.files, ...draft.files],
    sending: draft.sending ?? now.sending,
    onTheWay: draft.onTheWay ?? now.onTheWay,
  }));
}

/** The draft may stand in another session's box than it began in: there was none yet. */
function changeSent(sending: Sending, next: (now: Draft) => Draft): void {
  const key = [...drafts.keys()].find((known) => drafts.get(known)?.sending === sending);
  if (key !== undefined) change(key, next);
}

export function showOnTheWay(sending: Sending, onTheWay: FilesOnTheWay): void {
  changeSent(sending, (now) => ({ ...now, onTheWay }));
}

/** @param done what went out; a command takes no files along, and what failed stays as it is */
export function endSending(sending: Sending, done: 'message' | 'command' | undefined): void {
  changeSent(sending, ({ text, files }) => ({
    // More may have been typed or attached by now.
    text: done && text.startsWith(sending.text) ? text.slice(sending.text.length).trimStart() : text,
    files: done === 'message' ? files.filter((file) => !sending.files.includes(file)) : files,
  }));
}

/** For a deleted session. */
export function forgetDraft(sessionId: string): void {
  loads.delete(sessionId);
  safeRemoveLocalStorage(TEXT_PREFIX + sessionId);
  void withFiles('readwrite', (store) => store.delete(sessionId));
  put(sessionId, NOTHING);
}

/** For a sign-out. */
export function forgetAllDrafts(): void {
  loads.clear();
  try {
    for (const key of Object.keys(window.localStorage)) if (key.startsWith(TEXT_PREFIX)) safeRemoveLocalStorage(key);
  } catch {
    // No storage, so nothing is kept in it.
  }
  void withFiles('readwrite', (store) => store.clear());
  for (const key of [...drafts.keys()]) put(key, NOTHING);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface SessionDraft extends Draft {
  readonly setText: Dispatch<SetStateAction<string>>;
  readonly setFiles: Dispatch<SetStateAction<readonly DraftFile[]>>;
  /** Nothing when the client is sending this draft already. */
  readonly startSending: (client: object) => Sending | undefined;
}

/**
 * The draft of a session. It stays until it is sent, also while another page or session is open or the app is closed.
 * Its functions belong to this session, also when they are called after a change to another one.
 */
export function useDraft(sessionId: string | undefined, hostId: string): SessionDraft {
  const beforeSession = `new:${hostId}`;
  const key = sessionId ?? beforeSession;
  const read = (): Draft => draftOf(key);
  const draft = useSyncExternalStore(subscribe, read, read);

  useLayoutEffect(() => {
    if (sessionId === undefined) return;
    moveDraft(beforeSession, sessionId);
    void loads.get(beforeSession)?.then(() => moveDraft(beforeSession, sessionId));
  }, [sessionId, beforeSession]);

  const actions = useMemo(() => {
    const valueOf = <T,>(action: SetStateAction<T>, now: T): T =>
      typeof action === 'function' ? (action as (now: T) => T)(now) : action;
    return {
      setText: (action: SetStateAction<string>) => change(key, (now) => ({ ...now, text: valueOf(action, now.text) })),
      setFiles: (action: SetStateAction<readonly DraftFile[]>) =>
        change(key, (now) => ({ ...now, files: valueOf(action, now.files) })),
      startSending: (client: object): Sending | undefined => {
        const { text, files, sending: earlier } = draftOf(key);
        if (earlier?.client === client) return undefined;
        const sending = { client, text, files };
        change(key, (now) => ({ ...now, sending }));
        return sending;
      },
    };
  }, [key]);

  return useMemo(() => ({ ...draft, ...actions }), [draft, actions]);
}
