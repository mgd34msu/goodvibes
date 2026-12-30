/** Has a linked machine of the group do something, and gives what came of it. What is asked and what is answered may have any length. */
import { randomUUID } from 'node:crypto';
import { RefusedError, type RefusalCode } from '@goodvibes/contracts';
import { elapsedMs } from '@goodvibes/kernel';
import { z } from 'zod';

const CallFrameSchema = z.discriminatedUnion('what', [
  z.object({
    what: z.literal('ask'),
    id: z.string().min(1),
    name: z.string().min(1),
    params: z.unknown(),
    /** The name of what is to be done on a third machine, when the call is only passed on. */
    lane: z.string().min(1).optional(),
  }),
  z.object({
    what: z.literal('answer'),
    id: z.string().min(1),
    result: z.unknown().optional(),
    error: z.object({ message: z.string(), code: z.string().optional() }).optional(),
  }),
  /** Nobody waits for the answer any more. */
  z.object({ what: z.literal('stop'), id: z.string().min(1) }),
]);
export type GroupCallFrame = z.infer<typeof CallFrameSchema> & { readonly kind: 'group.call' };

type Handler = (params: unknown, nodeId: string, signal: AbortSignal) => Promise<unknown>;
/** Gives a frame to the link, and fails when there is none. What goes in one lane arrives in its order, and gets past what is long in another. */
type Send = (frame: GroupCallFrame, nodeId: string, lane: string) => void;

interface Asked {
  readonly nodeId: string;
  readonly at: number;
  readonly settle: (answer: { readonly result?: unknown; readonly error?: Error }) => void;
}

const linkLost = (message = 'The link to that machine was lost.'): Error => new RefusedError('LINK_LOST', message);

export class GroupCalls {
  private readonly asked = new Map<string, Asked>();
  private readonly handlers = new Map<string, Handler>();
  /** What is being done here for other machines, by machine and call. */
  private readonly running = new Map<string, AbortController>();
  private send: Send | undefined;

  /** `onAnswer` hears of every answer before it is given, and when that was asked, by `elapsedMs`. */
  constructor(private readonly onAnswer?: (nodeId: string, askedAt: number) => void) {}

  connect(send: Send): void {
    this.send = send;
  }

  disconnect(): void {
    this.send = undefined;
    for (const { settle } of [...this.asked.values()]) settle({ error: linkLost() });
    for (const stop of this.running.values()) stop.abort();
    this.running.clear();
  }

  handle(name: string, handler: Handler): () => void {
    this.handlers.set(name, handler);
    return () => {
      if (this.handlers.get(name) === handler) this.handlers.delete(name);
    };
  }

  call(nodeId: string, name: string, params: unknown, signal?: AbortSignal, lane = name): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const { send } = this;
    if (!send) return Promise.reject(linkLost());
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const stop = (): void => {
        asked.settle({ error: signal?.reason instanceof Error ? signal.reason : new Error('It was stopped') });
        try {
          send({ kind: 'group.call', what: 'stop', id }, nodeId, lane);
        } catch {
          // Without a link it hears of nothing.
        }
      };
      const asked: Asked = {
        nodeId,
        at: elapsedMs(),
        settle: ({ result, error }) => {
          this.asked.delete(id);
          signal?.removeEventListener('abort', stop);
          if (error) reject(error);
          else resolve(result);
        },
      };
      this.asked.set(id, asked);
      signal?.addEventListener('abort', stop, { once: true });
      try {
        send({ kind: 'group.call', what: 'ask', id, name, params, ...(lane === name ? {} : { lane }) }, nodeId, lane);
      } catch (err) {
        asked.settle({ error: linkLost(err instanceof Error ? err.message : String(err)) });
      }
    });
  }

  lost(nodeId: string): void {
    for (const asked of [...this.asked.values()]) if (asked.nodeId === nodeId) asked.settle({ error: linkLost() });
    for (const [key, stop] of this.running) if (key.startsWith(`${nodeId}\0`)) stop.abort();
  }

  receive(senderId: string, raw: unknown): void {
    const frame = CallFrameSchema.safeParse(raw).data;
    if (!frame) return;
    if (frame.what === 'ask') {
      void this.answer(senderId, frame);
      return;
    }
    if (frame.what === 'stop') {
      this.running.get(`${senderId}\0${frame.id}`)?.abort();
      return;
    }
    const asked = this.asked.get(frame.id);
    if (asked?.nodeId !== senderId) return;
    this.onAnswer?.(senderId, asked.at);
    const { error, result } = frame;
    if (!error) asked.settle({ result });
    // The codes are the same on every machine; what an app doesn't know it only shows.
    else asked.settle({ error: error.code === undefined ? new Error(error.message) : new RefusedError(error.code as RefusalCode, error.message) });
  }

  private async answer(nodeId: string, { id, name, params, lane = name }: Extract<z.infer<typeof CallFrameSchema>, { readonly what: 'ask' }>): Promise<void> {
    const key = `${nodeId}\0${id}`;
    const stop = new AbortController();
    this.running.set(key, stop);
    let said: Pick<Extract<GroupCallFrame, { readonly what: 'answer' }>, 'result' | 'error'>;
    try {
      const handler = this.handlers.get(name);
      if (!handler) throw new Error('That machine can\'t do this now.');
      said = { result: await handler(params, nodeId, stop.signal) };
    } catch (err) {
      said = { error: { message: err instanceof Error ? err.message : String(err), ...(err instanceof RefusedError ? { code: err.code } : {}) } };
    }
    this.running.delete(key);
    if (stop.signal.aborted) return;
    try {
      this.send?.({ kind: 'group.call', what: 'answer', id, ...said }, nodeId, lane);
    } catch {
      // The machine that asked hears of the lost link itself.
    }
  }
}
