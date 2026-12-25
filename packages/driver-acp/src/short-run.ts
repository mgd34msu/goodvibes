/** An ACP agent that runs for one errand, a sign-in or a sign-out, and not for a conversation. */
import { unrefTimer } from '@goodvibes/contracts';
import { createStderrRingBuffer, drainStream, NdjsonLineBuffer, sanitizeDriverErrorText } from '@goodvibes/driver-core';
import { stopChildGracefully } from '@goodvibes/sandbox';
import type { AcpSubprocessLike } from './index.ts';
import {
  ACP_CHILD_FORCED_EXIT_MS,
  ACP_CHILD_GRACE_MS,
  acpSignInInitializeParams,
  AcpRequestError,
  asRecord,
  MAX_ACP_NDJSON_LINE_CHARS,
} from './protocol.ts';
import { answerFromVersion2, requestToVersion2, speaksVersion2 } from './protocol-v2.ts';

type Json = Readonly<Record<string, unknown>>;

const OPENING_TIMEOUT_MS = 30_000;

interface Waiting {
  readonly resolve: (answer: unknown) => void;
  readonly reject: (error: Error) => void;
}

export class AcpShortRun {
  private nextId = 1;
  private hasVersion2 = false;
  private hasEnded = false;
  private readonly waiting = new Map<number, Waiting>();
  private readonly errorOutput = createStderrRingBuffer();
  private readonly closing = new AbortController();

  constructor(
    private readonly program: AcpSubprocessLike,
    private readonly name: string,
    /** Answers a request of the agent; undefined says that GoodVibes does not know it. */
    private readonly onRequest: (method: string, params: Json) => Promise<Json | undefined> = async () => undefined,
  ) {
    void drainStream(program.stderr, this.errorOutput, this.closing.signal);
    void this.read();
  }

  /** What the agent says about itself, in the words of version 1. */
  async open(): Promise<Json> {
    const answer = asRecord(await this.request('initialize', acpSignInInitializeParams(), OPENING_TIMEOUT_MS)) ?? {};
    this.hasVersion2 = speaksVersion2(answer);
    return this.hasVersion2 ? answerFromVersion2(answer) : answer;
  }

  /** Without a time the caller ends the wait, by ending the program. */
  async request(method: string, params: Json, timeoutMs?: number): Promise<unknown> {
    if (this.hasEnded) throw this.endedError();
    const asked = this.hasVersion2 ? requestToVersion2(method, params, (program) => program) : { method, params };
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.waiting.set(id, { resolve, reject });
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      reject(new Error(`${this.name} did not answer within ${Math.round(timeoutMs / 1000)} seconds.`));
    }, timeoutMs);
    if (timer) unrefTimer(timer);
    try {
      this.send({ id, ...asked });
      return await promise;
    } finally {
      clearTimeout(timer);
      this.waiting.delete(id);
    }
  }

  async end(): Promise<void> {
    await stopChildGracefully(this.program, { graceMs: ACP_CHILD_GRACE_MS, forcedExitMs: ACP_CHILD_FORCED_EXIT_MS });
    this.closing.abort();
  }

  private endedError(): Error {
    const printed = this.errorOutput.tail().trim();
    return new Error(printed ? `${this.name} ended by itself. It says: ${sanitizeDriverErrorText(printed)}` : `${this.name} ended by itself.`);
  }

  private send(message: Json): void {
    this.program.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private async read(): Promise<void> {
    const reader = this.program.stdout.getReader();
    const cancel = (): Promise<void> => reader.cancel().catch(() => {});
    this.closing.signal.addEventListener('abort', cancel, { once: true });
    const decoder = new TextDecoder();
    const lines = new NdjsonLineBuffer(MAX_ACP_NDJSON_LINE_CHARS);
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        for (const line of lines.push(decoder.decode(chunk.value, { stream: true }))) this.take(line);
      }
    } catch (err) {
      this.errorOutput.append(err instanceof Error ? err.message : String(err));
    } finally {
      this.hasEnded = true;
      await cancel();
      reader.releaseLock();
      for (const { reject } of this.waiting.values()) reject(this.endedError());
    }
  }

  private take(line: string): void {
    let message: Json | null;
    try {
      message = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    const { id, method, result } = message ?? {};
    if (typeof method === 'string') {
      if (id !== undefined) void this.answer(id, method, asRecord(message?.['params']) ?? {});
      return;
    }
    const waiting = typeof id === 'number' ? this.waiting.get(id) : undefined;
    const error = asRecord(message?.['error']);
    if (!error) waiting?.resolve(result);
    else {
      const said = typeof error['message'] === 'string' && error['message'] ? error['message'] : 'It gives no reason.';
      waiting?.reject(new AcpRequestError(sanitizeDriverErrorText(said), typeof error['code'] === 'number' ? error['code'] : undefined));
    }
  }

  private async answer(id: unknown, method: string, params: Json): Promise<void> {
    const result = await this.onRequest(method, params).catch(() => undefined);
    try {
      this.send(result ? { id, result } : { id, error: { code: -32601, message: `Unsupported client method: ${method}` } });
    } catch {
      // The agent is gone, and its question with it.
    }
  }
}
