/**
 * What is left in a systemd service when its main process ends. systemd starts the service again only when nothing is in
 * it any more, however long that takes. A process that hangs in the system, as with a network folder that doesn't answer,
 * can't be ended before that goes on, so it gets a scope of its own and the service is free of it.
 */
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isInUnit } from './processes.ts';
import { KILLED_MS, LOOK_AGAIN_MS, mayEnd, PROGRAM_STOP_GRACE_MS } from './program-remains.ts';
import { runCommand } from './run-command.ts';

/** Where the groups of all units are. */
const GROUPS = '/sys/fs/cgroup';

/** What a command of systemd says. */
async function output(argv: readonly string[]): Promise<string> {
  const env = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  const { exitCode, stdout, stderr } = await runCommand(argv, { env: Object.fromEntries(env) });
  if (exitCode !== 0) throw new Error(stderr.trim() || `${argv[0]} ended with ${exitCode}`);
  return stdout;
}

/** These properties of a unit of this user. */
async function propertiesOf<Name extends string>(unit: string, names: readonly Name[]): Promise<Partial<Record<Name, string>>> {
  const lines = (await output(['systemctl', '--user', 'show', ...names.map((name) => `--property=${name}`), unit])).split('\n');
  const found: Partial<Record<Name, string>> = {};
  for (const name of names) {
    const line = lines.find((one) => one.startsWith(`${name}=`));
    if (line) found[name] = line.slice(name.length + 1);
  }
  return found;
}

/** The processes in a group and in those below it, without this one and those that nobody but another user can end. */
async function processesIn(group: string): Promise<number[]> {
  const folder = join(GROUPS, group);
  const files = (await readdir(folder, { recursive: true }).catch(() => [])).filter((name) => /(?:^|\/)cgroup\.procs$/.test(name));
  const lists = await Promise.all(files.map((name) => readFile(join(folder, name), 'latin1').catch(() => '')));
  return lists.flatMap((list) => list.split('\n').filter(Boolean).map(Number)).filter((pid) => pid !== process.pid && mayEnd(pid));
}

/** Whether a process was killed already, and is still there. */
async function isKilled(pid: number): Promise<boolean> {
  const status = await readFile(`/proc/${pid}/status`, 'latin1').catch(() => '');
  // Bit masks of the signals that wait for it; SIGKILL is the ninth.
  return [...status.matchAll(/^(?:SigPnd|ShdPnd):\s*([\da-f]+)$/gm)].some(([, mask]) => (BigInt(`0x${mask}`) >> 8n) % 2n === 1n);
}

function signalAll(pids: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Gone since, or not ours to end.
    }
  }
}

/** Run in a new scope with the number of a process, brings that process into it. */
const TAKE_OVER = 'read -r group < /proc/self/cgroup && echo "$1" > "/sys/fs/cgroup${group#0::}/cgroup.procs"';

/** Gives a process that can't be ended a scope of its own. Returns what it is, or nothing when it is gone since. */
async function moveOut(pid: number): Promise<string | undefined> {
  try {
    const name = (await readFile(`/proc/${pid}/comm`, 'utf8')).trim();
    // Not by a message to systemd, which could do it as well: that needs a bus, and not every server has one.
    await output([
      'systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=goodvibes-left-${randomUUID().slice(0, 8)}.scope`,
      '--description=Ended by GoodVibes, hangs in the system', '--property=Delegate=yes', '--', '/bin/sh', '-c', TAKE_OVER, 'goodvibes', String(pid),
    ]);
    return `${name} (process ${pid})`;
  } catch {
    return undefined;
  }
}

/**
 * Waits a while for processes that were told to end, and ends what is left of them by force. What doesn't go even then
 * gets a scope of its own. Returns what that was.
 */
async function endTold(thoseLeft: () => Promise<readonly number[]>): Promise<readonly string[]> {
  const until = async (isSo: () => Promise<boolean>, ms: number): Promise<void> => {
    for (const giveUpAt = Date.now() + ms; Date.now() < giveUpAt && !await isSo();) {
      await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
    }
  };
  await until(async () => !(await Promise.all((await thoseLeft()).map(isKilled))).includes(false), PROGRAM_STOP_GRACE_MS);
  signalAll(await thoseLeft(), 'SIGKILL');
  await until(async () => (await thoseLeft()).length === 0, KILLED_MS);
  const left = await thoseLeft();
  const killed = await Promise.all(left.map(isKilled));
  const moved = await Promise.all(left.filter((_, i) => killed[i]).map(moveOut));
  return moved.filter((one) => one !== undefined);
}

/**
 * For the main process of a service, as the last it does: ends all else in the service, gently first, because systemd kills
 * it at once when the main process has ended. Does nothing where systemd is told to leave the rest alone.
 */
export async function endRestOfUnit(unit: string): Promise<void> {
  if (process.platform !== 'linux' || !await isInUnit('self', unit)) return;
  const { MainPID, KillMode, ControlGroup } = await propertiesOf(unit, ['MainPID', 'KillMode', 'ControlGroup']);
  if (MainPID !== String(process.pid) || !ControlGroup || !['mixed', 'control-group'].includes(KillMode ?? '')) return;
  signalAll(await processesIn(ControlGroup), 'SIGTERM');
  await endTold(() => processesIn(ControlGroup));
}

/**
 * For whoever waits for the end of a service whose main process has ended without that, as in a crash or in a version that
 * didn't do it yet: ends what systemd has told to end and waits for without a limit. Returns what had to be left behind.
 */
export async function freeEndedUnit(unit: string): Promise<readonly string[]> {
  const look = async (): Promise<string | undefined> => {
    const { MainPID, SubState, TimeoutStopUSec, ControlGroup } = await propertiesOf(unit, ['MainPID', 'SubState', 'TimeoutStopUSec', 'ControlGroup']);
    const isWaiting = SubState?.endsWith('-sigkill') || (SubState?.endsWith('-sigterm') && TimeoutStopUSec === 'infinity');
    return MainPID === '0' && isWaiting ? ControlGroup : undefined;
  };
  const group = await look();
  if (!group) return [];
  const told = new Set(await processesIn(group));
  // Only those, and only if it still waited after they were read: the service may be started again at any moment.
  if (await look() !== group) return [];
  return endTold(async () => (await processesIn(group)).filter((pid) => told.has(pid)));
}
