/** The connection to one `codex app-server`: JSON-RPC over its pipes, a message to a line, both ways. */
import { firstChars, programEnded, saidLast, unrefTimer } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  createStderrRingBuffer,
  drainStream,
  lastWordsRead,
  NdjsonLineBuffer,
  SHORT_TAIL_CHARS,
  tooLargeText,
} from '@goodvibes/driver-core';
import { readJsonLine, TooLargeError, type TooLargeMessage } from '@goodvibes/sandbox';
import { record, type Fields } from './fields.ts';

export interface CodexSubprocessLike {
  readonly pid?: number | undefined;
  readonly stdin: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
  /** Called when Codex has started so far that it answers. */
  readonly onStarted?: (() => void) | undefined;
}

export type CodexRequestId = number | string;

/** What Codex sends that is not an answer to us. */
export interface CodexListener {
  readonly onNotice: (method: string, params: Fields) => void;
  readonly onRequest: (id: CodexRequestId, method: string, params: Fields) => void;
  /** One of these was too large to be read. */
  readonly onLeftOut?: ((reason: string) => void) | undefined;
  /** Codex has closed its side; nothing more comes, and requests still waiting have failed. */
  readonly onEnd: () => void;
}

export interface CodexRequestOptions {
  /** Without it Codex has as long as it runs: it can take its time to start and to connect its servers. */
  readonly timeoutMs?: number | undefined;
  /** Called at once when Codex was handed the request. */
  readonly onSent?: (() => void) | undefined;
  /** Called with the answer before anything Codex sent after it is read. */
  readonly onAnswer?: ((answer: unknown) => void) | undefined;
}

/** Codex answered a request with an error. */
export class CodexRefusalError extends Error {
  override readonly name = 'CodexRefusalError';
}

interface WaitingRequest {
  readonly resolve: (answer: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
  readonly onAnswer: CodexRequestOptions['onAnswer'];
}

/** For what is asked beside the replies of a Codex that has started. */
export const SIDE_REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_CHARS = 512;

/** An error of Codex, at a length that fits in a message. */
export function codexErrorText(raw: unknown): string {
  const said = (raw instanceof Error ? raw.message : String(raw ?? '')).trim();
  return said.length <= MAX_ERROR_CHARS ? said : `${firstChars(said, MAX_ERROR_CHARS - 3)}...`;
}

export class CodexAppServer {
  /** When Codex last sent anything. */
  heardAt = 0;
  /** Codex has closed its side, or we have closed ours. */
  hasEnded = false;

  private nextId = 1;
  private readonly waiting = new Map<number, WaitingRequest>();
  private readonly closing = new AbortController();
  private readonly errorOutput = createStderrRingBuffer();
  private readonly errorOutputRead: Promise<void>;
  private readonly reading: Promise<void>;

  constructor(
    private readonly program: CodexSubprocessLike,
    private readonly listener?: CodexListener,
  ) {
    this.errorOutputRead = drainStream(program.stderr, this.errorOutput, this.closing.signal);
    this.reading = this.read();
  }

  /** Opens the connection; answers what Codex says about itself. */
  async initialize(timeoutMs?: number): Promise<Fields | undefined> {
    const about = await this.request('initialize', {
      clientInfo: { name: 'GoodVibes', version: GOODVIBES_VERSION },
      capabilities: { experimentalApi: true },
    }, { timeoutMs });
    this.program.onStarted?.();
    this.send({ method: 'initialized', params: {} });
    return record(about);
  }

