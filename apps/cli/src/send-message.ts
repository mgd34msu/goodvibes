import { GoodVibesRpcError, newIdempotencyKey, type GoodVibesClient, type RestoreAnswer } from '@goodvibes/client-runtime';
import type { AttachmentRecord } from '@goodvibes/contracts';
import { sentParts } from '@goodvibes/contracts/message-files';
import { standsInMessage } from '@goodvibes/contracts/chunked-rpc';

export interface FileToSend extends AttachmentRecord {
  /** For one that is read from the disk while it goes out: the bytes from one place up to another, in Base64. */
  readonly read?: ((from: number, to: number) => Promise<string>) | undefined;
}

/** An earlier message that another one takes the place of, with all that came after it. That happens in one step, so neither is lost. */
export interface InPlaceOf {
  readonly messageId: string;
  /** Also puts the files of the project back as they were before it. */
  readonly restoreWorkspace: boolean;
  /** That one goes out once more as the service has it. */
  readonly asItWas?: boolean | undefined;
  /** What was there stays as another branch of the chat. */
  readonly isKept?: boolean | undefined;
  /** The reply to it has failed. When that had done something, it all stays and the agent goes on from there. */
  readonly goesOn?: boolean | undefined;
  readonly onRestored: (restored: RestoreAnswer) => void;
}

export interface OutgoingMessage {
  readonly sessionId: string;
  readonly content: string;
  /** Without any, one in the place of another takes the files of that along. */
  readonly attachments?: readonly FileToSend[] | undefined;
  readonly inPlaceOf?: InPlaceOf | undefined;
  /** The running reply takes it in and goes on with its work, if it can. */
  readonly intoReply?: boolean | undefined;
}

/** A message that got no answer, so that nobody here knows whether it is in the conversation. */
export interface UnansweredMessage {
  /** It went out with this key. Sent again with it, it is there once. */
  readonly key: string;
  /** What was typed. */
  readonly text: string;
  /** The messages with the same text that were there before it. Unset when the conversation wasn't loaded. */
  readonly before?: readonly string[] | undefined;
}

/** What an app does about a message that is not there at once. */
export interface MessageHooks {
  /** From here on the message is sent as soon as those before it are. `onSent` or `onFailed` tells how that ends. */
  readonly onQueued?: (() => void) | undefined;
  /** Asked when its turn has come. Then it does not go out, because one before it couldn't and both are being written again. */
  readonly isTakenBack?: (() => boolean) | undefined;
  /** It goes out once this has ended. What is noted here is there also when the app ends before the answer. */
  readonly onBegun?: ((message: UnansweredMessage) => Promise<void>) | undefined;
  readonly onSent?: ((messageId: string) => void) | undefined;
  /** It is there and waits until the chat is resumed. */
  readonly onPaused?: (() => void) | undefined;
  /** The message waits for a connection. What is entered after it does not. */
  readonly onWaiting?: (() => void) | undefined;
  /** How far the files are that are too large for the message and go before it. Undefined once they are there. */
  readonly onFiles?: ((files: FilesOnTheWay | undefined) => void) | undefined;
  readonly onFailed: (err: unknown) => void;
}

export interface FilesOnTheWay {
  readonly sentBytes: number;
  readonly totalBytes: number;
  readonly stop: () => void;
}

/** The person stopped the files of a message, so that it did not go out. */
export class SendingStoppedError extends Error {
  override readonly name = 'SendingStoppedError';
}

type Sender = Pick<GoodVibesClient, 'call' | 'getState' | 'subscribeState'>;

interface Outbox {
  unanswered: readonly UnansweredMessage[];
  /** Ids of messages that were sent and have not shown up here yet. */
  notShown: readonly string[];
  /** Texts whose sending has not been answered yet. */
  onTheWay: readonly string[];
  readonly sentIds: Set<string>;
  last: Promise<unknown>;
}

interface Outboxes {
  giveUp: AbortController;
  readonly bySession: Map<string, Outbox>;
}

const outboxesOfClients = new WeakMap<object, Outboxes>();

function outboxesOf(client: Sender): Outboxes {
  const own = outboxesOfClients.get(client) ?? { giveUp: new AbortController(), bySession: new Map<string, Outbox>() };
  outboxesOfClients.set(client, own);
  return own;
}

function outboxOf(client: Sender, sessionId: string): Outbox {
  const { bySession } = outboxesOf(client);
  const outbox = bySession.get(sessionId) ?? { unanswered: [], notShown: [], onTheWay: [], sentIds: new Set<string>(), last: Promise.resolve() };
  bySession.set(sessionId, outbox);
  return outbox;
}

