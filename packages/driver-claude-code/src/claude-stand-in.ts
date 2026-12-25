/** A stand-in for `claude` in tests: it speaks the protocol of the Agent SDK and starts no program. */
import type { ClaudeSubprocessLike } from './claude-query.ts';

export type StandInMessage = Readonly<Record<string, unknown>> & {
  readonly type?: string;
  readonly request_id?: string;
  readonly request?: Readonly<Record<string, unknown>> & { readonly subtype?: string };
  readonly response?: Readonly<Record<string, unknown>> & {
    readonly request_id?: string;
    readonly response?: Readonly<Record<string, unknown>>;
  };
};

export interface ClaudeStandIn extends ClaudeSubprocessLike {
  send(frame: Record<string, unknown>): void;
  /** Everything GoodVibes wrote, in order. */
  readonly received: readonly StandInMessage[];
  /** Ends it, with what it says on stderr before that. */
  end(code: number, complaint?: string): void;
}

const NOTHING_REPORTED = { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: [] };

export function claudeStandIn(options: {
  readonly onMessage?: ((message: StandInMessage, claude: ClaudeStandIn) => void) | undefined;
  /** Answers to the SDK's own requests, by kind; `undefined` for none. */
  readonly answers?: Readonly<Record<string, unknown>> | undefined;
  /** What `claude` does when it is told to end; by default it ends. */
  readonly onKill?: ((signal: number | NodeJS.Signals | undefined, claude: ClaudeStandIn) => void) | undefined;
} = {}): ClaudeStandIn {
  const answers: Readonly<Record<string, unknown>> = {
    initialize: NOTHING_REPORTED,
    mcp_set_servers: { added: [], removed: [], errors: {} },
    get_usage: { rate_limits_available: false, rate_limits: null },
    get_settings: { effective: {}, sources: [] },
    ...options.answers,
  };
  const received: StandInMessage[] = [];
  const encoder = new TextEncoder();
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stdout = new ReadableStream<Uint8Array>({ start(controller) { output = controller; } });
  let errors: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stderr = new ReadableStream<Uint8Array>({ start(controller) { errors = controller; } });
  let exit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => { exit = resolve; });
  let unfinished = '';
  const claude: ClaudeStandIn = {
    received,
    stdout,
    stderr,
    exited,
    send(frame) {
      try { output?.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`)); } catch { /* nobody reads it any more */ }
    },
    end(code, complaint) {
      const open = output;
      output = undefined;
      if (!open) return;
      if (complaint) errors?.enqueue(encoder.encode(complaint));
      for (const pipe of [errors, open]) {
        try { pipe?.close(); } catch { /* nobody reads it any more */ }
      }
      exit(code);
    },
    kill(signal) {
      if (options.onKill) options.onKill(signal, claude);
      else claude.end(0);
    },
    stdin: {
      write(data) {
        const lines = (unfinished + (typeof data === 'string' ? data : new TextDecoder().decode(data))).split('\n');
        unfinished = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const message: StandInMessage = JSON.parse(line);
          received.push(message);
          const kind = message.type === 'control_request' ? message.request?.subtype : undefined;
          if (kind !== undefined && answers[kind] !== undefined) {
            claude.send({
              type: 'control_response',
              response: { subtype: 'success', request_id: message.request_id, response: answers[kind] },
            });
          }
          options.onMessage?.(message, claude);
        }
      },
      end() {
        if (!options.onKill) claude.end(0);
      },
    },
  };
  return claude;
}
