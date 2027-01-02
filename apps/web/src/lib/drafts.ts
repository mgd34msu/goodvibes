import { useLayoutEffect, useMemo, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import { keptOfDeleted, newIdempotencyKey, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { MessageRecord, QueuedMessageRecord } from '@goodvibes/contracts';
import {
  alsoForget,
  BEFORE_SESSION,
  changeKeptFiles,
  EDITED_PREFIX,
  FILES_PREFIX,
  forgetDeletedDraft,
  hasSignedOutSince,
  ownFilesOf,
  SENT_PREFIX,
  serviceOf,
  sharedServiceOf,
  TEXT_PREFIX,
  withFiles,
} from './draft-storage.ts';
import { forgetText, keepFields, keepText } from './draft-autosave.ts';
import { dropLeftOver, sharedText } from './large-text-storage.ts';
import {
  dropOfClosedWindows,
  fieldsOf,
  hearWindows,
  keptIn,
  keptText,
  ownCopy,
  SERVICE_PREFIX,
  setOwnCopy,
  tellWindows,
} from './draft-copies.ts';
import { safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

export interface DraftFile {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly dataBase64?: string | undefined;
  /** In place of `dataBase64`, for a file that is too large for a message and goes to the service in pieces. */
  readonly content?: Blob | undefined;
}

/** A message that was sent off, and the client that sends it. */
export interface Sending {
  /** Counts the messages of this page. */
  readonly id: number;
  readonly client: object;
  readonly text: string;
  readonly files: readonly DraftFile[];
  /** It waits for the running reply to end, and doesn't go into it. */
  readonly isAfterReply: boolean;
  /** Whether a `/` at its start is for a command. */
  readonly mayBeCommand: boolean;
}

/** How far the large files of a message are, which go before it. */
export interface FilesOnTheWay {
  readonly sentBytes: number;
  readonly totalBytes: number;
  readonly stop: () => void;
}

/** A message of the conversation or of its queue that is being changed. */
export interface Edited {
  readonly text: string;
  /** It waited in the queue when that was begun. It has the same id there and in the conversation. */
  readonly isQueued: boolean;
  /** When the message was written. */
  readonly createdAt: number;
  /** Nothing was typed over it yet. */
  readonly isUntouched?: boolean | undefined;
  /** It is on its way into a branch. */
  readonly isBusy?: boolean | undefined;
  /** What it was sent with, until it is changed again. With it the service sends the same once. */
  readonly key?: string | undefined;
}

/** What was written in a session and isn't in the conversation yet. */
interface Draft {
  /** What stands in the message box. */
  readonly text: string;
  readonly files: readonly DraftFile[];
  /** By the ids of the messages. */
  readonly edited: Readonly<Record<string, Edited>>;
  /** What was sent off. Each goes out once the one before it has arrived. */
  readonly sending: readonly Sending[];
  /** How far the first of them is. */
  readonly onTheWay?: FilesOnTheWay | undefined;
  /** Why one of them came back. It is told where it was written, as soon as that is on screen. */
  readonly failure?: string | undefined;
}

/** A message that got no answer so far, so that nobody here knows whether it is in the conversation. */
interface Unanswered {
  readonly key: string;
  readonly content: string;
  /** What stood in the box. */
  readonly text: string;
  readonly files: readonly string[];
  /** The newest message before it, if there was one. Null while the conversation wasn't loaded. */
  readonly after?: string | null | undefined;
  /** What waited in the queue before it, and what was sent right before it. */
  readonly queued: readonly string[];
}

/** What of a conversation shows whether a message is in it. */
interface Conversation {
  readonly messages: readonly Pick<MessageRecord, 'id' | 'role' | 'content'>[];
  readonly queued: readonly Pick<QueuedMessageRecord, 'id' | 'content'>[];
}

const NOTHING: Draft = { text: '', files: [], edited: {}, sending: [] };

const joined = (texts: readonly string[]): string => texts.filter(Boolean).join('\n');
/** The text of all of it. What was sent off is kept as well until it has arrived. */
const allText = ({ text, sending }: Draft): string => joined([...sending.map((one) => one.text), text]);
const allFiles = ({ files, sending }: Draft): readonly DraftFile[] => (sending.length === 0 ? files : [...sending.flatMap((one) => one.files), ...files]);

const drafts = new Map<string, Draft>();
/** The kept files of a draft come a moment after its text. */
const loads = new Map<string, Promise<void>>();
const unanswered = new Map<string, Unanswered | undefined>();
/** The ids of messages that the service has, and that did not stand in the conversation yet when the next one went out. */
const notShownIn = new Map<string, readonly string[]>();
/** The messages that are on their way. Others wait for the one before them. */
const begun = new WeakSet<Sending>();
const listeners = new Set<() => void>();

function put(key: string, draft: Draft): void {
  drafts.set(key, draft);
  for (const listener of listeners) listener();
}

/** Nothing is under way any more on a page that has just been loaded. */
function editedIn(key: string): Draft['edited'] {
  const kept = fieldsOf(keptText(EDITED_PREFIX + key)) as Draft['edited'];
  return Object.fromEntries(Object.entries(kept).map(([id, { isBusy: _isBusy, ...one }]) => [id, one]));
}

function draftOf(key: string): Draft {
  const known = drafts.get(key);
  if (known) return known;
  const own = ownFilesOf(key);
  const draft: Draft = {
    ...NOTHING,
    text: (own ? ownCopy(TEXT_PREFIX + key) : sharedText(TEXT_PREFIX + key)) ?? '',
    edited: editedIn(key),
  };
  drafts.set(key, draft);
  const load = withFiles<readonly DraftFile[] | undefined>('readonly', (store) => store.get(key)).then((kept = []) => {
    if (loads.get(key) !== load) return;
    const files = own ? kept.filter(({ id }) => own.includes(id)) : kept;
    const failure = missingOf(key, kept, own);
    if (files.length === 0 && failure === undefined) return;
    const withThem = (now: Draft): Draft => ({ ...now, files: [...files, ...now.files], failure: failure ?? now.failure });
    // They need not be written again.
    if (allFiles(draftOf(key)).length === 0) put(key, withThem(draftOf(key)));
    else change(key, withThem);
    if (ownFilesOf(key)) noteOwn(key, draftOf(key));
  });
  loads.set(key, load);
  return draft;
}

const areSame = (some: readonly DraftFile[], others: readonly DraftFile[]): boolean =>
  some.length === others.length && some.every((file, i) => file === others[i]);

type FileName = Pick<DraftFile, 'id' | 'name'>;
function noteOwn(key: string, draft: Draft): void {
  const files = allFiles(draft);
  setOwnCopy(FILES_PREFIX + key, files.length === 0 && allText(draft) === '' ? '' : JSON.stringify(files.map(({ id }) => id)));
}
const isWrittenHere = (key: string): boolean => ownFilesOf(key) !== undefined || ownCopy(EDITED_PREFIX + key) !== null;
/** The files that a window has given to the browser and that are not kept yet. */
const notKeptOf = (key: string): readonly FileName[] => JSON.parse(safeGetLocalStorage(FILES_PREFIX + key) ?? '[]');
function noteNotKept(key: string, files: readonly FileName[]): void {
  if (files.length === 0 || !safeSetLocalStorage(FILES_PREFIX + key, JSON.stringify(files))) safeRemoveLocalStorage(FILES_PREFIX + key);
}

/** Their names stay noted until the browser has kept them, as there may be no room, or the page may be closed before that. */
function keepFiles(key: string, files: readonly DraftFile[], before: readonly DraftFile[]): void {
  const isHere = ({ id }: FileName): boolean => files.some((file) => file.id === id);
  const gone = before.filter((file) => !isHere(file)).map(({ id }) => id);
  noteNotKept(key, [
    ...notKeptOf(key).filter((file) => !isHere(file) && !gone.includes(file.id)),
    ...files.map(({ id, name }) => ({ id, name })),
  ]);
  void changeKeptFiles(key, ({ id }) => !gone.includes(id), files).then((isKept) => {
    if (isKept) noteNotKept(key, notKeptOf(key).filter((file) => !isHere(file)));
    if (gone.length > 0) tellWindows(FILES_PREFIX + key);
  });
}

/** Says once which files of a draft are not among those that were kept. */
function missingOf(key: string, kept: readonly DraftFile[], own: readonly string[] | undefined): string | undefined {
  const there = [...kept, ...allFiles(draftOf(key))];
  const noted = notKeptOf(key);
  const mine = noted.filter(({ id }) => !own || own.includes(id));
  const missing = mine.filter(({ id }) => !there.some((file) => file.id === id)).map(({ name }) => `"${name}"`);
  if (mine.length > 0) noteNotKept(key, noted.filter((file) => !mine.includes(file)));
  return missing.length > 0 ? `${missing.join(', ')} could not be kept. Attach ${missing.length === 1 ? 'it' : 'them'} again.` : undefined;
}

function change(key: string, next: (now: Draft) => Draft): void {
  const before = draftOf(key);
  const draft = next(before);
  const text = allText(draft);
  const was = allText(before);
  if (text !== was) keepText(TEXT_PREFIX + key, text, was);
  if (draft.edited !== before.edited) keepFields(EDITED_PREFIX + key, draft.edited, before.edited);
  const files = allFiles(draft);
  const kept = allFiles(before);
  if (!areSame(files, kept)) keepFiles(key, files, kept);
  if (text !== was || !areSame(files, kept)) noteOwn(key, draft);
  if (!isWrittenHere(key)) setOwnCopy(SERVICE_PREFIX + key, '');
  // With another text in the box, the same words typed later are a message of their own
  if (draft.sending.length === 0 && !draft.text.startsWith(unanswered.get(key)?.text ?? '')) forgetUnanswered(key);
  put(key, draft);
}

/** What was sent off stands in the box again, before what was typed since. */
const takeBack = (draft: Draft): Draft => ({ ...draft, text: allText(draft), files: allFiles(draft), sending: [], onTheWay: undefined });

/** What was written before there was a session goes on in the one that is there now. Another window may have put the same there already. */
function moveDraft(from: string, to: string, service: string | undefined): void {
  const draft = draftOf(from);
  if (draft.text === '' && draft.files.length === 0 && draft.sending.length === 0) return;
  if (!to.startsWith(BEFORE_SESSION)) noteService(to, service);
  change(from, () => NOTHING);
  change(to, (now) => ({
    ...now,
    text: now.text === draft.text ? now.text : joined([now.text, draft.text]),
    files: [...now.files, ...draft.files.filter(({ id }) => !now.files.some((file) => file.id === id))],
    sending: [...now.sending, ...draft.sending],
    onTheWay: now.onTheWay ?? draft.onTheWay,
    failure: draft.failure ?? now.failure,
  }));
}

/** The session whose box is open, or was when its page was left for another one. */
let openSession: string | undefined;
let goneSession: string | undefined;
/**
 * The session is deleted: the service has said so, or has refused a message for that reason. Nobody can open it any more, so
 * what is in its box goes on to the box that is open.
 */
export function leaveGone(sessionId: string): void {
  goneSession = sessionId;
  for (const listener of listeners) listener();
}
/** Not before it is known what becomes of a message that is on its way there, which stands before the rest. */
const goneToLeave = (): string | undefined =>
  (goneSession !== undefined && (drafts.get(goneSession)?.sending.length ?? 0) > 0 ? undefined : goneSession);

/**
 * A message that was sent from another place than the message box, and that the service refused. It stands in the box, so
 * that nothing of it is lost, before what was written there. Or a text from another place to write a message with.
 * @param sessionId none when no session could be made for it, or none is open
 */
export function putInBox(sessionId: string | undefined, hostId: string, service: string | undefined, { text, files = [], failure, sentAt, isAdded }: {
  readonly text: string;
  readonly files?: readonly DraftFile[] | undefined;
  readonly failure?: string | undefined;
  readonly sentAt: number;
  /** It was not sent, and comes behind what was written there. */
  readonly isAdded?: boolean;
}): void {
  if (hasSignedOutSince(sentAt)) return;
  const key = sessionId ?? `${BEFORE_SESSION}${hostId}`;
  if (sessionId !== undefined) noteService(sessionId, service);
  // What got no answer stays the first, so that it is still known as the message it was
  const isBehind = isAdded || (sessionId !== undefined && unansweredIn(sessionId) !== undefined);
  change(key, (now) => ({
    ...now,
    text: joined(isBehind ? [now.text, text] : [text, now.text]),
    files: isBehind ? [...now.files, ...files] : [...files, ...now.files],
    failure: failure ?? now.failure,
  }));
}

/** Whose draft this message is in. That was none yet when it is the first of a new session. */
const keyOfDraft = (sending: Sending): string | undefined => [...drafts.keys()].find((known) => drafts.get(known)?.sending.includes(sending));
function changeSent(sending: Sending, next: (now: Draft) => Draft): void {
  const key = keyOfDraft(sending);
  if (key !== undefined) change(key, next);
}

/** False once it stands in the box again, because another computer was gone to. */
export const isUnderWay = (sending: Sending): boolean => keyOfDraft(sending) !== undefined;

/** The session for this message is there, for all that was written before it as well. */
export function settleSending(sending: Sending, sessionId: string, service: string | undefined): void {
  const key = keyOfDraft(sending);
  if (key !== undefined && key !== sessionId) moveDraft(key, sessionId, service);
}

export function showOnTheWay(sending: Sending, onTheWay: FilesOnTheWay): void {
  changeSent(sending, (now) => ({ ...now, onTheWay }));
}

/**
 * @param done what went out; a command takes no files along, and what failed stands in the box again with all that was behind it
 * @param failure why it did not go out, if there is something to say about that
 * @returns what goes out next
 */
export function endSending(sending: Sending, done: 'message' | 'command' | undefined, failure?: string): Sending | undefined {
  let next: Sending | undefined;
  changeSent(sending, (now) => {
    if (!done) return { ...takeBack(now), failure };
    const behind = now.sending.filter((one) => one !== sending);
    if (behind[0] && !behind.some((one) => begun.has(one))) begun.add(next = behind[0]);
    return {
      ...now,
      files: done === 'command' ? [...sending.files, ...now.files] : now.files,
      sending: behind,
      onTheWay: undefined,
      failure: undefined,
    };
  });
  return next;
}

function unansweredIn(sessionId: string): Unanswered | undefined {
  if (!unanswered.has(sessionId)) {
    const kept = keptText(SENT_PREFIX + sessionId);
    unanswered.set(sessionId, kept === null ? undefined : (JSON.parse(kept) as Unanswered));
  }
  return unanswered.get(sessionId);
}

function noteUnanswered(sessionId: string, sent: Unanswered | undefined): void {
  const before = unanswered.get(sessionId);
  unanswered.set(sessionId, sent);
  if (sent ?? before) keepText(SENT_PREFIX + sessionId, sent ? JSON.stringify(sent) : '', before ? JSON.stringify(before) : '');
}

/** The service has answered a message, or refused it. */
export const forgetUnanswered = (sessionId: string): void => noteUnanswered(sessionId, undefined);

/**
 * The key to send a message with. The same message has the key of its first try for as long as that got no answer,
 * so that it is in the conversation once.
 * @param there the conversation without this message, if it is loaded
 */
export function keyOfSending(sessionId: string, content: string, { text, files }: Sending, there: Conversation | undefined): string {
  const earlier = unansweredIn(sessionId);
  if (earlier?.content === content) return earlier.key;
  const notShown = (notShownIn.get(sessionId) ?? []).filter((id) => !there?.messages.some((message) => message.id === id));
  notShownIn.set(sessionId, notShown);
  const sent: Unanswered = {
    key: newIdempotencyKey(),
    content,
    text,
    files: files.map(({ id }) => id),
    after: there ? there.messages.at(-1)?.id : null,
    queued: [...there?.queued.map(({ id }) => id) ?? [], ...notShown],
  };
  noteUnanswered(sessionId, sent);
  return sent.key;
}

/** The message is in the conversation, so it doesn't stay in the box of another window that shows it too. */
function noteArrived(sessionId: string): void {
  const sent = unansweredIn(sessionId);
  if (sent) tellWindows(TEXT_PREFIX + sessionId, sent);
  forgetUnanswered(sessionId);
}

/** The service has this message. */
export function noteAnswered(sessionId: string, messageId: string | undefined): void {
  noteArrived(sessionId);
  if (messageId !== undefined) notShownIn.set(sessionId, [...notShownIn.get(sessionId) ?? [], messageId]);
}

/**
 * Takes a message out of the box when it is in the conversation although its answer never came, because the page was loaded anew.
 * @param writtenIn what was written in a message, without what came into it at the service
 */
export function dropArrived(sessionId: string, { messages, queued }: Conversation, writtenIn: (message: { readonly content: string }) => string): void {
  const sent = unansweredIn(sessionId);
  if (!sent || sent.after === null || draftOf(sessionId).sending.length > 0) return;
  const from = messages.findIndex(({ id }) => id === sent.after) + 1;
  // Its place isn't there any more, or far up. What is sent now is another message.
  if (from === 0 && sent.after !== undefined) return forgetUnanswered(sessionId);
  const written = writtenIn(sent);
  const isIt = (message: Conversation['queued'][number]): boolean => writtenIn(message) === written && !sent.queued.includes(message.id);
  if (!messages.slice(from).some((message) => message.role === 'user' && isIt(message)) && !queued.some(isIt)) return;
  noteArrived(sessionId);
  takeOut(sessionId, sent);
}

function takeOut(sessionId: string, sent: Pick<Unanswered, 'text' | 'files'>): void {
  void (loads.get(sessionId) ?? Promise.resolve()).then(() => change(sessionId, ({ text, files, ...rest }) => ({
    ...rest,
    text: sent.text !== '' && text.startsWith(sent.text) ? text.slice(sent.text.length).trimStart() : text,
    files: files.filter(({ id }) => !sent.files.includes(id)),
  })));
}

/** Whether what was sent in another window is all that stands in the box here, or the beginning of it. */
const beginsWith = (text: string, sent: string): boolean => sent !== '' && (text === sent || text.startsWith(`${sent}\n`));

hearWindows(TEXT_PREFIX, (name, arrived) => {
  const key = name.slice(TEXT_PREFIX.length);
  if (!drafts.has(key) && !ownFilesOf(key)) return;
  const mine = draftOf(key);
  if (mine.sending.length > 0) return;
  const { text, files } = arrived as Unanswered;
  takeOut(key, { text: beginsWith(mine.text, text) ? text : '', files });
});

// Another window has taken files away. Those that belong to what is written here stay.
hearWindows(FILES_PREFIX, (name) => {
  const key = name.slice(FILES_PREFIX.length);
  const files = allFiles(drafts.get(key) ?? NOTHING);
  if (files.length > 0 && ownFilesOf(key) && !key.startsWith(BEFORE_SESSION)) void changeKeptFiles(key, () => true, files);
});

hearWindows(EDITED_PREFIX, (name, done) => {
  const key = name.slice(EDITED_PREFIX.length);
  if (!drafts.has(key) && ownCopy(name) === null) return;
  const [messageId, text] = done as readonly [string, string];
  const { [messageId]: one, ...others } = draftOf(key).edited;
  if (one?.text === text) change(key, (now) => ({ ...now, edited: others }));
});

alsoForget((sessionId, wasOpen) => {
  if (sessionId === undefined) {
    loads.clear();
    unanswered.clear();
    for (const key of [...drafts.keys()]) put(key, NOTHING);
  } else {
    loads.delete(sessionId);
    unanswered.set(sessionId, undefined);
    const { text, files, sending } = drafts.get(sessionId) ?? NOTHING;
    const isOpen = wasOpen || sessionId === openSession;
    // What is on its way comes back when it is refused, and what is just being written is no less wanted than before
    put(sessionId, { ...NOTHING, sending, ...(isOpen ? { text, files } : {}) });
    if (isOpen) leaveGone(sessionId);
  }
});

/** Notes the service whose session something was written in. */
function noteService(sessionId: string, service: string | undefined): void {
  const key = SERVICE_PREFIX + sessionId;
  if (isWrittenHere(sessionId) && ownCopy(key) !== service) setOwnCopy(key, service ?? '');
  if (sharedServiceOf(sessionId) === service) return;
  if (service === undefined) safeRemoveLocalStorage(key);
  else safeSetLocalStorage(key, service);
}

/** For the sessions that were deleted while this page was not there to hear of it. */
export async function forgetDeletedDrafts(client: Pick<GoodVibesClient, 'call' | 'getState'>, hasOthers: boolean): Promise<void> {
  dropOfClosedWindows();
  void dropLeftOver();
  const withFile = (await withFiles('readonly', (store) => store.getAllKeys()) ?? []).map(String);
  const kept = new Set([TEXT_PREFIX, SENT_PREFIX, EDITED_PREFIX, FILES_PREFIX].flatMap(keptIn).concat(withFile).filter((key) => !key.startsWith(BEFORE_SESSION)));
  for (const sessionId of keptIn(SERVICE_PREFIX)) if (!kept.has(sessionId)) forgetText(SERVICE_PREFIX + sessionId);
  try {
    const all = [...kept].flatMap((sessionId) => [serviceOf(sessionId), sharedServiceOf(sessionId)].map((service) => ({ sessionId, service })));
    for (const { sessionId } of await keptOfDeleted(client, all, hasOthers)) forgetDeletedDraft(client, sessionId, hasOthers);
  } catch {
    // An older service can't say.
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface SessionDraft extends Draft {
  readonly setText: Dispatch<SetStateAction<string>>;
  readonly setFiles: Dispatch<SetStateAction<readonly DraftFile[]>>;
  /** Takes the message out of the box. Nothing is returned when there is none, or when one before it is still on its way: this one goes out after it. */
  readonly startSending: (how: Omit<Sending, 'id' | 'text' | 'files'>) => Sending | undefined;
  /** Why a message came back, once. */
  readonly takeFailure: () => string | undefined;
  /** Keeps what a message is changed to, until that is done. */
  readonly setEdited: (messageId: string, edited: Edited) => void;
  /** @param sent what was done with it, so that anything typed since stays */
  readonly endEdited: (messageId: string, sent?: string) => void;
}

let messageCount = 0;

/**
 * What stands in the box as the messages it is. When the first part of it got no answer before and may be in the
 * conversation, it goes out again as the message it was, with its key, and what is written behind it as another one.
 */
function messagesOf(sessionId: string | undefined, { text, files }: Draft): readonly Pick<Sending, 'text' | 'files'>[] {
  const first = sessionId === undefined ? undefined : unansweredIn(sessionId);
  if (!first || text === first.text || !(first.text === '' || text.startsWith(`${first.text}\n`))) return [{ text, files }];
  const itsFiles = files.filter(({ id }) => first.files.includes(id));
  if (itsFiles.length < first.files.length) return [{ text, files }];
  return [{ text: first.text, files: itsFiles }, { text: text.slice(first.text.length).trimStart(), files: files.filter((file) => !itsFiles.includes(file)) }];
}

/**
 * The draft of a session. It stays until it is sent, also while another page or session is open or the app is closed.
 * Its functions belong to this session, also when they are called after a change to another one.
 * @param client the one that sends it
 * @param service what the service of the session calls itself
 */
export function useDraft(sessionId: string | undefined, hostId: string, client: object | null, service: string | undefined): SessionDraft {
  const beforeSession = `${BEFORE_SESSION}${hostId}`;
  const key = sessionId ?? beforeSession;
  const read = (): Draft => draftOf(key);
  const draft = useSyncExternalStore(subscribe, read, read);

  // Another client doesn't go on with what the one before it was sending
  useLayoutEffect(() => {
    if (client && draftOf(key).sending.some((one) => one.client !== client)) change(key, takeBack);
  }, [key, client]);

  useLayoutEffect(() => { openSession = sessionId; }, [sessionId]);
  const gone = useSyncExternalStore(subscribe, goneToLeave, () => undefined);
  useLayoutEffect(() => {
    if (gone === undefined || gone === key) return;
    goneSession = undefined;
    moveDraft(gone, key, service);
  }, [gone, key, service]);

  // What is on its way goes to the session that is being made for it, with all that is written behind it
  const isSettled = (): boolean => draftOf(beforeSession).sending.length === 0;
  const hasSettled = useSyncExternalStore(subscribe, isSettled, isSettled);
  useLayoutEffect(() => {
    if (sessionId === undefined || !hasSettled) return;
    moveDraft(beforeSession, sessionId, service);
    void loads.get(beforeSession)?.then(() => {
      if (isSettled()) moveDraft(beforeSession, sessionId, service);
    });
  }, [sessionId, beforeSession, service, hasSettled]);

  const actions = useMemo(() => {
    const valueOf = <T,>(action: SetStateAction<T>, now: T): T =>
      typeof action === 'function' ? (action as (now: T) => T)(now) : action;
    const write = (next: (now: Draft) => Draft): void => {
      const before = draftOf(key);
      change(key, next);
      const { text, files, edited } = draftOf(key);
      if (sessionId !== undefined && (text !== before.text || files !== before.files || edited !== before.edited)) noteService(sessionId, service);
    };
    return {
      setText: (action: SetStateAction<string>) => write((now) => ({ ...now, text: valueOf(action, now.text) })),
      setFiles: (action: SetStateAction<readonly DraftFile[]>) =>
        write((now) => ({ ...now, files: valueOf(action, now.files) })),
      startSending: (how: Omit<Sending, 'id' | 'text' | 'files'>): Sending | undefined => {
        const now = draftOf(key);
        const messages = (now.sending.length === 0 ? messagesOf(sessionId, now) : [now])
          .filter(({ text, files }) => text.trim() !== '' || files.length > 0)
          .map(({ text, files }): Sending => ({ ...how, id: ++messageCount, text, files }));
        if (messages.length === 0) return undefined;
        change(key, () => ({ ...now, text: '', files: [], sending: [...now.sending, ...messages], failure: undefined }));
        if (now.sending.length > 0) return undefined;
        begun.add(messages[0]!);
        return messages[0];
      },
      takeFailure: (): string | undefined => {
        const { failure } = draftOf(key);
        if (failure !== undefined) change(key, (now) => ({ ...now, failure: undefined }));
        return failure;
      },
      setEdited: (messageId: string, one: Edited): void => write((now) => ({ ...now, edited: { ...now.edited, [messageId]: one } })),
      endEdited: (messageId: string, sent?: string): void => {
        const { [messageId]: one, ...others } = draftOf(key).edited;
        if (one && (sent === undefined || one.text === sent)) write((now) => ({ ...now, edited: others }));
        if (sent !== undefined) tellWindows(EDITED_PREFIX + key, [messageId, sent]);
      },
    };
  }, [key, sessionId, service]);

  return useMemo(() => ({ ...draft, ...actions }), [draft, actions]);
}
