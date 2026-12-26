import { unrefTimer } from './spawn.ts';

/** When nothing at all came for this long, the connection counts as broken. */
export const SILENCE_MS = 60_000;

/**
 * A request that may take as long as it needs while something still comes, however slowly. `who` is asked; the error
 * says so when it falls silent. Only the waiting counts: whoever reads the answer may take its time.
 */
export async function requestUntilSilent(
  who: string,
  request: (signal: AbortSignal) => Promise<Response>,
  stop?: AbortSignal,
): Promise<Response> {
  const silence = new AbortController();
  const signal = stop ? AbortSignal.any([silence.signal, stop]) : silence.signal;
  const listening = <T>(answer: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    const end = (): void => reject(signal.reason);
    const timer = setTimeout(() => silence.abort(new DOMException(`${who} did not answer for a minute`, 'TimeoutError')), SILENCE_MS);
    unrefTimer(timer);
    if (signal.aborted) end();
    else signal.addEventListener('abort', end, { once: true });
    answer.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
    });
  });
  const resp = await listening(request(signal));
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
