import { unrefTimer } from '@goodvibes/contracts';

/**
 * A request that may take as long as it needs: it only ends when nothing at all has come for `quietMs`, neither an
 * answer nor a further piece of it.
 */
export async function untilSilent(ask: (signal: AbortSignal) => Promise<Response>, quietMs: number, stopped?: AbortSignal): Promise<Response> {
  const silence = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = (): void => clearTimeout(timer);
  const heard = (): void => {
    end();
    timer = setTimeout(() => silence.abort(new DOMException('Nothing came any more', 'TimeoutError')), quietMs);
    unrefTimer(timer);
  };
  heard();
  try {
    const resp = await ask(stopped ? AbortSignal.any([silence.signal, stopped]) : silence.signal);
    end();
    if (!resp.body) return resp;
    const reader = resp.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        heard();
        try {
          const { done, value } = await reader.read();
          if (value) controller.enqueue(value);
          if (done) controller.close();
        } catch (err) {
          controller.error(err);
        }
        // Until more is asked for, nobody waits.
        end();
      },
      async cancel(reason) {
        end();
        await reader.cancel(reason);
      },
    }, { highWaterMark: 0 });
    return new Response(body, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
  } catch (err) {
    end();
    throw err;
  }
}
