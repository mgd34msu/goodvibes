/**
 * Claude Code through Anthropic's Agent SDK. GoodVibes starts the user's own `claude` and gives the
 * SDK its pipes, so the SDK never looks for a program of its own.
 */
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import type { Options, Query, SDKUserMessage, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import type { ContainedProcessHandle } from '@goodvibes/sandbox';
import { asPlainRecord } from './approval-guard.ts';

export type ClaudeSdk = typeof import('@anthropic-ai/claude-agent-sdk');

export interface ClaudeSubprocessLike {
  readonly pid?: number | undefined;
  readonly stdin: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type ClaudeSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => ClaudeSubprocessLike;

/** A started program with the pipes the SDK needs. */
export function claudeSubprocess(handle: ContainedProcessHandle): ClaudeSubprocessLike {
  const { stdin, stdout } = handle;
  if (!stdin || !stdout) {
    try { handle.kill(); } catch { /* ignore */ }
    throw new Error('Claude Code CLI failed to open stdio pipes');
  }
  return { pid: handle.pid, stdin, stdout, stderr: handle.stderr, exited: handle.exited, kill: (signal) => handle.kill(signal) };
}

let sdk: Promise<ClaudeSdk> | undefined;

/** The SDK is a large module, so it is loaded when Claude Code is first used. */
export function loadClaudeSdk(): Promise<ClaudeSdk> {
  sdk ??= import('@anthropic-ai/claude-agent-sdk');
  return sdk;
}

function readableOf(stream: ReadableStream<Uint8Array>): Readable {
  const reader = stream.getReader();
  return new Readable({
    read() {
      const next = async (): Promise<void> => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            this.push(null);
            return;
          }
          if (value && value.length > 0) {
            this.push(value);
            return;
          }
        }
      };
      next().catch((err: unknown) => this.destroy(err instanceof Error ? err : new Error(String(err))));
    },
    destroy(err, done) {
      void reader.cancel().catch(() => {});
      done(err);
    },
  });
}

function writableOf(stdin: ClaudeSubprocessLike['stdin']): Writable {
  return new Writable({
    decodeStrings: false,
    write(chunk: string | Uint8Array, _encoding, done) {
      const failed = (err: unknown): void => done(err instanceof Error ? err : new Error(String(err)));
      try {
        const written = stdin.write(chunk);
        stdin.flush?.();
        if (written instanceof Promise) written.then(() => done(), failed);
        else done();
      } catch (err) {
        failed(err);
      }
    },
    final(done) {
      try { stdin.end?.(); } catch { /* already closed */ }
      done();
    },
  });
}

/** A running `claude` the way the SDK wants to see its process. */
class SdkProcess extends EventEmitter implements SpawnedProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  killed = false;
  exitCode: number | null = null;

  constructor(private readonly child: ClaudeSubprocessLike) {
    super();
    this.stdin = writableOf(child.stdin);
    this.stdout = readableOf(child.stdout);
    // A pipe that breaks shows as the end of the program; without a listener it would end GoodVibes.
    this.stdin.on('error', () => {});
    this.stdout.on('error', () => {});
    this.on('error', () => {});
    const ended = (code: number): void => {
      this.exitCode = code;
      this.emit('exit', code, null);
    };
    child.exited.then(ended, () => ended(1));
  }

  kill(signal: NodeJS.Signals): boolean {
    this.killed = true;
    this.child.kill(signal);
    return true;
  }
}

export interface ClaudeQuery {
  readonly child: ClaudeSubprocessLike;
  readonly query: Query;
  readonly hasExited: () => boolean;
  /** Give Claude a message. The SDK writes it once it has introduced itself. */
  send(message: SDKUserMessage): void;
  /** No more messages; whatever still waits for an answer of this program is refused. */
  close(): void;
}

/** Asks the running program something the SDK has no method for in its types. */
export async function askClaude(query: Query, request: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const send: unknown = Reflect.get(query, 'request');
  if (typeof send !== 'function') throw new Error(`The Agent SDK has no way to ask for ${String(request['subtype'])}`);
  const answer: unknown = await Reflect.apply(send, query, [request]);
  return asPlainRecord(asPlainRecord(answer)?.['response']) ?? {};
}

/** The messages for a running program, which stays open for the next one. */
class Prompts implements AsyncIterable<SDKUserMessage> {
  private readonly waiting: SDKUserMessage[] = [];
  private wake: (() => void) | undefined;
  private closed = false;

  push(message: SDKUserMessage): void {
    this.waiting.push(message);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const message = this.waiting.shift();
      if (message) {
        yield message;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = undefined;
    }
  }
}

/** What the SDK prints when it is given somebody to ask and told to ask about nothing: that is Full access. */
const FULL_ACCESS_WARNING = 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED';

/** Keeps one of Node's warnings, by its code, off the terminal until the function it gives back is called. */
function hideWarning(code: string): () => void {
  const shown = process.emitWarning;
  process.emitWarning = new Proxy(shown, {
    apply: (print, self, said: unknown[]) => {
      const isHidden = said.some((part) => asPlainRecord(part)?.['code'] === code);
      if (!isHidden) Reflect.apply(print, self, said);
    },
  });
  return () => { process.emitWarning = shown; };
}

export function openClaudeQuery(loaded: ClaudeSdk, input: {
  readonly bin: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly spawn: ClaudeSpawnFn;
  /** Goes behind what the SDK writes. */
  readonly moreArguments?: readonly string[] | undefined;
  readonly options: Omit<Options, 'cwd' | 'env' | 'pathToClaudeCodeExecutable' | 'spawnClaudeCodeProcess'>;
}): ClaudeQuery {
  const prompts = new Prompts();
  let child: ClaudeSubprocessLike | undefined;
  let hasExited = false;
  const options: Options = {
    ...input.options,
    cwd: input.cwd,
    env: input.env,
    pathToClaudeCodeExecutable: input.bin,
    spawnClaudeCodeProcess: ({ command, args, env }) => {
      const childEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) childEnv[key] = value;
      }
      // For a script the SDK names a JavaScript runtime first; `claude` starts the way it does in a terminal.
      const own = command === input.bin ? args : args.slice(args.indexOf(input.bin) + 1);
      child = input.spawn([input.bin, ...own, ...input.moreArguments ?? []], { cwd: input.cwd, env: childEnv });
      return new SdkProcess(child).once('exit', () => { hasExited = true; });
    },
  };
  const showWarningAgain = hideWarning(FULL_ACCESS_WARNING);
  let query: Query;
  try {
    query = loaded.query({ prompt: prompts, options });
  } finally {
    showWarningAgain();
  }
  if (!child) throw new Error('Claude Code CLI was not started');
  return {
    child,
    query,
    hasExited: () => hasExited,
    send: (message) => prompts.push(message),
    close: () => {
      prompts.close();
      query.close();
    },
  };
}