/** Whether a message of the person was sent by this app. It can be in the conversation before its sending is answered. */
export function wasSentHere(client: Sender, { id, sessionId, content }: { readonly id: string; readonly sessionId: string; readonly content: string }): boolean {
  const outbox = outboxesOf(client).bySession.get(sessionId);
  if (!outbox) return false;
  const text = sentParts(content).text.trim();
  return outbox.sentIds.has(id) || outbox.onTheWay.includes(text) || outbox.unanswered.some((message) => message.text === text);
}

/** What the person has sent in a conversation, with what waits in its queue, or undefined when it isn't loaded. */
function sentMessages(client: Sender, sessionId: string): readonly { readonly id: string; readonly content: string }[] | undefined {
  const { loadedSessions, behindSessions, messagesBySession, queuedBySession } = client.getState();
  if (!loadedSessions?.[sessionId] || behindSessions?.[sessionId]) return undefined;
  return [...(messagesBySession[sessionId] ?? []).filter(({ role }) => role === 'user'), ...(queuedBySession[sessionId] ?? [])];
}

/** The id of a message that is in the conversation although its answer never came. */
function arrivedAs(client: Sender, sessionId: string, { text, before }: UnansweredMessage): string | undefined {
  if (!before) return undefined;
  return sentMessages(client, sessionId)
    ?.find(({ id, content }) => !before.includes(id) && sentParts(content).text === text)?.id;
}

/** Goes on with a message that got no answer before the app was closed. */
export function rememberUnanswered(client: Sender, sessionId: string, message: UnansweredMessage): void {
  const outbox = outboxOf(client, sessionId);
  if (!outbox.unanswered.some(({ key }) => key === message.key)) outbox.unanswered = [...outbox.unanswered, message];
}

/** The message with this text that got no answer. */
export function unansweredMessage(client: Sender, sessionId: string, text: string): UnansweredMessage | undefined {
  return unansweredMessages(client, sessionId).find((message) => message.text === text);
}

/** The messages of a session that got no answer. */
export function unansweredMessages(client: Sender, sessionId: string): readonly UnansweredMessage[] {
  return outboxesOf(client).bySession.get(sessionId)?.unanswered ?? [];
}

/** The messages without an answer that have turned up in their conversation since this was last asked. */
export function arrivedMessages(client: Sender): readonly { readonly sessionId: string; readonly message: UnansweredMessage }[] {
  return [...outboxesOf(client).bySession].flatMap(([sessionId, outbox]) => {
    const arrived = outbox.unanswered.filter((message) => arrivedAs(client, sessionId, message) !== undefined);
    if (arrived.length > 0) outbox.unanswered = outbox.unanswered.filter((message) => !arrived.includes(message));
    return arrived.map((message) => ({ sessionId, message }));
  });
}

/** Gives up on the messages that still wait. Ends once `onFailed` of each was called. */
export async function stopSending(client: Sender): Promise<void> {
  const own = outboxesOf(client);
  own.giveUp.abort(new Error('GoodVibes was closed before the connection was back'));
  await Promise.all([...own.bySession.values()].map(({ last }) => last));
  own.giveUp = new AbortController();
}

/** The files of a message as they stand in it, once the large ones among them are with the service. */
async function sendFiles(
  client: Sender,
  { sessionId, attachments = [] }: OutgoingMessage,
  onFiles: MessageHooks['onFiles'],
): Promise<readonly AttachmentRecord[]> {
  const inMessage: FileToSend[] = [];
  for (const file of attachments) {
    // One of a message that is sent again can be with the service already.
    if (file.storedAs !== undefined || (!file.read && standsInMessage(file.sizeBytes, inMessage))) inMessage.push(file);
  }
  const large = attachments.filter((file) => !inMessage.includes(file));
  if (large.length === 0) return attachments;
  const { sendLargeFile } = await import('@goodvibes/client-runtime/chunked-file-transfer');
  const stopper = new AbortController();
  const signal = AbortSignal.any([stopper.signal, outboxesOf(client).giveUp.signal]);
  const totalBytes = large.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
  const sent = new Map<FileToSend, AttachmentRecord>();
  let before = 0;
  const onBytes = (bytes: number): void => onFiles?.({ sentBytes: before + bytes, totalBytes, stop: () => stopper.abort() });
  try {
    onBytes(0);
    for (const file of large) {
      const bytes = file.read ? undefined : Buffer.from(file.dataBase64 ?? '', 'base64');
      const read = file.read ?? (async (from: number, to: number): Promise<string> => bytes?.toString('base64', from, to) ?? '');
      sent.set(file, await sendLargeFile(client, sessionId, { ...file, read }, { onBytes, signal }));
      before += file.sizeBytes;
    }
  } catch (err) {
    throw stopper.signal.aborted ? new SendingStoppedError('Stopped before the message went out') : err;
  } finally {
    onFiles?.(undefined);
  }
  return attachments.map((file) => sent.get(file) ?? file);
}

