/** Requests to a machine whose access token was set by hand, which need no link between the machines. */
import type { ClusterNodeRecord } from '@goodvibes/mod-cluster';
import {
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  wasNeverSent,
} from '@goodvibes/sandbox';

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
  if (addresses.length === 0) throw unreached(new Error(`No address is known for "${node.label}"`));
  const resp = await pinnedHttpRequestAnyAddress(url, addresses, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ method, params }),
    signal,
  }).catch((err: unknown) => {
    // Another machine may only take the work over when this one never got it, or it would be done twice.
    throw wasNeverSent(err) ? unreached(err) : lost();
  });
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
