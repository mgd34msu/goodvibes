/** The one stream in which an OpenCode server names what happens in all of its sessions. */
import { discardBody, refusalOf, type OpenCodeGeneration, type OpenCodeServer } from './session-controls.ts';

/** A longer event is dropped: a picture a tool gave back can come inside one. */
const MAX_EVENT_CHARS = 32 * 1024 * 1024;

export interface OpenCodeEvent {
  readonly type: string;
  /** What OpenCode 1 calls the `properties` of an event. */
  readonly data: Readonly<Record<string, unknown>>;
}

const EVENT_ROUTES: Record<OpenCodeGeneration, string> = { v1: '/event', v2: '/api/event' };

/**
 * Opens the stream and hands on each event as it comes. Resolves once the server sends to it; `ended`
 * resolves when it does no longer. Nothing sent before or between two streams comes again.
 */
export async function openOpenCodeEvents(
  server: OpenCodeServer,
  generation: OpenCodeGeneration,
  onEvent: (event: OpenCodeEvent) => void,
  opening: AbortSignal,
  closing: AbortSignal,
): Promise<{ readonly ended: Promise<void> }> {
  // Bun would end a stream that is quiet for five minutes.
  const request: RequestInit & { readonly timeout: false } = {
    method: 'GET',
    redirect: 'error',
    timeout: false,
    headers: { ...server.headers, accept: 'text/event-stream' },
    signal: closing,
  };
  const answer = server.fetchImpl(`${server.baseClean}${EVENT_ROUTES[generation]}`, request);
  const response = await orAborted(answer, opening);
  if (!response.ok) throw new Error(`OpenCode did not open its stream of events (${await refusalOf(response)}).`);
  const { body } = response;
  if (!body || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    await discardBody(response);
    throw new Error('OpenCode did not open its stream of events.');
  }
  return { ended: readData(body, (text) => readEvent(text, onEvent)).catch(() => {}) };
}

/** The answer, unless `signal` is aborted first; a stream that opens later is closed again. */
async function orAborted(answer: Promise<Response>, signal: AbortSignal): Promise<Response> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = (): void => { aborted.reject(signal.reason); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([answer, aborted.promise]);
  } catch (err) {
    void answer.then(discardBody, () => {});
    throw err;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Hands on what stands in each `data:` line of a stream of events. */
export async function readData(body: ReadableStream<Uint8Array>, onData: (text: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let line = '';
  let isTooLong = false;
  const reader = body.getReader();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    const parts = decoder.decode(chunk.value, { stream: true }).split('\n');
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        if (!isTooLong && line.startsWith('data:')) onData(line.slice('data:'.length));
        line = '';
        isTooLong = false;
      }
      isTooLong ||= line.length + part.length > MAX_EVENT_CHARS;
      line = isTooLong ? '' : line + part;
    }
  }
}

function readEvent(text: string, onEvent: (event: OpenCodeEvent) => void): void {
  let event: unknown;
  try {
    event = JSON.parse(text);
  } catch {
    return;
  }
  if (typeof event !== 'object' || event === null || !('type' in event)) return;
  const { type } = event;
  const data = 'data' in event ? event.data : 'properties' in event ? event.properties : undefined;
  if (typeof type !== 'string' || typeof data !== 'object' || data === null) return;
  onEvent({ type, data: data as Readonly<Record<string, unknown>> });
}
