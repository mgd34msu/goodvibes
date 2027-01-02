import type { ToolActivitySummary } from './core-records.ts';

/**
 * A call that does not fit into one HTTP request goes to the service in parts, each a request of its own, so that a
 * broken line costs the part that was on its way and not all of them. `POST /api/rpc` then names the parts where the
 * call would stand, and the service puts them together. Over a relay a large answer comes back the same way: the
 * service names its parts, and the client gets them one by one. Over a WebSocket everything goes in one piece.
 */
export const RPC_PARTS_PATH = '/api/rpc-parts';

/** With a call over a relay: how many bytes the parts of a large answer may have. */
export const RPC_ANSWER_PART_HEADER = 'x-goodvibes-answer-part';

/** So much goes in one HTTP request at most, because a proxy on the way may take no more. The service takes any size. */
export const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;

/** More than the longest text there can be needs. A list with a place for each of them is made at once. */
export const MAX_RPC_PARTS = 4096;

/** How long a call waits for its connection to come back, and so how long its parts and its answer are kept. */
export const RPC_RESEND_WITHIN_MS = 10 * 60_000;

/**
 * How much of its files a message brings along over a relay or an event stream, in characters of base64 for all of them
 * together. What is over that is left out and loaded by itself, so that it does not hold up what comes after it.
 */
export const STREAM_FILES_CHARS = 256 * 1024;

/** The same over a WebSocket. */
export const SOCKET_FILES_CHARS = 4 * 1024 * 1024;

/**
 * Whether a new file stands in its message, where it is at hand at once. A larger one, and one beside files that are
 * large together, goes to the service in pieces (`session.addFile`).
 */
export function standsInMessage(
  sizeBytes: number,
  others: readonly { readonly sizeBytes: number; readonly dataBase64?: string | undefined; readonly keptBeside?: boolean | undefined }[],
): boolean {
  const together = others.reduce((sum, file) => sum + (file.dataBase64 === undefined && !file.keptBeside ? 0 : file.sizeBytes), sizeBytes);
  return sizeBytes <= 8 * 1024 * 1024 && together <= 10 * 1024 * 1024;
}

export type RpcOutcome =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly status: number };

export const STOPPED_CODE = 'STOPPED';

/** For a handler whose call was stopped, when something is to be said about what it had begun. The person reads this in the place of "Stopped". */
export class StoppedError extends Error {}

/** The refusals that an app, or the service of another computer, answers in its own way, and doesn't only show. */
export type RefusalCode =
  | 'ANSWERS_WRONG'
  | 'APPROVAL_NEEDED'
  | 'BRANCH_NOT_THERE'
  | 'CALL_OVER'
  | 'CHANGED_SINCE'
  | 'CHANNEL_MOVED'
  | 'CHAT_FILES_MISSING'
  | 'CONTRACT_NOT_FOUND'
  | 'CUT_OFF_BY_END'
  | 'FORBIDDEN'
  /** The link to another machine was lost before its answer came, so nobody knows here whether it was done. */
  | 'LINK_LOST'
  | 'MESSAGE_NOT_FOUND'
  | 'NAME_TAKEN'
  | 'NEEDS_CLIENT_ID'
  | 'NEEDS_HTTPS'
  | 'NO_ADDRESS'
  | 'NO_FOLDER'
  | 'NO_NAME_AT_CLOUDFLARE'
  | 'NO_PROJECT'
  | 'NO_TAILSCALE'
  | 'NOT_ASKED_NOW'
  | 'NOT_IN_CONTROL'
  | 'NOT_ON_THIS_SERVER'
  | 'ONLY_LASTING'
  | 'PORT_NOT_POSSIBLE'
  | 'SERVICE_REFUSED'
  | 'SESSION_NOT_FOUND'
  | 'SIGN_IN_NEEDED'
  | 'STEP_GIVEN_UP'
  | 'SYSTEM_FOLDER';

/** For a handler. The app goes by the code, which it gets with the words: they are for people, and may change. */
export class RefusedError extends Error {
  constructor(readonly code: RefusalCode, message: string) {
    super(message);
  }
}

