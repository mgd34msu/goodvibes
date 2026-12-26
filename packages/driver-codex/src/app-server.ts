/** The connection to one `codex app-server`: JSON-RPC over its pipes, a message to a line, both ways. */
import { unrefTimer } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { createStderrRingBuffer, drainStream, isLongJson, NdjsonLineBuffer, parseLongJson } from '@goodvibes/driver-core';
import { record, type Fields } from './fields.ts';

export interface CodexSubprocessLike {
  readonly pid?: number | undefined;
  readonly stdin: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type CodexRequestId = number | string;

/** What Codex sends that is not an answer to us. */
export interface CodexListener {
  readonly onNotice: (method: string, params: Fields) => void;
  readonly onRequest: (id: CodexRequestId, method: string, params: Fields) => void;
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
const MAX_LINE_CHARS = 16 * 1024 * 1024;
const MAX_ERROR_CHARS = 512;

/** An error of Codex, at a length that fits in a message. */
export function codexErrorText(raw: unknown): string {
  const said = (raw instanceof Error ? raw.message : String(raw ?? '')).trim();
  return said.length <= MAX_ERROR_CHARS ? said : `${said.slice(0, MAX_ERROR_CHARS - 3)}...`;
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
  private readonly reading: Promise<void>;

  constructor(
    private readonly program: CodexSubprocessLike,
    private readonly listener?: CodexListener,
    private readonly maxLineChars = MAX_LINE_CHARS,
  ) {
    void drainStream(program.stderr, this.errorOutput, this.closing.signal);
    this.reading = this.read();
  }

  /** Opens the connection; answers what Codex says about itself. */
  async initialize(timeoutMs?: number): Promise<Fields | undefined> {
    const about = await this.request('initialize', {
      clientInfo: { name: 'GoodVibes', version: GOODVIBES_VERSION },
      capabilities: { experimentalApi: true },
    }, { timeoutMs });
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
    try {
      this.send(result ? { id, result } : { id, error: { code: -32601, message: `Unsupported method: ${method}` } });
    } catch {
      // Codex is gone, and its question with it.
    }
  }

  /** Why nothing can be asked any more, with what Codex last printed. */
  endedError(what = 'Codex disconnected'): Error {
    const printed = this.errorOutput.tail();
    return new Error(printed ? `${what} (${printed})` : what);
  }

  /** Reads no further; resolves when nothing of the connection is left. The program itself goes on. */
  close(): Promise<void> {
    this.closing.abort();
    return this.reading;
  }

  private send(message: Fields): void {
    if (this.hasEnded) throw this.endedError();
    try {
      this.program.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.errorOutput.append(`stdin write failed: ${error.message}`);
      throw error;
    }
  }

  private async read(): Promise<void> {
    const { signal } = this.closing;
    const reader = this.program.stdout.getReader();
    const cancel = (): Promise<void> => reader.cancel().catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    const decoder = new TextDecoder();
    const lines = new NdjsonLineBuffer(this.maxLineChars);
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        for (const line of lines.push(decoder.decode(chunk.value, { stream: true }))) {
          // A long thread can come in one answer.
          if (isLongJson(line)) this.take(record(await parseLongJson(line).catch(() => undefined)));
          else this.takeLine(line);
        }
      }
      for (const line of [...lines.push(decoder.decode()), ...lines.flush()]) this.takeLine(line);
    } catch (err) {
      if (!signal.aborted) this.errorOutput.append(err instanceof Error ? err.message : String(err));
    } finally {
      this.hasEnded = true;
      signal.removeEventListener('abort', cancel);
      await cancel();
      reader.releaseLock();
      this.closing.abort();
      for (const { reject, timer } of this.waiting.values()) {
        clearTimeout(timer);
        reject(this.endedError());
      }
      this.waiting.clear();
      this.listener?.onEnd();
    }
  }

  private takeLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    this.take(record(message));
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
    const request = typeof id === 'number' ? this.waiting.get(id) : undefined;
    if (typeof id !== 'number' || !request) return;
    this.waiting.delete(id);
    clearTimeout(request.timer);
    const error = record(message['error']);
    if (error) {
      request.reject(new CodexRefusalError(codexErrorText(error['message'] ?? 'Codex refused and did not say why.')));
      return;
    }
    request.onAnswer?.(message['result']);
    request.resolve(message['result']);
  }
}
