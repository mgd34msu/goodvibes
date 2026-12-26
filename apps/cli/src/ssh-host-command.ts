/** A command on a registered SSH host, started with `/ssh exec` or `goodvibes ssh exec`. */
import { followSshRun, sshOutputMissing, startSshCommand, stopSshCommand, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { SshRun } from '@goodvibes/contracts/ssh-runs';
import { RemoteCommandError } from './ssh-commands.ts';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';
import { PieceText, type CommandStarter } from './typed-command.ts';

type OnPiece = (piece: Uint8Array, stream: 0 | 1) => Promise<void> | void;

/** Runs it until it has ended. When `signal` ends it, what it has written until then still comes. */
async function runToEnd(client: GoodVibesClient, hostId: string, command: string, onPiece: OnPiece, signal: AbortSignal): Promise<SshRun> {
  const { id } = await startSshCommand(client, hostId, command);
  let stop = (): void => {};
  const cannotStop = new Promise<never>((_, reject) => {
    stop = () => void stopSshCommand(client, id).catch(reject);
  });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try {
    const run = await Promise.race([followSshRun(client, id, { onPiece }), cannotStop]);
    const missing = sshOutputMissing(run);
    if (missing) await onPiece(new TextEncoder().encode(`\n[${missing}]\n`), 1);
    return run;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** For `/ssh exec`, which shows it like a command typed with `!`. */
export const onSshHost = (client: GoodVibesClient, hostId: string, command: string): CommandStarter => async (onPiece, signal) => {
  const { exitCode, ending = 'Ended.', mayStillRun } = await runToEnd(client, hostId, command, onPiece, signal);
  if (exitCode === undefined) throw new RemoteCommandError(ending, mayStillRun ? undefined : true);
  return { exitCode, ending };
};

/** Why it could not be written, or nothing once there is room for more. */
const written = (to: NodeJS.WriteStream, what: string | Uint8Array): Promise<NodeJS.ErrnoException | null | undefined> =>
  new Promise((resolve) => { to.write(what, resolve); });

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/** For `goodvibes ssh exec`. The first Ctrl+C ends the command, the second one doesn't wait for that. */
export async function runSshHostCommand({ client, hostId, command, isJson, streams, out, errOut }: {
  readonly client: GoodVibesClient;
  readonly hostId: string;
  readonly command: string;
  /** Prints one value at the end instead of the output as it comes. */
  readonly isJson: boolean;
  /** The two outputs of this program, where `out` and `errOut` write to them. */
  readonly streams?: readonly [NodeJS.WriteStream, NodeJS.WriteStream] | undefined;
  readonly out: (text: string) => void;
  readonly errOut: (text: string) => void;
}): Promise<number> {
  const collected: [Uint8Array[], Uint8Array[]] = [[], []];
  const texts = [new PieceText(stripAllAnsi), new PieceText(stripAllAnsi)] as const;
  let isInLine = false;
  let isRead = true;
  const stopper = new AbortController();
  const write: OnPiece = async (piece, stream) => {
    isInLine = piece.at(-1) !== 10;
    const to = streams?.[stream];
    if (!to) {
      (stream === 0 ? out : errOut)(texts[stream].add(piece));
      return;
    }
    // A terminal gets no escape sequences of another computer, and anything else gets every byte.
    const problem = await written(to, to.isTTY ? texts[stream].add(piece) : piece);
    if (!problem || stopper.signal.aborted) return;
    // `head` has read enough
    if (problem.code === 'EPIPE') isRead = false;
    else errOut(`The output could not be written: ${problem.message}\n`);
    stopper.abort();
  };

  let leave = (): void => {};
  const hasLeft = new Promise<undefined>((resolve) => { leave = () => resolve(undefined); });
  const onSignal = (): void => {
    if (stopper.signal.aborted) leave();
    stopper.abort();
  };
  for (const name of SIGNALS) process.on(name, onSignal);
  try {
    const ran = runToEnd(client, hostId, command, isJson ? (piece, stream) => { collected[stream].push(piece); } : write, stopper.signal);
    const run = await Promise.race([ran, hasLeft]);
    if (!run) {
      ran.catch(() => {});
      errOut('\nLeft before it was known whether the command has ended.\n');
      return 130;
    }
    const { id: runId, exitCode, ending = 'Ended.', bytes, kept } = run;
    if (isJson) {
      const [stdout, stderr] = collected.map((pieces) => Buffer.concat(pieces).toString('utf8'));
      out(`${JSON.stringify({ hostId, runId, exitCode: exitCode ?? 255, stdout, stderr, ending, timedOut: false, truncated: kept < bytes }, null, 2)}\n`);
    } else if (exitCode !== 0 && isRead) {
      errOut(`${isInLine ? '\n' : ''}${ending}\n`);
    }
    return stopper.signal.aborted ? 130 : exitCode === 0 ? 0 : 1;
  } finally {
    for (const name of SIGNALS) process.off(name, onSignal);
  }
}
