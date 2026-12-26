/** The one stream in which an OpenCode server names what happens in all of its sessions. */
import { unrefTimer } from '@goodvibes/contracts';
import { discardBody, refusalOf, type OpenCodeGeneration, type OpenCodeServer } from './session-controls.ts';

export interface OpenCodeEvent {
  readonly id?: string | undefined;
  readonly type: string;
  /** What OpenCode 1 calls the `properties` of an event. */
  readonly data: Readonly<Record<string, unknown>>;
}

const EVENT_ROUTES: Record<OpenCodeGeneration, string> = { v1: '/event', v2: '/api/event' };
/**
 * OpenCode 1 sends a sign of life every 10 seconds, and 2 every 15. A network that is gone does not end the
 * connection; without this it would look like a server that has nothing to say.
 */
export const QUIET_LIMIT_MS = 60_000;

/**
 * Opens the stream and hands on each event as it comes. Resolves once the server sends to it; `ended`
 * resolves when it does no longer. Nothing sent before or between two streams comes again: `onOpened`
 * reads what that was, once the stream has begun and before the first of its events is handed on.
 */
export async function openOpenCodeEvents(
  server: OpenCodeServer,
  generation: OpenCodeGeneration,
  onEvent: (event: OpenCodeEvent) => void,
  opening: AbortSignal,
  closing: AbortSignal,
  onOpened?: () => Promise<void>,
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
  const response = await openedOrAborted(answer, opening);
  if (!response.ok) throw new Error(`OpenCode did not open its stream of events (${await refusalOf(response)}).`);
  const { body } = response;
  if (!body || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    await discardBody(response);
    throw new Error('OpenCode did not open its stream of events.');
  }
  const reading = readData(body, (text) => readEvent(text, onEvent), { onBegin: onOpened, quietLimitMs: QUIET_LIMIT_MS });
  return { ended: reading.catch(() => {}) };
}

/** The answer, unless `signal` is aborted first; a stream that opens later is closed again. */
export async function openedOrAborted(answer: Promise<Response>, signal: AbortSignal): Promise<Response> {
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

export interface ReadDataOptions {
  /** What it returns is awaited before the first line. */
  readonly onBegin?: (() => Promise<void> | undefined) | undefined;
  /** Ends the reading, without an error. */
  readonly closing?: AbortSignal | undefined;
  /** How long nothing may come before the connection counts as broken. */
  readonly quietLimitMs?: number | undefined;
}

/** Hands on what stands in each `data:` line of a stream of events, however long the line is. */
export async function readData(
  body: ReadableStream<Uint8Array>,
  onData: (text: string) => void,
  { onBegin, closing, quietLimitMs }: ReadDataOptions = {},
): Promise<void> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  const close = (): void => { void reader.cancel().catch(() => {}); };
  const isClosed = (): boolean => closing?.aborted === true;
  const readNext = async (): ReturnType<typeof reader.read> => {
    if (quietLimitMs === undefined) return reader.read();
    const quiet = setTimeout(close, quietLimitMs);
    unrefTimer(quiet);
    try {
      return await reader.read();
    } finally {
      clearTimeout(quiet);
    }
  };
  let line = '';
  let hasBegun = onBegin === undefined;
  /** What has come is handed on at once: with a pause between the lines, the end could come first. */
  const readLine = (): Promise<void> | undefined => {
    const whole = line;
    line = '';
    if (!whole.startsWith('data:')) return undefined;
    const handOn = (): void => { onData(whole.slice('data:'.length)); };
    const beginning = hasBegun ? undefined : onBegin?.();
    hasBegun = true;
    if (beginning) return beginning.then(() => { if (!isClosed()) handOn(); });
    handOn();
    return undefined;
  };
  closing?.addEventListener('abort', close, { once: true });
  if (isClosed()) close();
  try {
    for (let chunk = await readNext(); !chunk.done && !isClosed(); chunk = await readNext()) {
      const [first = '', ...rest] = decoder.decode(chunk.value, { stream: true }).split('\n');
      line += first;
      for (const part of rest) {
        const beginning = readLine();
        if (beginning) await beginning;
        if (isClosed()) return;
        line = part;
      }
    }
    if (!isClosed()) await readLine();
  } catch (err) {
    if (!isClosed()) throw err;
  } finally {
    closing?.removeEventListener('abort', close);
    close();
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
  const id = 'id' in event && typeof event.id === 'string' ? event.id : undefined;
  onEvent({ id, type, data: data as Readonly<Record<string, unknown>> });
}
