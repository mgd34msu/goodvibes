import {
  assertSafeServiceBaseUrl,
  NoAnswerError,
  pinnedHttpRequestAnyAddress,
  resolveSafeServiceDestination,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { APIConnectionError, APIError, APIUserAbortError, TypeSafeError, type Fetch, type SystemOneRequest, type SystemOneResult, type Questions } from './wire-types.ts';
import type { JudgmentConfig } from './config.ts';
import { JudgmentContextLimitError, JudgmentError } from './errors.ts';
import { recordingRequestIds } from './request-id.ts';
import { interruptible, transientStatus } from './retry.ts';

export function toJudgmentError(error: unknown): JudgmentError {
  // Thrown values can trap prototype inspection or known-error property reads.
  // A classifier failure is itself local, never evidence of a provider outage.
  try { return classifyJudgmentError(error); }
  catch { return new JudgmentError('internal', 'The decision client failed internally. The operation has stopped.'); }
}

/** How servers with the chat completions API say that a request is longer than their model reads. */
const TOO_LONG_WORDING = /context_length_exceeded|exceed_context_size|maximum context length|exceeds the (?:available |model'?s? )?(?:maximum )?context/i;

function classifyJudgmentError(error: unknown): JudgmentError {
  if (error instanceof JudgmentError) return error.kind === 'internal'
    ? new JudgmentError('internal', 'The decision client failed internally. The operation has stopped.',
      error.lineage === undefined ? {} : { lineage: error.lineage }) : error;
  if (error instanceof APIUserAbortError) {
    return new JudgmentError('aborted', 'the judgment call was cancelled');
  }
  if (error instanceof APIError) {
    const { status, requestId } = error;
    const body = error.body;
    const detail = body && typeof body === 'object' && 'detail' in body ? body.detail : undefined;
    if (status === 400 && detail && typeof detail === 'object' && 'error_type' in detail && detail.error_type === 'max_tokens_exceeded'
      || (status === 400 || status === 413) && TOO_LONG_WORDING.test(typeof body === 'string' ? body : JSON.stringify(body) ?? '')) {
      return new JudgmentContextLimitError(requestId === undefined ? {} : { requestId });
    }
    const kind = transientStatus(status) ? 'unavailable' : 'rejected';
    return new JudgmentError(kind, `the decision model's server answered with HTTP ${status}`, {
      status,
      ...(requestId === undefined ? {} : { requestId }),
    });
  }
  if (error instanceof APIConnectionError) {
    return new JudgmentError('unavailable', 'the decision model could not be reached');
  }
  if (error instanceof TypeSafeError) {
    return new JudgmentError('invalid-request', 'the settings of the decision model make no valid request');
  }
  return new JudgmentError('internal', 'The decision client failed internally. The operation has stopped.');
}

/** Largest response body read from the decision endpoint; a decision answer is a few kilobytes. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

class ResponseTooLargeError extends Error {
  constructor(readonly maxBytes: number) { super(`the decision model's answer had more than ${maxBytes} bytes`); }
}

/**
 * The body as text, read up to `maxBytes`: a larger body is cancelled and is a
 * connection failure naming the cap, so an endpoint cannot make this process
 * hold an unbounded answer.
 */
async function readTextBounded(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  if (!response.headers.has('transfer-encoding')) {
    const rawLength = response.headers.get('content-length')?.trim();
    if (rawLength && /^\d+$/.test(rawLength)) {
      const declared = Number(rawLength);
      if (!Number.isSafeInteger(declared) || declared > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new ResponseTooLargeError(maxBytes);
      }
    }
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  let completed = false;
  let cancelled = false;
  const onAbort = () => {
    cancelled = true;
    void reader.cancel().catch(() => undefined);
  };
  if (signal?.aborted) {
    cancelled = true;
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    throw signal.reason ?? new APIUserAbortError();
  }
  signal?.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      received += value.byteLength;
      if (received > maxBytes) {
        cancelled = true;
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError(maxBytes);
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!completed && !cancelled) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

/** A request body already serialized by the caller, sent as is. */
export class PreparedBody {
  constructor(readonly text: string) {}
}

/** One wire request, owned by the caller's cancellation/deadline signal. */
export async function requestWithoutDeadline(
  config: JudgmentConfig, method: 'GET' | 'POST', path: string, signal: AbortSignal,
  body?: unknown, extraHeaders?: Readonly<Record<string, string>>,
  onDispatch?: () => void,
): Promise<unknown> {
  if (signal.aborted) throw new APIUserAbortError();
  // Local request construction is not a network failure. Only the actual
  // fetch/body-read boundary below may produce a connection error.
  const url = `${config.endpoint.baseURL.replace(/\/+$/, '')}${path}`;
  const useRealSocket = !config.fetch || config.fetch === globalThis.fetch;
  let pinnedDest: ResolvedDestination | undefined;
  try {
    assertSafeServiceBaseUrl(url, 'judgment endpoint');
  } catch {
    throw new JudgmentError('invalid-request', 'Blocked unsafe judgment endpoint');
  }
  if (useRealSocket || config.dnsLookupFn !== undefined) {
    try {
      signal.throwIfAborted();
      pinnedDest = await interruptible(
        resolveSafeServiceDestination(url, 'judgment endpoint', {
          ...(config.dnsLookupFn ? { dnsLookupFn: config.dnsLookupFn } : {}),
        }),
        signal,
      );
    } catch (err) {
      if (signal.aborted) throw new APIUserAbortError(undefined, { cause: err });
      const msg = err instanceof Error ? err.message : '';
      if (
        !(err instanceof NoAnswerError)
        && !/DNS resolution failed/i.test(msg)
        && /Blocked\b.*(?:metadata|private|restricted|loopback)/i.test(msg)
      ) {
        throw new JudgmentError('invalid-request', 'Blocked unsafe judgment endpoint');
      }
      throw new APIConnectionError("the name of the decision model's server was not found", { cause: err });
    }
  }
  const bodyText = body === undefined ? undefined : (body instanceof PreparedBody ? body.text : JSON.stringify(body));
  const headers: Record<string, string> = {
    ...extraHeaders,
    ...(config.endpoint.authentication !== 'none' && config.endpoint.apiKey ? { Authorization: `Bearer ${config.endpoint.apiKey}` } : {}),
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  const init = {
    method, redirect: 'error' as const, signal,
    headers,
    ...(bodyText === undefined ? {} : { body: bodyText }),
  };
  const base: Fetch = useRealSocket && pinnedDest && pinnedDest.addresses.length > 0
    ? async () => {
        onDispatch?.();
        const pinnedHeaders: Record<string, string> = bodyText !== undefined
          ? { ...headers, 'Content-Length': String(Buffer.byteLength(bodyText, 'utf8')) }
          : headers;
        return await pinnedHttpRequestAnyAddress(pinnedDest!.url, pinnedDest!.addresses, {
          method,
          headers: pinnedHeaders,
          ...(bodyText !== undefined ? { body: bodyText } : {}),
          signal,
        });
      }
    : (input, reqInit) => {
        onDispatch?.();
        const customFetch = config.fetch ?? globalThis.fetch;
        return customFetch(input, reqInit);
      };
  let response: Response;
  let text: string;
  try {
    signal.throwIfAborted();
    const fetchPromise = recordingRequestIds(base)(url, init).then((res) => {
      if (signal.aborted) {
        void res.body?.cancel().catch(() => undefined);
      }
      return res;
    });
    response = await interruptible(fetchPromise, signal);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new JudgmentError('rejected', `Redirect rejected for judgment endpoint (HTTP ${response.status})`, {
        status: response.status,
        reason: 'endpoint-status',
      });
    }
    text = await interruptible(readTextBounded(response, MAX_RESPONSE_BYTES, signal), signal);
  } catch (error) {
    if (error instanceof JudgmentError) throw error;
    if (signal.aborted) throw new APIUserAbortError(undefined, { cause: error });
    throw new APIConnectionError(error instanceof ResponseTooLargeError ? error.message : 'the decision model could not be reached', { cause: error });
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  if (!response.ok) throw APIError.fromResponse(response.status, parsed, response.headers);
  if (parsed === null || typeof parsed !== 'object') throw new JudgmentError('invalid-response', 'the decision model gave no answer that can be read');
  return parsed;
}

export async function systemOneWithoutDeadline<Q extends Questions>(
  config: JudgmentConfig, request: SystemOneRequest<Q> | PreparedBody, signal: AbortSignal,
  extraHeaders?: Readonly<Record<string, string>>,
  onDispatch?: () => void,
): Promise<SystemOneResult<Q>> {
  return await requestWithoutDeadline(config, 'POST', '/v1/systemone', signal, request, extraHeaders, onDispatch) as SystemOneResult<Q>;
}
