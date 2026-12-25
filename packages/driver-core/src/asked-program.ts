/** A program that is only asked something, over JSON-RPC with one message to a line. */
import { unrefTimer } from '@goodvibes/contracts';
import { Pace, stopChildGracefully } from '@goodvibes/sandbox';
import { createStderrRingBuffer, drainStream, NdjsonLineBuffer, sanitizeDriverErrorText } from './index.ts';
import { isLongJson, parseLongJson } from './long-json.ts';

type Json = Readonly<Record<string, unknown>>;

const MAX_LINE_CHARS = 128 * 1024 * 1024;
const STOP_GRACE_MS = 1_000;
const FORCED_EXIT_MS = 5_000;
const UNKNOWN_METHOD_CODE = -32601;

const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined;

/** Undefined for a line that is no message. An answer can be a whole conversation. */
async function readJson(line: string): Promise<Json | undefined> {
  try {
    return record(isLongJson(line) ? await parseLongJson(line) : JSON.parse(line));
  } catch {
    return undefined;
  }
}

interface ProgramStreams {
  readonly pid?: number | undefined;
  readonly stdin: { write(data: string): unknown; flush?: () => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

/** The program answered a request with an error. */
export class ProgramRefusalError extends Error {
  override readonly name = 'ProgramRefusalError';

  constructor(message: string, readonly code: number | undefined) {
    super(message);
  }

  get isUnknownMethod(): boolean {
    return this.code === UNKNOWN_METHOD_CODE;
  }
}

/** Takes a program over that was just started, and ends it. */
export class AskedProgram {
  private readonly waiting = new Map<number, { readonly resolve: (answer: unknown) => void; readonly reject: (err: Error) => void }>();
  private readonly stderr = createStderrRingBuffer();
  private readonly stop = new AbortController();
  private nextId = 1;
  private hasEnded = false;
  private isSilent = false;

  constructor(
    private readonly program: ProgramStreams,
    private readonly on: {
      readonly notice?: (method: string, params: Json) => void;
      /** The answer to a request of the program; without one it is told that the request is not known. */
      readonly request?: (method: string) => Json | undefined;
    } = {},
  ) {
    void drainStream(program.stderr, this.stderr, this.stop.signal);
    void this.read();
  }

  /** The program has ended, or has left a request without an answer. */
  get isOver(): boolean {
    return this.hasEnded || this.isSilent;
  }

  request(method: string, params: Json, timeoutMs: number): Promise<unknown> {
    if (this.hasEnded) return Promise.reject(this.goneError());
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.isSilent = true;
        this.waiting.delete(id);
        reject(new Error(`The program did not answer within ${Math.round(timeoutMs / 1_000)} seconds.`));
      }, timeoutMs);
      unrefTimer(timer);
      const settled = <T>(settle: (value: T) => void) => (value: T): void => {
        clearTimeout(timer);
        this.waiting.delete(id);
        settle(value);
      };
      this.waiting.set(id, { resolve: settled(resolve), reject: settled(reject) });
      this.send({ id, method, params });
    });
  }

  tell(method: string): void {
    this.send({ method });
  }

  async close(): Promise<void> {
    this.hasEnded = true;
    this.stop.abort();
    this.endWaiting();
    await stopChildGracefully(this.program, { graceMs: STOP_GRACE_MS, forcedExitMs: FORCED_EXIT_MS });
  }

  private send(message: Json): void {
    try {
      this.program.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
      this.program.stdin.flush?.();
    } catch (err) {
      this.stderr.append(err instanceof Error ? err.message : String(err));
    }
  }

  private goneError(): Error {
    const tail = this.stderr.tail();
    return new Error(`The program ended${tail ? `: ${tail}` : '.'}`);
  }

  private endWaiting(): void {
    for (const { reject } of [...this.waiting.values()]) reject(this.goneError());
  }

  private async read(): Promise<void> {
    const reader = this.program.stdout.getReader();
    this.stop.signal.addEventListener('abort', () => { void reader.cancel().catch(() => {}); }, { once: true });
    const lines = new NdjsonLineBuffer(MAX_LINE_CHARS);
    const decoder = new TextDecoder();
    const pace = new Pace();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        for (const line of done ? lines.flush() : lines.push(decoder.decode(value, { stream: true }))) {
          this.take(await readJson(line));
          if (pace.isDue()) await pace.rest();
        }
        if (done) break;
      }
    } catch (err) {
      this.stderr.append(err instanceof Error ? err.message : String(err));
    } finally {
      this.hasEnded = true;
      this.endWaiting();
    }
  }

  private take(message: Json | undefined): void {
    const { id, method } = message ?? {};
    if (typeof method === 'string' && id === undefined) {
      this.on.notice?.(method, record(message?.['params']) ?? {});
    } else if (typeof method === 'string') {
      const result = this.on.request?.(method);
      this.send(result ? { id, result } : { id, error: { code: UNKNOWN_METHOD_CODE, message: `Method not found: ${method}` } });
    } else if (typeof id === 'number') {
      const waiting = this.waiting.get(id);
      const error = record(message?.['error']);
      if (!error) waiting?.resolve(message?.['result']);
      else {
        const said = [error['message'], record(error['data'])?.['details']].filter((part) => typeof part === 'string' && part.trim()).join(': ');
        waiting?.reject(new ProgramRefusalError(
          sanitizeDriverErrorText(said) || 'The program refused the request.',
          typeof error['code'] === 'number' ? error['code'] : undefined,
        ));
      }
    }
  }
}
