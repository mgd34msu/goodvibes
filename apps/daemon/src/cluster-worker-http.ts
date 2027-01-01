/** Requests to a machine whose access token was set by hand, which need no link between the machines. */
import { createHash } from 'node:crypto';
import { callOtherService, LostAnswerError, RefusedThereError, type NamedCall } from '@goodvibes/client-runtime/remote-service-call';
import { MAX_RPC_BODY_BYTES, RefusedError } from '@goodvibes/contracts';
import type { ClusterNodeRecord, JobLeaseRecord } from '@goodvibes/mod-cluster';
import {
  isCloudMetadataHost,
  isRestrictedHost,
  mayHaveArrived,
  requestsToOther,
  resolveSafeServiceDestination,
  TooLargeError,
} from '@goodvibes/sandbox';

type SendRequest = ReturnType<typeof requestsToOther>;

/** How long a machine may take to say that it is there, before the step goes elsewhere. */
const THERE_WITHIN_MS = 5_000;

/** Asked before every request: its address can be corrected, and it can be removed, while a call to it is under way. */
type FindNode = () => ClusterNodeRecord | undefined;

/** It was removed from the list of machines, so nothing can be asked of it any more. */
class NotListedError extends Error {}

/** Whether a request may have got there although it ended with this error. An answer that this machine has no memory for has come all the same. */
const mayBeThere = (err: unknown): boolean => err instanceof TooLargeError || mayHaveArrived(err);

/** The name of the call that gives a step to such a machine. It is the same after a restart, and is asked for with it then. */
export const callNameOf = ({ jobId, fencingEpoch }: JobLeaseRecord): string =>
  createHash('sha256').update(`${jobId} ${fencingEpoch}`).digest('hex');

async function openLine(node: ClusterNodeRecord, signal: AbortSignal | undefined): Promise<SendRequest> {
  const { url, addresses } = await resolveSafeServiceDestination(node.endpoint, `the address of "${node.label}"`, { signal });
  if (addresses.length === 0) throw new Error(`No address is known for "${node.label}"`);
  if (url.protocol === 'http:' && !addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))) {
    throw new Error(`The key of "${node.label}" is not sent to ${url.host} without encryption. Use an address with https://.`);
  }
  return requestsToOther({ name: node.label, url, addresses });
}

/** Makes requests to that machine. After one that failed, its address is looked up again. */
function lineTo(find: FindNode): SendRequest {
  let line: Promise<SendRequest> | undefined;
  return async (path, init) => {
    const node = find();
    if (!node) throw new NotListedError('That machine is not in the list of machines any more');
    line ??= openLine(node, init.signal ?? undefined);
    try {
      return await (await line)(path, init);
    } catch (err) {
      line = undefined;
      throw err;
    }
  };
}

/** Whether that machine is there. One that was entered by hand doesn't say so by itself. */
export async function isThere(find: FindNode, signal: AbortSignal | undefined): Promise<boolean> {
  const limit = AbortSignal.timeout(THERE_WITHIN_MS);
  try {
    const { ok, body } = await lineTo(find)('/health', { signal: signal ? AbortSignal.any([signal, limit]) : limit });
    await body?.cancel();
    return ok;
  } catch {
    return false;
  }
}

/**
 * Calls a method there and returns its result. It may take any time, also behind a proxy that cuts long requests: the
 * answer is asked for again until it is there.
 */
export async function postToWorker(request: {
  readonly find: FindNode;
  readonly label: string;
  readonly token: string;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  /** Ends the call there too, unless the reason is a `StoppedWaitingError`. */
  readonly signal: AbortSignal | undefined;
  readonly named?: NamedCall | undefined;
  /** How long to go on asking when nothing is heard of that machine. */
  readonly silenceMs: number;
  /** Hears when nothing is heard of it any more, and when something is again. */
  readonly onConnection?: ((isThere: boolean) => void) | undefined;
  /** Hears when it waits for an answer of the user there, and when it has that. */
  readonly onAsking?: ((isAsking: boolean) => void) | undefined;
  /** The error for a request that never got through, so that another machine can take it. */
  readonly unreached: (err: unknown) => Error;
  /** The error for one that did, and of which nobody knows what has become. */
  readonly lost: () => Error;
}): Promise<unknown> {
  const { find, label, token, method, params, signal, named, silenceMs, onConnection, onAsking, unreached, lost } = request;
  try {
    return await callOtherService(lineTo(find), {
      method,
      params,
      token,
      signal,
      named,
      silenceMs,
      onConnection,
      onAsking,
      mayHaveArrived: mayBeThere,
      isHopeless: (err) => err instanceof TooLargeError || err instanceof NotListedError,
    });
  } catch (err) {
    // Stopped, it is not for another machine to take over.
    if (signal?.aborted) throw lost();
    if (err instanceof RefusedThereError) {
      if (err.status === 401) throw unreached(new Error(`${label} does not accept the access token stored for it here.`));
      // It was done there and its answer is gone, or the end of GoodVibes there cut it off.
      if (err.code === 'DONE_ALREADY' || err.code === 'CUT_OFF_BY_END') throw lost();
      const said = err.said ?? `${label} refused this: ${err.message}.`;
      const why = err.code === 'STEP_GIVEN_UP' ? new RefusedError('STEP_GIVEN_UP', said) : new Error(said);
      // Of a call that goes in parts nothing runs there before it is whole.
      const wentInParts = Buffer.byteLength(JSON.stringify({ method, params }), 'utf8') > MAX_RPC_BODY_BYTES;
      throw wentInParts && (err.status ?? 0) < 500 ? unreached(why) : why;
    }
    // Another machine may only take the work over when this one never got it, or it would be done twice.
    throw err instanceof LostAnswerError || mayBeThere(err) ? lost() : unreached(err);
  }
}

/** Tells that machine to end the call with this name. False when it can't be reached at the moment. */
export async function stopThere(find: FindNode, token: string, callId: string): Promise<boolean> {
  try {
    await callOtherService(lineTo(find), { method: 'calls.stop', params: { callId }, token, mayHaveArrived, silenceMs: 0 });
    return true;
  } catch (err) {
    // One that refuses it would do so every time.
    return err instanceof RefusedThereError && (err.code !== undefined || err.status === 401);
  }
}
