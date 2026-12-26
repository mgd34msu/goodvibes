/** A call that one service of GoodVibes makes to another one, on another computer, over plain HTTP. */
import { MAX_RPC_BODY_BYTES } from '@goodvibes/contracts/rpc-parts';
import { callUntilAnswered, type CallLine } from './answered-call.ts';
import { NotReachedError } from './not-reached.ts';
import { GoodVibesRpcError } from './rpc-error.ts';
import { fitsOneRequest, postRpc, resultIn, type SendRequest } from './rpc-post.ts';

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
  /** How long to go on asking when nothing is heard of the other service. A minute when left out. */
  readonly silenceMs?: number | undefined;
  /** Hears when nothing is heard of the other service any more, and when something is again. */
  readonly onConnection?: ((isThere: boolean) => void) | undefined;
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
  const { method, params, token, signal, mayHaveArrived, silenceMs = SILENCE_MS, onConnection } = call;
  const connection = {};
  let silentSince: number | undefined;
  const hasSpoken = (): void => {
    if (silentSince === undefined) return;
    silentSince = undefined;
    onConnection?.(true);
  };
  let hasNotArrived = false;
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
        if (request.method === method) hasNotArrived = err instanceof NotReachedError && !mayHaveArrived(err.cause);
        throw err;
      }
    },
    nextConnection: async () => {
      if (hasNotArrived) return 'closed';
      if (silentSince === undefined) {
        silentSince = Date.now();
        onConnection?.(false);
      }
      return Date.now() - silentSince < silenceMs ? 'same' : 'none';
    },
    onWaiting: () => {},
    onEnded: () => {},
  };
  try {
    return await callUntilAnswered(line, method, params, { signal }, false);
  } catch (err) {
    if (err instanceof GoodVibesRpcError) throw refusalOf(err, !fitsOneRequest(JSON.stringify({ method, params })));
    // The cause says more exactly what is wrong with the connection
    throw err instanceof NotReachedError && err.cause instanceof Error ? err.cause : err;
  }
}