  request(method: string, params: unknown, options: CodexRequestOptions = {}): Promise<unknown> {
    if (this.hasEnded) return Promise.reject(this.endedError());
    const { timeoutMs, onSent, onAnswer } = options;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const id = this.nextId++;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      this.waiting.delete(id);
      reject(new Error(`Codex did not answer within ${Math.round(timeoutMs / 1000)} seconds (${method}).`));
    }, timeoutMs);
    if (timer) unrefTimer(timer);
    this.waiting.set(id, { resolve, reject, timer, onAnswer });
    try {
      this.send({ id, method, params });
    } catch (err) {
      this.waiting.delete(id);
      clearTimeout(timer);
      reject(err);
      return promise;
    }
    onSent?.();
    return promise;
  }

  /** Answers a request of Codex; a `result` of undefined says that we do not know it. */
  answer(id: CodexRequestId, method: string, result: Fields | undefined): void {
    if (result) this.sendAnswer({ id, result });
    else this.sendAnswer({ id, error: { code: -32601, message: `Unsupported method: ${method}` } });
  }

  private sendAnswer(answer: Fields): void {
    try {
      this.send(answer);
    } catch {
      // Codex is gone, and its question with it.
    }
  }

  /** Why nothing can be asked any more, with what Codex last printed. */
  endedError(): Error {
    return new Error(programEnded('Codex', this.errorOutput.tail()));
  }

  /** The same for a sign-in, whose errors are short. */
  endedInSignIn(): Error {
    return new Error(`Codex ended before the sign-in was finished. ${saidLast(this.errorOutput.tail(SHORT_TAIL_CHARS))}`);
  }

  /** Reads no further; resolves when nothing of the connection is left. The program itself goes on. */
  close(): Promise<void> {
    this.closing.abort();
    return this.reading;
  }

  private send(message: Fields): void {
    if (this.hasEnded) throw this.endedError();
    this.program.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private async read(): Promise<void> {
    const { signal } = this.closing;
    const reader = this.program.stdout.getReader();
    const cancel = (): Promise<void> => reader.cancel().catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    const decoder = new TextDecoder();
    const lines = new NdjsonLineBuffer((line) => this.leaveOut(line));
    const take = (message: unknown): void => this.take(record(message));
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        // A long thread can come in one answer.
        for (const line of lines.push(decoder.decode(chunk.value, { stream: true }))) {
          const reading = readJsonLine(line, take);
          if (reading) await reading;
        }
      }
      for (const line of [...lines.push(decoder.decode()), ...lines.flush()]) await readJsonLine(line, take);
    } catch (err) {
      if (!signal.aborted) this.errorOutput.append(err instanceof Error ? err.message : String(err));
    } finally {
      this.hasEnded = true;
      signal.removeEventListener('abort', cancel);
      await cancel();
      reader.releaseLock();
      await lastWordsRead(this.errorOutputRead);
      this.closing.abort();
      for (const { reject, timer } of this.waiting.values()) {
        clearTimeout(timer);
        reject(this.endedError());
      }
      this.waiting.clear();
      this.listener?.onEnd();
    }
  }

  /** Everything after a line that has no room goes on. Who waits for what was in it hears why it doesn't come. */
  private leaveOut(line: TooLargeMessage): void {
    this.heardAt = Date.now();
    const { answers, asks } = line;
    const reason = tooLargeText('Codex', line);
    if (asks !== undefined) this.sendAnswer({ id: asks, error: { code: -32000, message: 'The request is too large.' } });
    if (answers === undefined) this.listener?.onLeftOut?.(reason);
    else this.takeWaiting(answers)?.reject(new TooLargeError(reason));
  }

  private takeWaiting(id: number): WaitingRequest | undefined {
    const request = this.waiting.get(id);
    this.waiting.delete(id);
    clearTimeout(request?.timer);
    return request;
  }

  private take(message: Fields | undefined): void {
    if (!message) return;
    this.heardAt = Date.now();
    const { id, method } = message;
    if (typeof method === 'string') {
      const params = record(message['params']) ?? {};
      if (typeof id === 'number' || typeof id === 'string') this.listener?.onRequest(id, method, params);
      else this.listener?.onNotice(method, params);
      return;
    }
    const request = typeof id === 'number' ? this.takeWaiting(id) : undefined;
    if (!request) return;
    const error = record(message['error']);
    if (error) {
      request.reject(new CodexRefusalError(codexErrorText(error['message'] ?? 'Codex refused and did not say why.')));
      return;
    }
    request.onAnswer?.(message['result']);
    request.resolve(message['result']);
  }
}
