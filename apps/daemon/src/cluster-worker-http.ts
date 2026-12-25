/** Requests to a machine whose access token was set by hand, which need no link between the machines. */
import type { ClusterNodeRecord } from '@goodvibes/mod-cluster';
import {
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequest,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
} from '@goodvibes/sandbox';

/** The errors of a request that never got through. */
const UNSENT_CODES: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED', 'ConnectionRefused', 'FailedToOpenSocket', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'EADDRNOTAVAIL',
]);

/** Calls a method there and returns its result. */
export async function postToWorker(request: {
  readonly node: ClusterNodeRecord;
  readonly token: string;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
  /** The error for a request that never got through, so that another machine can take it. */
  readonly unreached: (err: unknown) => Error;
  /** The error for one that did, and of which nobody knows what has become. */
  readonly lost: () => Error;
}): Promise<unknown> {
  const { node, token, method, params, signal, unreached, lost } = request;
  let url: URL;
  let addresses: readonly string[];
  try {
    const resolved = await resolveSafeServiceDestination(node.endpoint, `cluster node "${node.label}" endpoint`);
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
    url = new URL(`${resolved.url.origin}${resolved.url.pathname.replace(/\/+$/, '')}/api/rpc`);
    addresses = resolved.addresses;
  } catch (err) {
    throw unreached(err);
  }
  let resp: Response | undefined;
  let unsent: unknown = new Error(`No address is known for "${node.label}"`);
  for (const address of addresses) {
    try {
      resp = await pinnedHttpRequest(url, address, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ method, params }),
        signal,
      });
      break;
    } catch (err) {
      // Only a request that never got through may go to the next address, or the work would be done twice.
      if (!UNSENT_CODES.has((err as { readonly code?: unknown } | undefined)?.code)) throw lost();
      unsent = err;
    }
  }
  if (!resp) throw unreached(unsent);
  if (resp.status === 401) throw unreached(new Error(`Cluster worker "${node.id}" returned HTTP 401`));
  if (!resp.ok) throw new Error(`Cluster worker "${node.id}" returned HTTP ${resp.status}`);
  let answer: unknown;
  try {
    answer = await readBoundedJsonStrict(resp, 2 * 1024 * 1024, 'Cluster workflow step response');
  } catch {
    throw lost();
  }
  return answer && typeof answer === 'object' && 'result' in answer ? answer.result : answer;
}
