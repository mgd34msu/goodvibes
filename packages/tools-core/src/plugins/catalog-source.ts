/** Reads a catalog of plugins from the web or from a file. `parseMarketplaceIndex` checks what is in it. */
import { statSync } from 'node:fs';
import { readableErrorBody, refusal } from '@goodvibes/contracts';
import {
  KeptInMemory,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  readFittingText,
  requestUntilSilent,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { readRegularFileNoFollow } from './trust.ts';

const MAX_REASON_BYTES = 16 * 1024;

/** Why a place on the web, which is asked without a key, has not given out what should be there. */
export async function whyNotGiven(resp: Response, host: string, what: string): Promise<Error> {
  const { status } = resp;
  const said = readableErrorBody((await readBoundedTextStream(resp, MAX_REASON_BYTES)).text);
  if (status === 404 || status === 410) return new Error(`There is no ${what} at this address (HTTP ${status}).`);
  if (status === 401) return new Error(`There is no ${what} at this address, or it is not public (HTTP 401).`);
  if (status === 429 || status >= 500) return refusal(host, status, said);
  return new Error(`${host} does not give out the ${what} (HTTP ${status})${said ? `: ${said}` : '.'}`);
}

/** Where an answer leads on to, in words. */
export const leadsOn = (resp: Response, from: URL): string => {
  const location = resp.headers.get('location');
  const to = location && URL.canParse(location, from) ? new URL(location, from) : undefined;
  return to ? `This address leads on to ${to.origin}${to.pathname}` : 'This address leads on to another one';
};

export interface CatalogFetchOptions {
  readonly stop?: AbortSignal | undefined;
  readonly requireHttps?: boolean | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly request?: typeof pinnedHttpRequestAnyAddress | undefined;
}

/** A catalog of any size, and as long as something still comes of it. */
export async function fetchCatalog(address: string, { stop, requireHttps, dnsLookupFn, request = pinnedHttpRequestAnyAddress }: CatalogFetchOptions = {}): Promise<unknown> {
  const host = URL.canParse(address) ? new URL(address).hostname : address;
  const resp = await requestUntilSilent(host, async (signal) => {
    const { url, addresses } = await resolveSafePublicDestination(address, dnsLookupFn, { requireHttps });
    return request(url, addresses, { method: 'GET', headers: { accept: 'application/json' }, isPacked: true, signal });
  }, stop);
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`${leadsOn(resp, new URL(address))}. If you trust that one, enter it instead.`);
  }
  if (!resp.ok) throw await whyNotGiven(resp, host, 'catalog');
  return catalogIn(await readFittingText(resp, 'The catalog'), `What ${host} gives at this address`);
}

export function readCatalogFile(path: string): unknown {
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file?.isFile()) throw new Error(`There is no file "${path}".`);
  new KeptInMemory('The catalog').add(file.size);
  return catalogIn(readRegularFileNoFollow(path).toString('utf8'), 'This file');
}

function catalogIn(text: string, where: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${where} is no catalog of plugins: a catalog is JSON.`);
  }
}
