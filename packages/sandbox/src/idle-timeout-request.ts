import { AsyncLocalStorage } from 'node:async_hooks';
import { unrefTimer } from './spawn.ts';

/** When nothing at all came for this long, the connection counts as broken. */
export const SILENCE_MS = 60_000;
const LOOK_MS = 5_000;

/** For the request under way: tells whether the other side has got more of it since it was asked last. */
const upload = new AsyncLocalStorage<{ hasMore?: (() => boolean) | undefined }>();

/** The other side can say nothing before it has the whole request, which takes a slow line long. */
export function sayWhatArrives(hasMore: () => boolean): void {
  const request = upload.getStore();
  if (request) request.hasMore = hasMore;
}

/**
 * A request that may take as long as it needs while something still comes, or goes out to a server that takes it, however
 * slowly. `who` is asked; the error says so when it falls silent. Only the waiting counts: whoever reads the answer may
 * take its time.
 */
export async function requestUntilSilent(
  who: string,
  request: (signal: AbortSignal) => Promise<Response>,
  stop?: AbortSignal,
): Promise<Response> {
  const silence = new AbortController();
  const signal = stop ? AbortSignal.any([silence.signal, stop]) : silence.signal;
  const sent: { hasMore?: (() => boolean) | undefined } = {};
  const listening = <T>(answer: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    const end = (): void => reject(signal.reason);
    let quietMs = 0;
    const timer = setInterval(() => {
      quietMs = sent.hasMore?.() ? 0 : quietMs + LOOK_MS;
      if (quietMs >= SILENCE_MS) silence.abort(new DOMException(`${who} did not answer for a minute`, 'TimeoutError'));
    }, LOOK_MS);
    unrefTimer(timer);
    if (signal.aborted) end();
    else signal.addEventListener('abort', end, { once: true });
    answer.then(resolve, reject).finally(() => {
      clearInterval(timer);
      signal.removeEventListener('abort', end);
    });
  });
  const resp = await listening(upload.run(sent, () => request(signal)));
  delete sent.hasMore;
  if (!resp.body) return resp;
  const reader = resp.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const { done, value } = await listening(reader.read());
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
  return new Response(body, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
}
