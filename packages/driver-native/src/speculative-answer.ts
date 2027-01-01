/**
 * An answer that is begun before it is known that the message is over: the request that its turn would send, sent early by
 * a twin of the session, of which nothing is shown, kept or done. When the turn comes and its own first request is the same
 * to the letter, it goes on with this answer from its beginning, as if it had just asked for it. Else it asks by itself.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DriverTurnUsage } from '@goodvibes/driver-core';

interface ProviderRequest {
  readonly url: string;
  readonly body: unknown;
}
type Sends = (signal: AbortSignal | undefined) => Promise<Response>;

const isSame = (a: ProviderRequest, b: ProviderRequest): boolean =>
  a.url === b.url && (a.body === b.body || (
    a.body instanceof Uint8Array && b.body instanceof Uint8Array && Buffer.from(a.body).equals(b.body)
  ));

/** What comes of `work`, or the error of the signal when that is first. */
function orAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** An answer as it comes in, which can be read more than once, and also while it still comes. */
class KeptAnswer {
  private readonly pieces: Uint8Array[] = [];
  private end: { readonly problem?: unknown } | undefined;
  private more = Promise.withResolvers<void>();

  constructor(private readonly response: Response, body: ReadableStream<Uint8Array>) {
    void this.collect(body);
  }

  private async collect(body: ReadableStream<Uint8Array>): Promise<void> {
    try {
      const reader = body.getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        this.pieces.push(next.value);
        this.tell();
      }
      this.end = {};
    } catch (problem) {
      this.end = { problem };
    }
    this.tell();
  }

  private tell(): void {
    this.more.resolve();
    this.more = Promise.withResolvers();
  }

  open(signal: AbortSignal | undefined): Response {
    let next = 0;
    const { status, headers } = this.response;
    return new Response(new ReadableStream<Uint8Array>({
      pull: async (reader) => {
        while (next >= this.pieces.length && !this.end) await orAborted(this.more.promise, signal);
        signal?.throwIfAborted();
        const piece = this.pieces[next];
        next += 1;
        if (piece) reader.enqueue(piece);
        else if (this.end && 'problem' in this.end) throw this.end.problem;
        else reader.close();
      },
    }), { status, headers });
  }
}

export class AnswerAhead {
  /** Ends the twin. */
  private readonly twin = new AbortController();
  private readonly network = new AbortController();
  private asked: { readonly request: ProviderRequest; readonly answer: Promise<KeptAnswer | undefined> } | undefined;
  private isTaken = false;
  private readonly decided = new Map<string, Promise<unknown>>();
  private used: DriverTurnUsage | undefined;
  private dropped: Promise<DriverTurnUsage | undefined> | undefined;
  private readonly sent = Promise.withResolvers<void>();
  private ended: Promise<void> = Promise.resolve();

  /**
   * @param onDropped gets what it has used, when no turn has taken it over
   * @param now what the message says of the moment it is sent. The turn says the same, or its request would be another one.
   */
  constructor(private readonly onDropped: (usage: DriverTurnUsage) => void, readonly now?: string) {}

  /** Settles when the request is on its way, or when none will be. */
  get isOnItsWay(): Promise<void> {
    return this.sent.promise;
  }

  get wasAsked(): boolean {
    return this.asked !== undefined;
  }

  /** @param turn the turn of the twin, which ends with the first answer */
  run(turn: (signal: AbortSignal, onUsage: (usage: DriverTurnUsage) => void) => Promise<unknown>): void {
    this.ended = storage.run({ answer: this, isTwin: true }, () => turn(this.twin.signal, (usage) => { this.used = usage; }))
      // The turn that comes has the same problem, and says so
      .then(() => {}, () => {})
      .finally(() => this.sent.resolve());
  }

  /** For the turn that may take it over. */
  during<T>(work: () => Promise<T>): Promise<T> {
    return storage.run({ answer: this, isTwin: false }, work);
  }

  /** What the twin has let a model decide, the turn doesn't ask again. */
  once<T>(what: string, decide: () => Promise<T>): Promise<T> {
    const known = this.decided.get(what) as Promise<T> | undefined;
    if (known) return known;
    const made = decide();
    this.decided.set(what, made);
    made.catch(() => this.decided.delete(what));
    return made;
  }

  async ask(request: ProviderRequest, send: Sends, signal: AbortSignal | undefined): Promise<Response> {
    const response = send(this.network.signal);
    const answer = response.then((one) => (one.ok && one.body ? new KeptAnswer(one, one.body) : undefined), () => undefined);
    this.asked = { request, answer };
    this.sent.resolve();
    const kept = await orAborted(answer, signal);
    return kept ? kept.open(signal) : response;
  }

  async take(request: ProviderRequest, signal: AbortSignal | undefined): Promise<Response | undefined> {
    const { asked } = this;
    if (!asked || !isSame(asked.request, request) || this.isTaken || this.twin.signal.aborted) {
      void this.drop();
      return undefined;
    }
    this.isTaken = true;
    this.twin.abort();
    const stop = (): void => this.network.abort(signal?.reason);
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    return (await orAborted(asked.answer, signal))?.open(signal);
  }

  /** Nobody wants it any more. Gives what it has used, or nothing when a turn has taken it over. */
  async drop(): Promise<DriverTurnUsage | undefined> {
    if (this.isTaken) return undefined;
    return this.dropped ??= this.endUnused();
  }

  private async endUnused(): Promise<DriverTurnUsage | undefined> {
    this.twin.abort();
    this.network.abort();
    await this.ended;
    if (this.used) this.onDropped(this.used);
    return this.used;
  }
}

const storage = new AsyncLocalStorage<{ readonly answer: AnswerAhead; readonly isTwin: boolean }>();

/** Sends a request to a provider, unless the answer to it was begun ahead. */
export async function sendOrTake(request: ProviderRequest, send: Sends, signal: AbortSignal | undefined): Promise<Response> {
  const ahead = storage.getStore();
  if (ahead?.isTwin) return ahead.answer.ask(request, send, signal);
  return await ahead?.answer.take(request, signal) ?? send(signal);
}