/** What one that may not do everything is told when it is refused. A person reads it where it was asked for. */
export const MAY_ONLY = {
  chats: 'This connection may only do what it was set up for.',
  projects: 'This connection may only use its own projects.',
  oneChat: 'This connection is for one chat only.',
  read: 'This connection may only read.',
  /** Read at the computer that asked. */
  ofOtherComputer: 'The other computer doesn\'t let this one do that.',
  shortTime: 'This connection only lasts for a short time, so devices, passkeys and other computers can\'t be changed with it.',
  onlyThere: 'This can only be done on the computer GoodVibes runs on.',
  noPasskeyOffer: 'This device can\'t make a passkey yet. On the computer GoodVibes runs on, open Remote Access and choose "Let it make a passkey" for this device. Then try again here.',
} as const;

export const notAllowed = (why: string): RefusedError => new RefusedError('FORBIDDEN', why);

/** For a chat that was deleted meanwhile, and for an ID that no chat has. */
export const noSuchChat = (): RefusedError => new RefusedError('SESSION_NOT_FOUND', 'There is no such chat here. It may have been deleted.');

/** For a message that left its chat after an app had shown it, and for an ID that no message has. */
export const noSuchMessage = (): RefusedError => new RefusedError('MESSAGE_NOT_FOUND', 'This message is no longer in the chat. Choose another one.');

/** For the answer to a question that an app still showed. */
export const notAskedNow = (): RefusedError =>
  new RefusedError('NOT_ASKED_NOW', 'This question is no longer open. It was already answered, or the work that asked it has ended.');

export const CHAT_IS_CLOSED = 'This chat is closed.';
export const CHECKPOINT_IS_GONE = 'Git no longer has this checkpoint. Your files stay as they are.';
export const NO_LONGER_WAITS = 'This message no longer waits. It has been sent or removed.';

/**
 * What the service says about a call when its client asks after it (`calls.follow`), because the answer takes long or
 * the connection broke. The client gives each call an id of its own for this.
 */
export type CallFate =
  /**
   * `awaits`: what the person has to do so that it goes on, as a sentence, such as to unlock 1Password. `isAsking`: a workflow
   * step for another computer waits for an answer of the user in its chat here.
   */
  | { readonly state: 'running'; readonly canStop: boolean; readonly awaits?: string | undefined; readonly isAsking?: boolean | undefined }
  | { readonly state: 'done'; readonly outcome: RpcOutcome }
  /**
   * The service has no such call. One that only reads (`canRepeat`) may have ended. Any other never arrived when it was
   * made less than `knowsForMs` ago, which is how far back the service knows of all calls.
   */
  | { readonly state: 'unknown'; readonly canRepeat: boolean; readonly knowsForMs: number };

/**
 * The answer to a call that takes long, when its client gets its events over the stream that it named (`?stream=`). A
 * browser has six connections to one address, for all its tabs, and each such call would hold one of them until it ends.
 * That it has ended comes over the stream (`CALL_ENDED`, with its `callId`), and the client then asks what came of it.
 */
export const ANSWER_LATER_STATUS = 202;
export const CALL_ENDED = 'call.ended';

/** What the service says about the reply to a message (`turn.outcome`), for a client that may have missed what became of it. */
export interface TurnOutcome {
  /** `waiting`: the message is in the queue, or its reply is paused. `gone`: it is neither in the chat nor in the queue. */
  readonly state: 'waiting' | 'running' | 'completed' | 'cancelled' | 'failed' | 'gone';
  /** The replies to it: none while it is in the queue, and several when one was cut off and it went on in the next. */
  readonly replies: readonly { readonly turnId: string; readonly messageId: string; readonly content: string; readonly tools?: readonly ToolActivitySummary[] }[];
  readonly error?: string | undefined;
  /** The end of GoodVibes cut the last one off, and it does not go on by itself. */
  readonly isCutOff?: boolean | undefined;
}

export interface RpcParts {
  readonly id: string;
  readonly count: number;
}

export const isRpcPartsId = (id: string): boolean => /^[A-Za-z0-9_-]{20,64}$/.test(id);

/** The parts that a request or an answer names in the place of its contents, or null when it holds them itself. */
export function rpcPartsNamedIn(body: string): RpcParts | null {
  if (body.length > 200 || !body.startsWith('{"parts":')) return null;
  try {
    const { parts } = JSON.parse(body) as { readonly parts?: Partial<RpcParts> | null };
    if (typeof parts?.id !== 'string' || !isRpcPartsId(parts.id)) return null;
    const count = Number(parts.count);
    return Number.isSafeInteger(count) && count > 0 && count <= MAX_RPC_PARTS ? { id: parts.id, count } : null;
  } catch {
    return null;
  }
}
