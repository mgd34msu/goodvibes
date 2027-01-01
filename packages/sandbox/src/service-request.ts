import { freeMemory } from './free-memory.ts';
import { boundedPieces, NoAnswerError, pinnedHttpRequestAnyAddress, UnreadableAnswerError, wasNeverSent } from './ssrf.ts';
import { requestUntilSilent } from './idle-timeout-request.ts';

export interface ServiceRequest {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string | undefined;
  /** The checked addresses of the host. */
  readonly addresses: readonly string[];
  readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  /** Ends the request for whoever doesn't want to wait any longer. */
  readonly stop?: AbortSignal | undefined;
}

/** Makes a request to a service that a person has an account at. It may take as long as something still comes. */
export function requestFromService(service: string, url: URL, { addresses, fetchImpl, stop, body, ...rest }: ServiceRequest): Promise<Response> {
  const request = { ...rest, ...(body === undefined ? {} : { body }) };
  return requestUntilSilent(
    service,
    (signal) => (fetchImpl === fetch
      ? pinnedHttpRequestAnyAddress(url, addresses, { ...request, signal, isPacked: true })
      : fetchImpl(url.toString(), { ...request, signal, redirect: 'error' })),
    stop,
  );
}

/** An address of GoodVibes on another computer. */
export interface OtherService {
  /** What it is called in an error. */
  readonly name: string;
  readonly url: URL;
  /** The checked addresses of the host. */
  readonly addresses: readonly string[];
  readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
  /** Used instead of a request to one of the addresses. */
  readonly fetchImpl?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
  /** For many requests one after the other, as `PinnedRequestInit` has it. */
  readonly keepsConnection?: boolean | undefined;
}

/** Makes requests to it that last as long as the connection does. An answer may be as long as there is memory for it. */
export function requestsToOther(service: OtherService): (path: string, init: RequestInit) => Promise<Response> {
  const { name, url, addresses, requestFn = pinnedHttpRequestAnyAddress, fetchImpl, keepsConnection } = service;
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  return async (path, init) => {
    const resp = fetchImpl
      ? await fetchImpl(`${base}${path}`, { redirect: 'error', ...init })
      : await requestFn(new URL(`${base}${path}`), addresses, {
        method: init.method,
        headers: init.headers as Record<string, string> | undefined,
        body: init.body as string | Uint8Array | undefined,
        signal: init.signal ?? undefined,
        isOpenEnded: true,
        keepsConnection,
      });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`${name} sends GoodVibes on to another address (HTTP ${resp.status}). Enter the address it really has.`);
    }
    if (!resp.body) return resp;
    const pieces = boundedPieces(resp, freeMemory() / 4, `The answer of ${name}`);
    const bounded = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const { done, value } = await pieces.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: async () => {
        await pieces.return(undefined);
        await resp.body?.cancel();
      },
    }, { highWaterMark: 0 });
    return new Response(bounded, { status: resp.status, headers: resp.headers });
  };
}

/** Whether what was asked for may be under way although no answer came. */
export const mayHaveArrived = (err: unknown): boolean => isWithoutAnswer(err) && !wasNeverSent(err);

function isWithoutAnswer(err: unknown): boolean {
  // `fetch` tells every trouble with the connection as a TypeError.
  return err instanceof NoAnswerError || err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError');
}

/** What an error of such a request says. What it was to make or to change can have been done although no answer came, or none that can be read. */
export function whyServiceFailed(err: unknown, isChange: boolean): string {
  const said = err instanceof Error ? err.message : String(err);
  const isUnreadable = err instanceof UnreadableAnswerError;
  if (!isChange || !(isUnreadable || isWithoutAnswer(err)) || wasNeverSent(err)) return said;
  return `${(isUnreadable ? err.what : said).replace(/\.$/, '')}. It may have been done there all the same: look before you try again.`;
}
