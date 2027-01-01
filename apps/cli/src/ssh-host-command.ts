/** A command on a registered SSH host, started with `/ssh exec` or `goodvibes ssh exec`. */
import { followSshRun, sshOutputMissing, startSshCommand, stopSshCommand, trustSshKey, type GoodVibesClient } from '@goodvibes/client-runtime';
import { sshHostKeyHelp, type SshRun } from '@goodvibes/contracts/ssh-runs';
import { endAsInterrupted, endSignals } from '@goodvibes/sandbox/program-end';
import { RemoteCommandError } from './ssh-commands.ts';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';
import { PieceText, type CommandStarter } from './shell-command-runner.ts';

/** What can be done about the key of a host. */
const UNDER_SSH_HOSTS = 'You can do something about that in the app under SSH Hosts, which /ssh opens in the terminal app.';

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
  const { exitCode, ending = 'Ended.', mayStillRun, hostKey } = await runToEnd(client, hostId, command, onPiece, signal);
  if (exitCode === undefined) throw new RemoteCommandError(`${ending}${hostKey ? ` ${UNDER_SSH_HOSTS}` : ''}`, mayStillRun ? undefined : true);
  return { exitCode, ending };
};

/** Why it could not be written, or nothing once there is room for more. */
const written = (to: NodeJS.WriteStream, what: string | Uint8Array): Promise<NodeJS.ErrnoException | null | undefined> =>
  new Promise((resolve) => { to.write(what, resolve); });

interface HostCommand {
  readonly client: GoodVibesClient;
  readonly hostId: string;
  readonly command: string;
  /** Prints one value at the end instead of the output as it comes. */
  readonly isJson: boolean;
  /** The two outputs of this program, where `out` and `errOut` write to them. */
  readonly streams?: readonly [NodeJS.WriteStream, NodeJS.WriteStream] | undefined;
  readonly out: (text: string) => void;
  readonly errOut: (text: string) => void;
}

/** For `goodvibes ssh exec`. When the host shows a key that nobody has trusted, a person in a terminal is asked. */
export async function runSshHostCommand({ confirm, ...what }: HostCommand & {
  /** Missing when there is nobody to ask. */
  readonly confirm?: ((question: string) => Promise<boolean>) | undefined;
}): Promise<number> {
  const { code, run } = await runOnce(what);
  if (!run?.hostKey || what.isJson) return code;
  const { hostKey, host } = run;
  what.errOut(`${sshHostKeyHelp(host, hostKey)}\n`);
  if (hostKey.known.length > 0 || !confirm) {
    what.errOut(`${UNDER_SSH_HOSTS}${hostKey.known.length > 0 ? '' : ' Or run this command in a terminal, which asks.'}\n`);
    return code;
  }
  if (!await confirm(`Trust this key of ${host} and run the command?`)) return code;
  await trustSshKey(what.client, what.hostId, hostKey);
  await what.client.call('ssh.forget', { runId: run.id });
  return (await runOnce(what)).code;
}

/** The first Ctrl+C ends the command, the second one doesn't wait for that. */
async function runOnce({ client, hostId, command, isJson, streams, out, errOut }: HostCommand): Promise<{ readonly code: number; readonly run?: SshRun }> {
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
  const onSignal = (signal: NodeJS.Signals): void => {
    endAsInterrupted(signal);
    if (stopper.signal.aborted) leave();
    stopper.abort();
  };
  for (const name of endSignals()) process.on(name, onSignal);
  try {
    const ran = runToEnd(client, hostId, command, isJson ? (piece, stream) => { collected[stream].push(piece); } : write, stopper.signal);
    const run = await Promise.race([ran, hasLeft]);
    if (!run) {
      ran.catch(() => {});
      errOut('\nLeft before it was known whether the command has ended.\n');
      return { code: 130 };
    }
    const { id: runId, exitCode, ending = 'Ended.', bytes, kept, hostKey } = run;
    if (isJson) {
      const [stdout, stderr] = collected.map((pieces) => Buffer.concat(pieces).toString('utf8'));
      out(`${JSON.stringify({ hostId, runId, exitCode: exitCode ?? 255, stdout, stderr, ending, timedOut: false, truncated: kept < bytes, hostKey }, null, 2)}\n`);
    } else if (exitCode !== 0 && isRead) {
      errOut(`${isInLine ? '\n' : ''}${ending}\n`);
    }
    return { code: stopper.signal.aborted ? 130 : exitCode === 0 ? 0 : 1, run };
  } finally {
    for (const name of endSignals()) process.off(name, onSignal);
  }
}
