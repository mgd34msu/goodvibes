import { unrefTimer } from '@goodvibes/contracts';
import { isLongNumber } from '@goodvibes/redaction';

/** Many programs give up a request that is not answered at all for a while, so a call that lasts is answered with a stream. */
const STREAM_AFTER_MS = 5_000;
const SHOW_LIFE_EVERY_MS = 15_000;

type RpcId = string | number | null;

interface CallRequest {
  readonly id?: RpcId | undefined;
  readonly params?: unknown;
}

export interface GatewayCallContext {
  readonly signal: AbortSignal;
  readonly onProgress?: ((said: string, since?: number) => void) | undefined;
}

const field = (value: unknown, name: string): unknown =>
  (value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined);

const isRpcId = (value: unknown): boolean => typeof value === 'string' || typeof value === 'number' || isLongNumber(value);

/** The tool calls outside programs have running through the gateway. None has a time limit; the program can stop its own. */
export class GatewayCalls {
  private readonly running = new Map<string, AbortController>();

  /** `notifications/cancelled` from the program `owner` stands for. */
  cancel(owner: string, params: unknown): void {
    const id = field(params, 'requestId');
    if (isRpcId(id)) this.running.get(JSON.stringify([owner, id]))?.abort(new Error('The program stopped the call'));
  }

  async run(
    owner: string,
    asked: CallRequest,
    req: Request,
    canStream: boolean,
    work: (ctx: GatewayCallContext) => Promise<Response>,
  ): Promise<Response> {
    const ended = new AbortController();
    const leave = (): void => ended.abort(new Error('The program closed the connection'));
    req.signal.addEventListener('abort', leave, { once: true });
    if (req.signal.aborted) leave();
    const id = asked.id ?? null;
    const key = JSON.stringify([owner, id]);
    this.running.set(key, ended);

    const progressToken = field(field(asked.params, '_meta'), 'progressToken');
    let updates = 0;
    let lastSaid: string | undefined;
    let write: ((event: string) => void) | undefined;
    const tell = (message: string): void => {
      lastSaid = message;
      write?.(`event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ++updates, message },
      })}\n\n`);
    };
    const onProgress = (said: string, since?: number): void => tell(!said ? 'The server answers again'
      : since === undefined ? said : `${said} since ${new Date(since).toISOString().slice(11, 16)} UTC`);

    const answer = work({ signal: ended.signal, ...(isRpcId(progressToken) ? { onProgress } : {}) })
      .catch((err: unknown) => Response.json({
        jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      }, { headers: { 'cache-control': 'no-store' } }))
      .finally(() => {
        req.signal.removeEventListener('abort', leave);
        if (this.running.get(key) === ended) this.running.delete(key);
      });
    if (!canStream || !req.headers.get('accept')?.includes('text/event-stream')) return answer;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const lasts = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, STREAM_AFTER_MS, undefined);
      unrefTimer(timer);
    });
    const soon = await Promise.race([answer, lasts]).finally(() => clearTimeout(timer));
    if (soon) return soon;

    const encoder = new TextEncoder();
    let life: ReturnType<typeof setInterval> | undefined;
    const close = (): void => {
      clearInterval(life);
      write = undefined;
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        write = (event) => controller.enqueue(encoder.encode(event));
        life = setInterval(() => write?.(': running\n\n'), SHOW_LIFE_EVERY_MS);
        unrefTimer(life);
        write(': running\n\n');
        if (lastSaid !== undefined) tell(lastSaid);
        void answer.then((response) => response.text()).then((text) => {
          if (!write) return;
          write(`event: message\ndata: ${text}\n\n`);
          close();
          controller.close();
        });
      },
      cancel: () => {
        close();
        leave();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
    });
  }
}
