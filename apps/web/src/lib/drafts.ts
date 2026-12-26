import { useLayoutEffect, useMemo, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import { isOfService, keptOfDeleted, newIdempotencyKey, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { MessageRecord, QueuedMessageRecord } from '@goodvibes/contracts';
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

/** A message that got no answer so far, so that nobody here knows whether it is in the conversation. */
interface Unanswered {
  readonly key: string;
  readonly content: string;
  /** What stood in the box. */
  readonly text: string;
  readonly files: readonly string[];
  /** The newest message before it, if there was one. */
  readonly after?: string | undefined;
  /** What waited in the queue before it. */
  readonly queued: readonly string[];
}

/** What of a conversation shows whether a message is in it. */
interface Conversation {
  readonly messages: readonly Pick<MessageRecord, 'id' | 'role' | 'content'>[];
  readonly queued: readonly Pick<QueuedMessageRecord, 'id' | 'content'>[];
}

const TEXT_PREFIX = 'gv_draft:';
const SENT_PREFIX = 'gv_sent:';
const SERVICE_PREFIX = 'gv_draft_for:';
/** Begins the key of what is typed while there is no session yet. */
const BEFORE_SESSION = 'new:';
const NOTHING: Draft = { text: '', files: [] };

const drafts = new Map<string, Draft>();
/** The kept files of a draft come a moment after its text. */
const loads = new Map<string, Promise<void>>();
const unanswered = new Map<string, Unanswered | undefined>();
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
  // With another text in the box, the same words typed later are a message of their own
  if (!draft.sending && !draft.text.startsWith(unanswered.get(key)?.text ?? '')) forgetUnanswered(key);
  put(key, draft);
}

/** What was typed before there was a session goes on in the one that is there now. */
function moveDraft(from: string, to: string, service: string | undefined): void {
  const draft = draftOf(from);
  if (draft.text === '' && draft.files.length === 0 && !draft.sending) return;
  noteService(to, service);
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

function unansweredIn(sessionId: string): Unanswered | undefined {
  if (!unanswered.has(sessionId)) {
    const kept = safeGetLocalStorage(SENT_PREFIX + sessionId);
    unanswered.set(sessionId, kept === null ? undefined : (JSON.parse(kept) as Unanswered));
  }
  return unanswered.get(sessionId);
}

/** The service has answered a message, or refused it. */
export function forgetUnanswered(sessionId: string): void {
  if (unanswered.get(sessionId)) safeRemoveLocalStorage(SENT_PREFIX + sessionId);
  unanswered.set(sessionId, undefined);
}

/**
 * The key to send a message with. The same message has the key of its first try for as long as that got no answer,
 * so that it is in the conversation once.
 * @param there the conversation without this message
 */
export function keyOfSending(sessionId: string, content: string, { text, files }: Sending, there: Conversation): string {
  const earlier = unansweredIn(sessionId);
  if (earlier?.content === content) return earlier.key;
  const sent: Unanswered = {
    key: newIdempotencyKey(),
    content,
    text,
    files: files.map(({ id }) => id),
    after: there.messages.at(-1)?.id,
    queued: there.queued.map(({ id }) => id),
  };
  unanswered.set(sessionId, sent);
  safeSetLocalStorage(SENT_PREFIX + sessionId, JSON.stringify(sent));
  return sent.key;
}

/** Takes a message out of the box when it is in the conversation although its answer never came, because the page was loaded anew. */
export function dropArrived(sessionId: string, { messages, queued }: Conversation): void {
  const sent = unansweredIn(sessionId);
  if (!sent || draftOf(sessionId).sending) return;
  const from = messages.findIndex(({ id }) => id === sent.after) + 1;
  // Its place isn't there any more, or far up. What is sent now is another message.
  if (from === 0 && sent.after !== undefined) return forgetUnanswered(sessionId);
  const hasArrived = messages.slice(from).some(({ role, content }) => role === 'user' && content === sent.content)
    || queued.some(({ id, content }) => content === sent.content && !sent.queued.includes(id));
  if (!hasArrived) return;
  forgetUnanswered(sessionId);
  void (loads.get(sessionId) ?? Promise.resolve()).then(() => change(sessionId, ({ text, files }) => ({
    text: text.startsWith(sent.text) ? text.slice(sent.text.length).trimStart() : text,
    files: files.filter(({ id }) => !sent.files.includes(id)),
  })));
}

function forgetDraft(sessionId: string): void {
  loads.delete(sessionId);
  unanswered.set(sessionId, undefined);
  for (const prefix of [TEXT_PREFIX, SENT_PREFIX, SERVICE_PREFIX]) safeRemoveLocalStorage(prefix + sessionId);
  void withFiles('readwrite', (store) => store.delete(sessionId));
  put(sessionId, NOTHING);
}

/** What the names that begin with `prefix` go on with. */
function storedIn(prefix: string): readonly string[] {
  try {
    return Object.keys(window.localStorage).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
  } catch {
    // No storage, so nothing is kept in it.
    return [];
  }
}

const serviceOf = (sessionId: string): string | undefined => safeGetLocalStorage(SERVICE_PREFIX + sessionId) ?? undefined;

/** Notes the service whose session something was written in. */
function noteService(sessionId: string, service: string | undefined): void {
  if (serviceOf(sessionId) === service) return;
  if (service === undefined) safeRemoveLocalStorage(SERVICE_PREFIX + sessionId);
  else safeSetLocalStorage(SERVICE_PREFIX + sessionId, service);
}

/** The service says that this session is deleted. `hasOthers` is for drafts that nobody knows the service of. */
export function forgetDeletedDraft(client: Pick<GoodVibesClient, 'getState'>, sessionId: string, hasOthers: boolean): void {
  if (isOfService(client.getState().serviceId, { service: serviceOf(sessionId) }, hasOthers)) forgetDraft(sessionId);
}

/** For the sessions that were deleted while this page was not there to hear of it. */
export async function forgetDeletedDrafts(client: Pick<GoodVibesClient, 'call' | 'getState'>, hasOthers: boolean): Promise<void> {
  const withFile = (await withFiles('readonly', (store) => store.getAllKeys()) ?? []).map(String);
  const kept = new Set([...storedIn(TEXT_PREFIX), ...storedIn(SENT_PREFIX), ...withFile].filter((key) => !key.startsWith(BEFORE_SESSION)));
  for (const sessionId of storedIn(SERVICE_PREFIX)) if (!kept.has(sessionId)) noteService(sessionId, undefined);
  try {
    const all = [...kept].map((sessionId) => ({ sessionId, service: serviceOf(sessionId) }));
    for (const { sessionId } of await keptOfDeleted(client, all, hasOthers)) forgetDraft(sessionId);
  } catch {
    // An older service can't say.
  }
}

/** For a sign-out. */
export function forgetAllDrafts(): void {
  loads.clear();
  unanswered.clear();
  for (const prefix of [TEXT_PREFIX, SENT_PREFIX, SERVICE_PREFIX]) for (const key of storedIn(prefix)) safeRemoveLocalStorage(prefix + key);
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
 * @param service what the service of the session calls itself
 */
export function useDraft(sessionId: string | undefined, hostId: string, service: string | undefined): SessionDraft {
  const beforeSession = `${BEFORE_SESSION}${hostId}`;
  const key = sessionId ?? beforeSession;
  const read = (): Draft => draftOf(key);
  const draft = useSyncExternalStore(subscribe, read, read);

  useLayoutEffect(() => {
    if (sessionId === undefined) return;
    moveDraft(beforeSession, sessionId, service);
    void loads.get(beforeSession)?.then(() => moveDraft(beforeSession, sessionId, service));
  }, [sessionId, beforeSession, service]);

  const actions = useMemo(() => {
    const valueOf = <T,>(action: SetStateAction<T>, now: T): T =>
      typeof action === 'function' ? (action as (now: T) => T)(now) : action;
    const write = (next: (now: Draft) => Draft): void => {
      const before = draftOf(key);
      change(key, next);
      const { text, files } = draftOf(key);
      if (sessionId !== undefined && (text !== before.text || files !== before.files)) noteService(sessionId, service);
    };
    return {
      setText: (action: SetStateAction<string>) => write((now) => ({ ...now, text: valueOf(action, now.text) })),
      setFiles: (action: SetStateAction<readonly DraftFile[]>) =>
        write((now) => ({ ...now, files: valueOf(action, now.files) })),
      startSending: (client: object): Sending | undefined => {
        const { text, files, sending: earlier } = draftOf(key);
        if (earlier?.client === client) return undefined;
        const sending = { client, text, files };
        change(key, (now) => ({ ...now, sending }));
        return sending;
      },
    };
  }, [key, sessionId, service]);

  return useMemo(() => ({ ...draft, ...actions }), [draft, actions]);
}
