/**
 * How a command ends before it is done. All it has started ends with it, also what has left its process group: a server
 * that puts itself into the background, or something started with `setsid`.
 */
import { unrefTimer } from '@goodvibes/contracts';
import { isEnding, letFinish, noteTold, type KnownProcesses } from './let-finish.ts';
import { numbersBelow, signalProcesses, type SeenProcess } from './processes.ts';
import { hasEnded, lookForThose, nameOf, processesOf, signalCommand, type StartedProgram } from './started-program.ts';

/** In a sandbox of bubblewrap all ends with the command by itself. */
const canLeaveGroup = ({ sandboxedWithBwrap, mark }: StartedProgram): boolean => !sandboxedWithBwrap && Object.keys(mark).length > 0;

async function endOutside(command: StartedProgram, { known, above }: KnownProcesses, graceIsOver: Promise<unknown>): Promise<void> {
  // A helper has a group of its own. It ends by itself after the others, and puts things in order then.
  const outside = (processes: readonly SeenProcess[]): readonly SeenProcess[] =>
    processes.filter((one) => one.groupId !== command.proc.pid && !above.has(nameOf(one)));
  // Once the command has ended, these stand below another process.
  const below = hasEnded(command.proc) ? [] : numbersBelow(command.proc.pid);
  const helper = command.processesAbove > 1 ? below[0] : undefined;
  const first = await lookForThose([command]);
  for (const one of first.seen) if (below.includes(one.pid)) known.add(nameOf(one));
  for (const one of first.seen) if (one.pid === helper) above.add(nameOf(one));
  const told = outside(processesOf(command, first, known));
  await signalProcesses(told, 'SIGTERM');
  for (const one of told) known.add(nameOf(one));
  await graceIsOver;
  // Then it has as long as it goes on working.
  if (isEnding()) return;
  // Something may have been started in answer to that, and be starting others even now.
  for (const killed = new Set<string>(); ;) {
    const left = outside(processesOf(command, await lookForThose([command]), known)).filter((one) => !killed.has(nameOf(one)));
    if (left.length === 0) return;
    await signalProcesses(left, 'SIGKILL');
    for (const one of left) for (const names of [known, killed]) names.add(nameOf(one));
  }
}

/**
 * For when a command is ended, and called just before: ends what it has started outside its process group, by force once
 * `graceIsOver`.
 */
export async function endLeftGroup(command: StartedProgram, graceIsOver: Promise<unknown>): Promise<void> {
  if (!canLeaveGroup(command)) return;
  const { forget, ...processes } = noteTold(command);
  await endOutside(command, processes, graceIsOver).finally(() => { if (!isEnding()) forget(); });
}

/** How long a command has to end by itself. */
const COMMAND_GRACE_MS = 1_500;

/**
 * Ends a command with everything it has started: gently first, and after 1.5 s by force. Then `onForced` is called, since
 * something that belongs to another user may still hold its output open. When GoodVibes itself ends, the command has as
 * long as it goes on working.
 */
export function endCommand(command: StartedProgram, onForced: () => void): void {
  const program = { ...command, onEnd: onForced };
  if (letFinish(program)) return;
  const { forget, ...processes } = noteTold(program);
  const graceIsOver = new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, COMMAND_GRACE_MS)); }).then(() => {
    if (isEnding()) return;
    signalCommand(command.proc, 'SIGKILL', command.sandboxedWithBwrap);
    onForced();
  });
  void (canLeaveGroup(command) ? endOutside(command, processes, graceIsOver) : graceIsOver).catch(() => {}).then(() => { if (!isEnding()) forget(); });
  signalCommand(command.proc, 'SIGTERM', command.sandboxedWithBwrap);
}
