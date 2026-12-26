import { StoppedCallError, waitingWork, whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import { endSignals } from '@goodvibes/sandbox/program-end';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';

type WaitingClient = Pick<GoodVibesClient, 'getState' | 'subscribeState' | 'stopCall'>;

/** What is written when a command didn't get to its end. One that the person stopped has not failed. */
export const failureText = (err: unknown): string =>
  stripAllAnsi(err instanceof StoppedCallError ? err.message : whyNotDone('Error', err));

/** Ends all calls that take long. False when there is none. */
export function stopWaiting(client: WaitingClient): boolean {
  const { waitingCalls = [] } = client.getState();
  for (const { callId } of waitingCalls) client.stopCall(callId);
  return waitingCalls.length > 0;
}

/** What `asked` gives, or undefined as soon as the connection is gone or GoodVibes takes long for something. */
export async function answerSoon<T>(client: Pick<WaitingClient, 'getState' | 'subscribeState'>, asked: Promise<T>): Promise<T | undefined> {
  let stopLooking = (): void => {};
  const isLate = new Promise<undefined>((resolve) => {
    const look = (): void => {
      const { connection, waitingCalls } = client.getState();
      if (connection !== 'connected' || waitingCalls) resolve(undefined);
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
  return client.subscribeState(({ waitingCalls, connection }) => {
    const work = waitingWork(waitingCalls);
    for (const { name, canStop } of work) {
      if (noted.includes(name)) continue;
      const state = connection === 'connected' ? 'Still working' : 'No connection, waiting for the answer';
      write(`${state}${name && `: ${name}`}. Ctrl+C ${canStop ? 'stops it' : 'stops waiting'}.\n`);
    }
    noted = work.map(({ name }) => name);
  });
}

const LONG_MS = 1_000;

/** For what a command does itself, without the service, and ends by itself. Ctrl+C stops it, and `onLong` says so when it takes a moment. */
export async function doStoppably<T>(work: (stop: AbortSignal) => Promise<T>, onLong: () => void): Promise<T> {
  const stopped = new AbortController();
  const stop = (): void => stopped.abort(new StoppedCallError());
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

/** The same for a command that ends by itself, which Ctrl+C would end otherwise without telling GoodVibes. */
export function noteWaitingCommand(client: WaitingClient, write: (text: string) => void): void {
  const onStop = (): void => {
    stopWaiting(client);
    // What the command fails with is that it was stopped
    process.exitCode = 130;
  };
  let listens = false;
  noteWaiting(client, write);
  client.subscribeState(({ waitingCalls }) => {
    if (listens === (waitingCalls !== undefined)) return;
    listens = !listens;
    // Once, so that a second Ctrl+C always ends the command
    if (listens) process.once('SIGINT', onStop);
    else process.off('SIGINT', onStop);
  });
}
