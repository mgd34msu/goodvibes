import { GoodVibesClient, StoppedCallError, type GoodVibesClientOptions, type GoodVibesRpcCallOptions } from '@goodvibes/client-runtime';
import { endAsInterrupted, endProgram, ignoresSignal } from '@goodvibes/sandbox/program-end';
import { LONG_MS, noteWaiting, stopWaiting } from './command-failure-text.ts';

/** What ends a call, as `onBegun` hands it over. */
type EndCall = () => Promise<boolean>;

/** What the command waits for right now. It can have several clients, most often one after the other. */
const underWay = new Map<EndCall, CommandClient>();
/** Ctrl+C ended the command. */
let isStopped = false;
/** The command knows that, or is about to: a call has failed with it. */
let isTold = false;
let isAtTheEnd = false;
/** From the first call on, and between two calls too: a key pressed just as a call ends would otherwise do nothing at all. */
let isListening = false;
/** A script has put the command in the background, where Ctrl+C is not meant for it. */
let isDeaf: boolean | undefined;

/** Ctrl+C would end the command without telling GoodVibes, which would go on with the work. */
function onStop(): void {
  isListening = false;
  if (process.listenerCount('SIGINT') > 0) {
    // The command has its own way to end, and here only what was said to stop with this key does
    for (const client of new Set(underWay.values())) if (stopWaiting(client)) process.exitCode = 130;
    return;
  }
  process.exitCode = 130;
  isStopped = true;
  endAsInterrupted();
  if (underWay.size === 0) endProgram(130);
  const [client] = underWay.values();
  // The terminal has shown `^C`
  if (process.stderr.isTTY) client?.say('\n');
  setTimeout(() => client?.say('GoodVibes is still stopping this. Ctrl+C ends the command at once.\n'), LONG_MS).unref();
  void Promise.all([...underWay.keys()].map((end) => end())).then((ended) => {
    // Everything was over just before, and what the command does next is nobody's wish any more
    if (!isTold && !ended.includes(true)) endProgram(130);
  });
}

function begin(end: EndCall, client: CommandClient): void {
  isDeaf ??= ignoresSignal('SIGINT');
  underWay.set(end, client);
  if (isListening || isStopped || isDeaf) return;
  isListening = true;
  // Once, so that a second Ctrl+C always ends the command. In front, to see whether anybody else listens.
  process.prependOnceListener('SIGINT', onStop);
}

/** The command has ended, and what it puts back now is put back after Ctrl+C too. */
export function beginTheEnd(): void {
  isAtTheEnd = true;
  isTold = true;
}

/**
 * The client of a command that ends by itself. Ctrl+C ends the command, and with it the work it waits for in the service,
 * from the first moment on. What takes long is said with `say`.
 */
export class CommandClient extends GoodVibesClient {
  constructor(options: GoodVibesClientOptions, readonly say: (text: string) => void) {
    super(options);
    noteWaiting(this, (text) => { if (!isStopped) say(text); });
  }

  override async call<TResult = unknown>(
    method: string,
    params?: unknown,
    keyOrOptions?: string | GoodVibesRpcCallOptions,
    timeoutMs?: number,
  ): Promise<TResult> {
    if (isStopped && !isAtTheEnd) {
      isTold = true;
      throw new StoppedCallError();
    }
    let begun: EndCall | undefined;
    const onBegun = (end: EndCall): void => {
      begun = end;
      begin(end, this);
    };
    const options = typeof keyOrOptions === 'object' ? keyOrOptions : { idempotencyKey: keyOrOptions };
    try {
      return await super.call<TResult>(method, params, { ...options, onBegun }, timeoutMs);
    } finally {
      if (begun) underWay.delete(begun);
    }
  }
}
