import { unsentTo } from '@goodvibes/sandbox';

/** So much is made ahead of the client. */
const AT_ONCE_BYTES = 8 * 1024 * 1024;
const LONGEST_WAIT_MS = 250;

const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * `Bun.serve` takes an answer that comes in parts as fast as it is made, and keeps in memory what the client has not
 * read yet. A large answer for a slow line would fill the memory. Here it is made no faster than the client reads:
 * after some of it, the system is asked how much of it has still to go out.
 */
export function heldForSlowClient(answer: Response, client: { readonly address: string; readonly port: number } | null): Response {
  if (!answer.body || !client) return answer;
  const unsent = unsentTo(client.address, client.port);
  const reader = answer.body.getReader();
  let hasLeft = false;
  let sinceLook = 0;
  let most = 0;
  const untilSent = async (): Promise<void> => {
    const from = performance.now();
    while (!hasLeft) {
      const bytes = unsent() ?? 0;
      most = Math.max(most, bytes);
      // The system is given more as soon as it has room. Half empty, nothing waits in front of it.
      if (bytes <= most / 2) return;
      await pause(Math.min(LONGEST_WAIT_MS, Math.max(1, (performance.now() - from) / 20)));
    }
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (sinceLook >= AT_ONCE_BYTES) {
          // What was handed over last is on its way only after this
          await pause(0);
          await untilSent();
          sinceLook = 0;
        }
        const { done, value } = await reader.read();
        if (done) return controller.close();
        sinceLook += value.byteLength;
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      hasLeft = true;
      await reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(body, answer);
}
