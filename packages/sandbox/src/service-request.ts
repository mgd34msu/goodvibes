import { NoAnswerError, pinnedHttpRequestAnyAddress, wasNeverSent } from './ssrf.ts';
import { requestUntilSilent } from './until-silent.ts';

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

function isWithoutAnswer(err: unknown): boolean {
  // `fetch` tells every trouble with the connection as a TypeError.
  return err instanceof NoAnswerError || err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError');
}

/** What an error of such a request says. What it was to make or to change can have been done although no answer came. */
export function whyServiceFailed(err: unknown, isChange: boolean): string {
  const said = err instanceof Error ? err.message : String(err);
  if (!isChange || !isWithoutAnswer(err) || wasNeverSent(err)) return said;
  return `${said.replace(/\.$/, '')}. It may have been done there all the same: look before you try again.`;
}
