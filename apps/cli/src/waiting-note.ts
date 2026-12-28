import {
  isOnlyNotWaited, StoppedCallError, waitingState, waitingWork, whyNotDone, type GoodVibesClient, type WaitingWork,
} from '@goodvibes/client-runtime';
import { endAsInterrupted, endSignals } from '@goodvibes/sandbox/program-end';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';

type WaitingClient = Pick<GoodVibesClient, 'getState' | 'subscribeState' | 'stopCall'>;

/** What is written when a command didn't get to its end. One that the person stopped has not failed. */
export const failureText = (err: unknown): string =>
  stripAllAnsi(err instanceof StoppedCallError ? err.message : whyNotDone('Error', err));

/** The person ended the call or the waiting for it, so that it says nothing about what was asked. */
export const wasStopped = (err: unknown): boolean => err instanceof StoppedCallError || isOnlyNotWaited(err);

/** Ends all calls that take long. False when there is none. */
export function stopWaiting(client: WaitingClient): boolean {
  const { waitingCalls = [] } = client.getState();
  for (const { callId } of waitingCalls) client.stopCall(callId);
  return waitingCalls.length > 0;
}

/** What `asked` gives, or undefined as soon as the connection is gone or GoodVibes takes long for something, or only for `method`. */
export async function answerSoon<T>(client: Pick<WaitingClient, 'getState' | 'subscribeState'>, asked: Promise<T>, method?: string): Promise<T | undefined> {
  let stopLooking = (): void => {};
  const isLate = new Promise<undefined>((resolve) => {
    const look = (): void => {
      const { connection, waitingCalls = [] } = client.getState();
      if (connection !== 'connected' || waitingCalls.some((call) => method === undefined || call.method === method)) resolve(undefined);
    };
    stopLooking = client.subscribeState(look);
    look();
  });
  try {
    return await Promise.race([asked, isLate]);
  } finally {
    stopLooking();
  }
}

/** How many tokens the model of a chat takes. Only known of GoodVibes' own agent. */
export async function contextWindowOf(client: Pick<GoodVibesClient, 'getState' | 'subscribeState' | 'call'>, sessionId: string): Promise<number | undefined> {
  const asked = client.call<{ contextWindow?: number }>('session.contextUse', { sessionId }).catch(() => undefined);
  return (await answerSoon(client, asked))?.contextWindow;
}

/** Writes a line for everything GoodVibes works on for long. Gives a function that ends this. */
export function noteWaiting(client: WaitingClient, write: (text: string) => void): () => void {
  let noted: readonly string[] = [];
  const keyOf = ({ name, awaits }: WaitingWork): string => awaits ?? `\0${name}`;
  return client.subscribeState(({ waitingCalls, connection }) => {
    const work = waitingWork(waitingCalls);
    for (const one of work) {
      if (noted.includes(keyOf(one))) continue;
      write(`${waitingState(one, connection).replace(/\.$/, '')}. Ctrl+C ${one.canStop ? 'stops it' : 'stops waiting'}.\n`);
    }
    noted = work.map(keyOf);
  });
}

/** After so long it is said what is waited for. */
export const LONG_MS = 1_000;

/** For what a command does itself, without the service, and ends by itself. Ctrl+C stops it, and `onLong` says so when it takes a moment. */
export async function doStoppably<T>(work: (stop: AbortSignal) => Promise<T>, onLong: () => void): Promise<T> {
  const stopped = new AbortController();
  const stop = (signal: NodeJS.Signals): void => {
    endAsInterrupted(signal);
    stopped.abort(new StoppedCallError());
  };
  const signals = endSignals();
  const timer = setTimeout(onLong, LONG_MS);
  for (const name of signals) process.once(name, stop);
  try {
    return await work(stopped.signal);
  } finally {
    clearTimeout(timer);
    for (const name of signals) process.off(name, stop);
  }
}
