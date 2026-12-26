import { StoppedCallError, waitingWork, type GoodVibesClient } from '@goodvibes/client-runtime';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';

type WaitingClient = Pick<GoodVibesClient, 'getState' | 'subscribeState' | 'stopCall'>;

/** What is written when a command didn't get to its end. One that the person stopped has not failed. */
export function failureText(err: unknown): string {
  const text = stripAllAnsi(err instanceof Error ? err.message : String(err));
  return err instanceof StoppedCallError ? text : `Error: ${text}`;
}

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
