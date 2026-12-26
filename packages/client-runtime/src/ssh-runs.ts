/** Commands on SSH hosts, which run in the service until they are done or stopped, whoever looks at them. */
import { fileSizeText } from '@goodvibes/contracts';
import { SSH_RUNS_CHANGED, sshHostKeyText, type SshHostKey, type SshRun, type SshRunOutput } from '@goodvibes/contracts/ssh-runs';
import { formatRunning } from './call-times.ts';
import type { GoodVibesClient } from './client.ts';
import { linesAsDrawn } from './drawn-lines.ts';
import { isUnknownMethod } from './usage-machines.ts';

type Caller = Pick<GoodVibesClient, 'call'>;

/** So long the service holds the question for more of an output. */
const WAIT_MS = 20_000;
/** What a command writes in small bits is fetched this often at most. */
const BETWEEN_MS = 100;
const SMALL_BYTES = 64 * 1024;

const TOO_OLD = 'GoodVibes on that computer is too old to show its commands on SSH hosts. Update it there first.';

/** Hands over all commands, the newest first: at once, each time one begins, ends or is removed, and after a lost connection. Returns what ends that. */
export function followSshRuns(
  client: Pick<GoodVibesClient, 'call' | 'getState' | 'subscribeEvents' | 'subscribeState'>,
  onRuns: (runs: readonly SshRun[]) => void,
  onProblem: (error: unknown) => void,
): () => void {
  /** The answer to an older question is worth nothing. */
  let asked = 0;
  let { connection } = client.getState();
  const read = (): void => {
    asked += 1;
    const question = asked;
    client.call<{ readonly runs: readonly SshRun[] }>('ssh.runs', {}, { isRepeatable: true }).then(
      ({ runs }) => { if (asked === question) onRuns(runs); },
      (err: unknown) => { if (asked === question) onProblem(isUnknownMethod(err) ? new Error(TOO_OLD) : err); },
    );
  };
  const dropEvents = client.subscribeEvents(({ event }) => {
    if ((event as { readonly type: string }).type === SSH_RUNS_CHANGED) read();
  });
  const dropState = client.subscribeState((state) => {
    if (state.connection === 'connected' && connection !== 'connected') read();
    connection = state.connection;
  });
  read();
  return () => {
    asked += 1;
    dropEvents();
    dropState();
  };
}

/** Starts one. It goes on when nobody follows it. */
export async function startSshCommand(client: Caller, hostId: string, command: string): Promise<SshRun> {
  const { run } = await client.call<{ readonly run?: SshRun }>('ssh.exec', { hostId, command, wait: false });
  if (!run) throw new Error(`The command has run. ${TOO_OLD}`);
  return run;
}

async function aboutKey<T>(client: Caller, method: string, params: Readonly<Record<string, unknown>>, options?: Parameters<Caller['call']>[2]): Promise<T> {
  try {
    return await client.call<T>(method, params, options);
  } catch (err) {
    throw isUnknownMethod(err) ? new Error('GoodVibes on that computer is too old to trust the key of an SSH host from here. Update it there first.') : err;
  }
}

/** Connects to a host. Gives back the key it shows when that isn't one that is known for it, and fails when it can't be reached. */
export const checkSshHost = async (client: Caller, hostId: string, signal?: AbortSignal): Promise<SshHostKey | undefined> =>
  (await aboutKey<{ readonly hostKey?: SshHostKey }>(client, 'ssh.hosts.check', { hostId }, { isRepeatable: true, isShown: true, signal })).hostKey;

/** From now on the host is known by the key it has shown. */
export const trustSshKey = (client: Caller, hostId: string, { name, key }: SshHostKey): Promise<unknown> =>
  aboutKey(client, 'ssh.hosts.trust', { hostId, name, key });

/** Forgets the key that is known for a host, which shows its new one as an unknown one then. */
export const forgetSshKey = (client: Caller, hostId: string): Promise<unknown> => aboutKey(client, 'ssh.hosts.forgetKey', { hostId });

/** Trusts the key that has kept a command from running, and runs it now. The agent runs its own commands again itself. */
export async function trustKeyAndRun(client: Caller, { id, hostId, command, sessionId, hostKey }: SshRun): Promise<SshRun | undefined> {
  if (hostKey) await trustSshKey(client, hostId, hostKey);
  if (sessionId !== undefined) return undefined;
  const run = await startSshCommand(client, hostId, command);
  await client.call('ssh.forget', { runId: id });
  return run;
}

/** Ends it with everything it has started on the host. */
export async function stopSshCommand(client: Caller, runId: string): Promise<SshRun> {
  return (await client.call<{ readonly run: SshRun }>('ssh.stop', { runId }, { isRepeatable: true, isShown: true })).run;
}

