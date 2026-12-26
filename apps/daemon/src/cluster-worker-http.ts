/** Requests to a machine whose access token was set by hand, which need no link between the machines. */
import { randomBytes } from 'node:crypto';
import { MAX_RPC_BODY_BYTES, MAX_RPC_CALL_BYTES, RPC_PARTS_PATH } from '@goodvibes/contracts';
import type { ClusterNodeRecord } from '@goodvibes/mod-cluster';
import {
  freeMemory,
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  wasNeverSent,
} from '@goodvibes/sandbox';

const PART_BYTES = 512 * 1024;

const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

/** Calls a method there and returns its result. It may take as long as the connection stands. */
export async function postToWorker(request: {
  readonly node: ClusterNodeRecord;
  readonly token: string;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal | undefined;
  /** The error for a request that never got through, so that another machine can take it. */
  readonly unreached: (err: unknown) => Error;
  /** The error for one that did, and of which nobody knows what has become. */
  readonly lost: () => Error;
}): Promise<unknown> {
  const { node, token, method, params, signal, unreached, lost } = request;
  let base: string;
  let addresses: readonly string[];
  try {
    const resolved = await resolveSafeServiceDestination(node.endpoint, `cluster node "${node.label}" endpoint`, { signal });
    if (resolved.url.protocol === 'http:') {
      const isPrivateTarget = resolved.addresses.length > 0
        ? resolved.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
        : isRestrictedHost(resolved.url.hostname) && !isCloudMetadataHost(resolved.url.hostname);
      if (!isPrivateTarget) {
        throw new Error(
          `Refusing to send cluster bearerToken over cleartext http:// to public host "${resolved.url.hostname}"; use https://`,
        );
      }
    }
    base = `${resolved.url.origin}${resolved.url.pathname.replace(/\/+$/, '')}`;
    addresses = resolved.addresses;
  } catch (err) {
    // Stopped, it is not for another machine to take over.
    throw signal?.aborted ? lost() : unreached(err);
  }
  if (addresses.length === 0) throw unreached(new Error(`No address is known for "${node.label}"`));
  const post = (path: string, body: string | Uint8Array, contentType: string): Promise<Response> =>
    pinnedHttpRequestAnyAddress(new URL(`${base}${path}`), addresses, {
      method: 'POST', headers: { 'content-type': contentType, authorization: `Bearer ${token}` }, body, signal, isOpenEnded: true,
    });

  const refusesToken = (): Error => new Error(`${node.label} does not accept the access token stored for it here.`);

  /** Sends a call that does not fit into one request in parts, and returns what stands for it. */
  const sendParts = async (call: Uint8Array): Promise<string> => {
    const tooLong = (limit: number, isOlder: boolean): Error => new Error(
      `${node.label}${isOlder ? ' runs an earlier version of GoodVibes, which' : ''} takes at most ${limit / (1024 * 1024)} MB at once over its access token, `
      + `and this has ${megabytes(call.byteLength)} MB. ${isOlder ? 'Update GoodVibes there.' : 'Link the two machines, which has no such limit.'}`,
    );
    if (call.byteLength > MAX_RPC_CALL_BYTES) throw tooLong(MAX_RPC_CALL_BYTES, false);
    const id = randomBytes(24).toString('base64url');
    const count = Math.ceil(call.byteLength / PART_BYTES);
    for (let part = 0; part < count; part += 1) {
      const path = `${RPC_PARTS_PATH}?${new URLSearchParams({ id, part: String(part), of: String(count) }).toString()}`;
      const { status, body, ok } = await post(path, call.subarray(part * PART_BYTES, (part + 1) * PART_BYTES), 'application/octet-stream');
      await body?.cancel();
      if (status === 404 || status === 405) throw tooLong(MAX_RPC_BODY_BYTES, true);
      if (status === 401) throw refusesToken();
      if (!ok) throw new Error(`${node.label} answered with HTTP ${status}.`);
    }
    return JSON.stringify({ parts: { id, count } });
  };

  let body = JSON.stringify({ method, params });
  if (Buffer.byteLength(body, 'utf8') > MAX_RPC_BODY_BYTES) {
    // Nothing runs there before it is whole.
    body = await sendParts(new TextEncoder().encode(body)).catch((err: unknown) => { throw unreached(err); });
  }
  const resp = await post('/api/rpc', body, 'application/json').catch((err: unknown) => {
    // Another machine may only take the work over when this one never got it, or it would be done twice.
    throw wasNeverSent(err) ? unreached(err) : lost();
  });
  if (resp.status === 401) throw unreached(refusesToken());
  if (!resp.ok) {
    const refusal = await readBoundedJsonStrict(resp, 64 * 1024, 'Cluster workflow step response').catch(() => undefined);
    const reason = refusal && typeof refusal === 'object' && 'message' in refusal ? refusal.message : undefined;
    throw new Error(typeof reason === 'string' && reason ? reason : `${node.label} answered with HTTP ${resp.status}.`);
  }
  let answer: unknown;
  try {
    // What it has written may have any length that this machine has the memory for.
    answer = await readBoundedJsonStrict(resp, freeMemory() / 4, 'Cluster workflow step response');
  } catch {
    throw lost();
  }
  return answer && typeof answer === 'object' && 'result' in answer ? answer.result : answer;
}
