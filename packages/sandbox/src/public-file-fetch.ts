import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { pinnedHttpRequestAnyAddress, resolveSafePublicDestination } from './ssrf.ts';
import { requestUntilSilent } from './idle-timeout-request.ts';

const LEADS_ON: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

async function answerOf(address: string, signal: AbortSignal): Promise<Response> {
  let next = address;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const { url, addresses } = await resolveSafePublicDestination(next, undefined, { signal });
    const answer = await pinnedHttpRequestAnyAddress(url, addresses, { signal, headers: { 'user-agent': `GoodVibes/${GOODVIBES_VERSION}` } });
    const location = answer.headers.get('location');
    if (!LEADS_ON.has(answer.status) || !location) return answer;
    await answer.body?.cancel().catch(() => {});
    next = new URL(location, url).toString();
  }
  throw new Error(`It leads on to another address more than ${MAX_REDIRECTS} times.`);
}

export interface PublicFile {
  /** What its server says it is, without the character set. */
  readonly mimeType: string;
  /** The content as it comes. Whoever stops reading ends the connection. */
  readonly pieces: AsyncIterable<Uint8Array>;
}

/** What a request or an answer brings, as it comes. Bun fails at `for await` over a body itself when all of it was there before the reading begins. */
export async function* piecesOfBody(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (let read = await reader.read(); !read.done; read = await reader.read()) yield read.value;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Gets a file from a public address, for as long as something still comes. */
export async function fetchPublicFile(address: string, stop?: AbortSignal): Promise<PublicFile> {
  const resp = await requestUntilSilent('Its server', (signal) => answerOf(address, signal), stop);
  if (!resp.ok || !resp.body) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`Its server answered with HTTP ${resp.status}.`);
  }
  return { mimeType: resp.headers.get('content-type')?.split(';', 1)[0]!.trim().toLowerCase() ?? '', pieces: piecesOfBody(resp.body) };
}