export interface SshRunReader {
  /** Gets what it writes, as it comes, in whole characters, with 1 for what the command writes as errors. More is read once it is done with that. */
  readonly onPiece: (piece: Uint8Array<ArrayBuffer>, stream: 0 | 1) => Promise<void> | void;
  /** When so many bytes of the end are enough, what is before them is not read. Asked before each question. */
  readonly last?: (() => number | undefined) | undefined;
  /** Something before the next text was not read. */
  readonly onLeftOut?: (() => void) | undefined;
  /** What is known of it now, after all text of an answer. */
  readonly onRun?: ((run: SshRun) => void) | undefined;
  /** Ends the reading, not the command. */
  readonly signal?: AbortSignal | undefined;
}

/** Hands over what a command writes until it has ended and all of it was read. */
export async function followSshRun(client: Caller, runId: string, { onPiece, last, onLeftOut, onRun, signal }: SshRunReader): Promise<SshRun> {
  for (let read = 0, kept = Infinity; ;) {
    const enough = last?.() ?? Infinity;
    const from = kept - read > enough ? -enough : read;
    const part = await client.call<SshRunOutput>('ssh.output', { runId, from, waitMs: WAIT_MS }, { isRepeatable: true, isShown: true, signal });
    if (part.from > read) onLeftOut?.();
    for (const { stream, base64 } of part.pieces) await onPiece(bytesOf(base64), stream);
    read = part.next;
    ({ kept } = part.run);
    onRun?.(part.run);
    if (part.run.state === 'ended' && read >= kept) return part.run;
    if (read - part.from < SMALL_BYTES) await pause(signal);
  }
}

/** So much of an output is in a window, and up to half as much again. */
const IN_WINDOW = 200_000;

export interface SshRunWindow {
  /** The end of what the command has written so far. */
  readonly text: string;
  /** Nothing of it is missing before that. */
  readonly isWhole: boolean;
}

/**
 * Shows the end of what a command writes for as long as it runs. While somebody reads further up in it, nothing is taken
 * away there: more is added until the window is full, and the rest is read once `isAtEnd` says that they are done.
 */
export async function showSshRun(client: Caller, runId: string, onWindow: (shown: SshRunWindow) => void, isAtEnd: () => boolean, signal: AbortSignal): Promise<void> {
  let text = '';
  let isWhole = true;
  const isFull = (): boolean => text.length > 1.5 * IN_WINDOW;
  const makeRoom = (): void => {
    if (!isFull()) return;
    const line = text.indexOf('\n', text.length - IN_WINDOW);
    text = text.slice(line < 0 ? -IN_WINDOW : line + 1);
    isWhole = false;
  };
  await followSshRun(client, runId, {
    last: () => (text === '' || isAtEnd() ? IN_WINDOW : undefined),
    signal,
    onLeftOut: () => {
      text = '';
      isWhole = false;
    },
    onPiece: async (piece) => {
      while (isFull() && !isAtEnd()) await pause(signal);
      makeRoom();
      text += new TextDecoder('utf-8', { ignoreBOM: true }).decode(piece);
    },
    onRun: () => {
      if (isAtEnd()) makeRoom();
      onWindow({ text: linesAsDrawn(text), isWhole });
    },
  });
}

/** Whether it runs and since when, or how it ended. */
export const sshRunState = ({ state, startedAt, host, hostKey, ending = 'Ended.' }: SshRun, now: number): string =>
  hostKey ? `Nothing was run. ${sshHostKeyText(host, hostKey)}` : state === 'ended' ? ending : state === 'stopping' ? 'Being stopped' : `Running for ${formatRunning(now - startedAt)}`;

/** What is missing of the output, because there was no room for it. */
export const sshOutputMissing = ({ state, bytes, kept }: SshRun): string | undefined =>
  state === 'ended' && kept < bytes ? `Only the first ${fileSizeText(kept)} of ${fileSizeText(bytes)} are kept, because the disk had no room for more.` : undefined;

/** Everything a command has written until now, in pieces. */
export async function wholeSshOutput(client: Caller, runId: string): Promise<Uint8Array<ArrayBuffer>[]> {
  const pieces: Uint8Array<ArrayBuffer>[] = [];
  let end: number | undefined;
  for (let next = 0; ;) {
    const part = await client.call<SshRunOutput>('ssh.output', { runId, from: next }, { isRepeatable: true });
    for (const { base64 } of part.pieces) pieces.push(bytesOf(base64));
    end ??= part.run.kept;
    if (part.next >= end || part.next === next) return pieces;
    next = part.next;
  }
}

const bytesOf = (base64: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(base64), (one) => one.charCodeAt(0));

function pause(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const leave = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('No longer followed'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', leave);
      resolve();
    }, BETWEEN_MS);
    if (signal?.aborted) leave();
    else signal?.addEventListener('abort', leave, { once: true });
  });
}
