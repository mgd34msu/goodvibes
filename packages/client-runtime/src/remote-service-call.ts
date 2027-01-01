/** A call that one service of GoodVibes makes to another one, on another computer, over plain HTTP. */
import { MAX_RPC_BODY_BYTES } from '@goodvibes/contracts/chunked-rpc';
import { callUntilAnswered, type CallLine, type NamedCall } from './rpc-call-liveness.ts';
import { LostAnswerError, NotReachedError, StoppedWaitingError } from './connection-errors.ts';
import { GoodVibesRpcError } from './rpc-error.ts';
import { fitsOneRequest, postRpc, resultIn, type SendRequest } from './rpc-post.ts';

export { LostAnswerError, StoppedWaitingError, type NamedCall };

/** When the other service has not been heard of for this long, nobody waits for it any more. */
const SILENCE_MS = 60_000;

export interface OtherServiceCall {
  readonly method: string;
  readonly params?: unknown;
  readonly token: string;
  /** Stops the call, there too. */
  readonly signal?: AbortSignal | undefined;
  /** Whether the call may be under way there although its request ended with this error. */
  readonly mayHaveArrived: (err: unknown) => boolean;
  /** How long to go on asking when nothing is heard of the other service, `Infinity` without an end. A minute when left out. */
  readonly silenceMs?: number | undefined;
  /** Hears when nothing is heard of the other service any more, and when something is again. */
  readonly onConnection?: ((isThere: boolean) => void) | undefined;
  /** Hears when it waits for an answer of the user there, and when it has that. */
  readonly onAsking?: ((isAsking: boolean) => void) | undefined;
  /** For a call whose answer is to be fetched even after this service was restarted. */
  readonly named?: NamedCall | undefined;
  /** Whether a request would end with this error again, however often it is made. */
  readonly isHopeless?: ((err: unknown) => boolean) | undefined;
}

/** The other service answered, and did not do it. */
export class RefusedThereError extends Error {
  constructor(
    /** Goes on from "refused this: ". */
    why: string,
    readonly status: number | undefined,
    /** What it said about it itself. */
    readonly said?: string | undefined,
    readonly code?: string | undefined,
  ) {
    super(why);
  }
}

function refusalOf(err: GoodVibesRpcError, isLarge: boolean): RefusedThereError {
  const { code, status, message } = err;
  if (code !== undefined) return new RefusedThereError(message, status, message, code);
  if (status === 401) return new RefusedThereError('it does not know the token stored here', status);
  return new RefusedThereError(isLarge && (status === 404 || status === 405)
    ? `it runs an earlier version of GoodVibes, which takes at most ${MAX_RPC_BODY_BYTES / (1024 * 1024)} MB at once`
    : `it answered HTTP ${status}`, status);
}

/**
 * Makes the call and waits as long as the other service works on it, which is asked for that now and then. An earlier
 * version doesn't know the question; with it the wait lasts as long as the connection does.
 */
export async function callOtherService(send: SendRequest, call: OtherServiceCall): Promise<unknown> {
  const { method, params, token, signal, mayHaveArrived, silenceMs = SILENCE_MS, onConnection, onAsking, named, isHopeless } = call;
  const connection = {};
  let silentSince: number | undefined;
  let isAway = false;
  const hasSpoken = (): void => {
    silentSince = undefined;
    if (!isAway) return;
    isAway = false;
    onConnection?.(true);
  };
  /** Set when it is no use to go on: `closed` when what the call itself ended with says all, `none` when its answer is lost. */
  let end: 'closed' | 'none' | undefined;
  const line: CallLine = {
    connection: () => connection,
    isInOrder: () => false,
    larger: () => undefined,
    traffic: () => '',
    send: async ({ stepUpAssertion: _forPeople, ...request }) => {
      try {
        const result = resultIn(await postRpc(send, { ...request, token }));
        hasSpoken();
        return result;
      } catch (err) {
        if (err instanceof GoodVibesRpcError && err.code !== undefined) hasSpoken();
        if (err instanceof NotReachedError) {
          const isNoUse = isHopeless?.(err.cause) === true;
          if (request.method !== method) end = isNoUse ? 'none' : undefined;
          else end = isNoUse || !mayHaveArrived(err.cause) ? 'closed' : undefined;
        }
        throw err;
      }
    },
    nextConnection: async () => {
      if (end) return end;
      if (silentSince === undefined) {
        // It may only have been too long for a proxy in between: the question that follows is answered then.
        silentSince = Date.now();
      } else if (!isAway) {
        isAway = true;
        onConnection?.(false);
      }
      return Date.now() - silentSince < silenceMs ? 'same' : 'none';
    },
    isPatient: silenceMs === Infinity,
    onWaiting: () => {},
    onEnded: () => {},
  };
  try {
    return await callUntilAnswered(line, method, params, { signal, isShown: true, onAsking }, false, named);
  } catch (err) {
    if (err instanceof GoodVibesRpcError) throw refusalOf(err, !fitsOneRequest(JSON.stringify({ method, params })));
    // The cause says more exactly what is wrong with the connection
    throw err instanceof NotReachedError && err.cause instanceof Error ? err.cause : err;
  }
}