async function send(
  client: Sender,
  method: 'turn.send' | 'turn.steer',
  withFiles: OutgoingMessage,
  outbox: Outbox,
  { onFiles, onBegun }: Partial<MessageHooks> = {},
): Promise<{ readonly messageId: string; readonly paused?: boolean | undefined }> {
  const { sessionId } = withFiles;
  const { attachments, inPlaceOf, ...withoutFiles } = withFiles;
  const message = attachments?.length ? { ...withoutFiles, attachments: await sendFiles(client, withFiles, onFiles) } : withoutFiles;
  const text = sentParts(message.content).text.trim();
  const there = sentMessages(client, sessionId);
  outbox.notShown = outbox.notShown.filter((id) => !there?.some((shown) => shown.id === id));
  // The same text once more is a message of its own when the one before has arrived meanwhile.
  const again = outbox.unanswered.find((one) => one.text === text && arrivedAs(client, sessionId, one) === undefined);
  outbox.unanswered = outbox.unanswered.filter((one) => one.text !== text);
  const sent: UnansweredMessage = again ?? {
    key: newIdempotencyKey(),
    text,
    before: there && [...there.filter(({ content }) => sentParts(content).text === text).map(({ id }) => id), ...outbox.notShown],
  };
  await onBegun?.(sent);
  outbox.onTheWay = [...outbox.onTheWay, text];
  try {
    const [call, params] = inPlaceOf
      ? ['turn.resend', {
        ...(inPlaceOf.asItWas ? { sessionId } : message),
        messageId: inPlaceOf.messageId,
        restoreWorkspace: inPlaceOf.restoreWorkspace,
        ...(inPlaceOf.isKept ? { inCopy: true } : {}),
        ...(inPlaceOf.goesOn ? { goOn: true } : {}),
      }] as const
      : [method, message] as const;
    const answer = await client.call<{ readonly messageId: string; readonly paused?: boolean; readonly restored?: RestoreAnswer }>(call, params, {
      idempotencyKey: sent.key,
      signal: outboxesOf(client).giveUp.signal,
    });
    if (answer.restored) inPlaceOf?.onRestored(answer.restored);
    outbox.notShown = [...outbox.notShown, answer.messageId];
    outbox.sentIds.add(answer.messageId);
    return answer;
  } catch (err) {
    // An error of the service itself always has a code
    if (!(err instanceof GoodVibesRpcError) || err.code === undefined) {
      const arrived = arrivedAs(client, sessionId, sent);
      if (arrived !== undefined) {
        outbox.sentIds.add(arrived);
        return { messageId: arrived };
      }
      outbox.unanswered = [...outbox.unanswered, sent];
    }
    throw err;
  } finally {
    outbox.onTheWay = outbox.onTheWay.toSpliced(outbox.onTheWay.indexOf(text), 1);
  }
}

/** How long what is entered after a message waits for the answer to it, when the connection works. */
const HOLDS_UP_MS = 30_000;

/**
 * Sends a message, after those sent before it in the same session. When the connection breaks it goes out by itself on
 * the next one, and is in the conversation once.
 *
 * With hooks it ends when the message is there (true), and also when it waits for a connection or failed (false).
 * Without, it ends when the message is there, or throws.
 */
export async function sendMessage(
  client: Sender,
  method: 'turn.send' | 'turn.steer',
  message: OutgoingMessage,
  hooks?: MessageHooks,
): Promise<boolean> {
  const outbox = outboxOf(client, message.sessionId);
  hooks?.onQueued?.();
  const sending = outbox.last.then(async () => {
    if (hooks?.isTakenBack?.()) return false;
    const { messageId, paused } = await send(client, method, message, outbox, hooks);
    hooks?.onSent?.(messageId);
    if (paused) hooks?.onPaused?.();
    return true;
  });
  const ended = hooks ? sending.catch((err: unknown) => {
    hooks.onFailed(err);
    return false;
  }) : sending;
  outbox.last = ended.catch(() => {});
  if (!hooks) return ended;
  let stopLooking = (): void => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waits = new Promise<'waits'>((resolve) => {
    const look = (): void => {
      if (client.getState().connection !== 'connected') resolve('waits');
    };
    stopLooking = client.subscribeState(look);
    timer = setTimeout(() => resolve('waits'), HOLDS_UP_MS);
    look();
  });
  try {
    const result = await Promise.race([ended, waits]);
    if (result !== 'waits') return result;
    hooks.onWaiting?.();
    return false;
  } finally {
    clearTimeout(timer);
    stopLooking();
  }
}
