/**
 * What is left in a systemd service when its main process ends. systemd starts the service again only when nothing is in
 * it any more, however long that takes. A process that hangs in the system, as with a network folder that doesn't answer,
 * can't be ended before that goes on, so it gets a scope of its own and the service is free of it.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { byProgram, endingGroups, endToldPrograms, processesOfGroups, programName, type SayWaiting } from '@goodvibes/sandbox';
import { isInUnit } from './processes.ts';
import { KILLED_MS, LOOK_AGAIN_MS, mayEnd } from './program-remains.ts';
import { runCommand } from './run-command.ts';

/**
 * Where the groups of all units are, and by what name `/proc/<number>/cgroup` lists the group systemd has put a process
 * in. Before systemd 243 (as in Red Hat Enterprise Linux 8), that is one of several trees.
 */
const GROUPS = existsSync('/sys/fs/cgroup/cgroup.controllers')
  ? { folder: '/sys/fs/cgroup', name: '' }
  : { folder: '/sys/fs/cgroup/systemd', name: 'name=systemd' };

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
    // A command that is there several times has a line for each.
    const values = lines.filter((line) => line.startsWith(`${name}=`)).map((line) => line.slice(name.length + 1));
    if (values.length > 0) found[name] = values.join('\n');
  }
  return found;
}

/** The processes in a group and in those below it, without this one and those that nobody but another user can end. */
async function processesIn(group: string): Promise<number[]> {
  const folder = join(GROUPS.folder, group);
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

/** Run in a new scope, brings a process into it: gets its number, and `GROUPS`. */
const TAKE_OVER = `
while IFS=: read -r _ name group; do
  [ "$name" = "$3" ] && echo "$1" > "$2$group/cgroup.procs" && exit
done < /proc/self/cgroup
exit 1`;

/** Gives a process that can't be ended a scope of its own. Returns what it is, or nothing when it is gone since. */
async function moveOut(pid: number): Promise<string | undefined> {
  try {
    const name = await programName([pid]);
    if (!name) return undefined;
    // Not by a message to systemd, which could do it as well: that needs a bus, and not every server has one.
    await output([
      'systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=goodvibes-left-${randomUUID().slice(0, 8)}.scope`,
      '--description=Ended by GoodVibes, hangs in the system', '--property=Delegate=yes', '--',
      '/bin/sh', '-c', TAKE_OVER, 'goodvibes', String(pid), GROUPS.folder, GROUPS.name,
    ]);
    return name;
  } catch {
    return undefined;
  }
}

/**
 * Waits for processes that were told to end, as long as they go on working, and ends the others by force. What doesn't go
 * even then gets a scope of its own. Returns what that was.
 */
async function endTold(thoseLeft: () => Promise<readonly number[]>, say?: SayWaiting, timeIsUp?: AbortSignal): Promise<readonly string[]> {
  await endToldPrograms({
    left: async () => {
      const pids = await thoseLeft();
      const killed = await Promise.all(pids.map(isKilled));
      return byProgram(pids.filter((_, i) => !killed[i]));
    },
    kill: (programs) => signalAll([...programs.values()].flat(), 'SIGKILL'),
    say,
    timeIsUp,
  });
  for (const giveUpAt = Date.now() + KILLED_MS; Date.now() < giveUpAt && (await thoseLeft()).length > 0;) {
    await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
  }
  const moved = await Promise.all((await thoseLeft()).map(moveOut));
  return moved.filter((one) => one !== undefined);
}

/**
 * The variable a program gets that systemd runs in a service that has ended, to end what is left in it. A service whose
 * entry says so ends all of that itself, and `KillMode=process` in it only keeps systemd from doing it.
 */
export const AFTER_A_CRASH = 'GOODVIBES_SERVICE_ENDED';

/** Whether the person wants the programs that a service has started to go on without it. */
async function letsRestGoOn(unit: string, killMode: string | undefined, afterTheEnd: string | undefined): Promise<boolean> {
  if (killMode === 'mixed' || killMode === 'control-group') return false;
  if (killMode !== 'process' || !afterTheEnd?.includes(AFTER_A_CRASH)) return true;
  // One of these lines comes with the line for after the end, another one is from the person.
  return ((await output(['systemctl', '--user', 'cat', unit])).match(/^\s*KillMode\s*=/gm)?.length ?? 0) > 1;
}

/**
 * Ends all else in a service, gently first. Called by its main process as the last it does, or after that has ended by
 * itself by a program that systemd runs then, and tells when its time is up. Returns what had to be left behind.
 */
export async function endRestOfUnit(unit: string, say?: SayWaiting, timeIsUp?: AbortSignal): Promise<readonly string[]> {
  if (process.platform !== 'linux' || !await isInUnit('self', unit)) return [];
  const { MainPID, KillMode, ExecStopPost, ControlGroup } = await propertiesOf(unit, ['MainPID', 'KillMode', 'ExecStopPost', 'ControlGroup']);
  if (!['0', String(process.pid)].includes(MainPID ?? '') || !ControlGroup || await letsRestGoOn(unit, KillMode, ExecStopPost)) return [];
  // Many programs take being told twice as an order to drop everything.
  const told = new Set([...(await processesOfGroups([...endingGroups()])).values()].flat());
  signalAll((await processesIn(ControlGroup)).filter((pid) => !told.has(pid)), 'SIGTERM');
  return endTold(() => processesIn(ControlGroup), say, timeIsUp);
}

/**
 * For whoever waits for the end of a service whose main process has ended without that, as in a version that didn't do it
 * yet: ends what systemd has told to end and waits for without a limit. Returns what had to be left behind.
 */
export async function freeEndedUnit(unit: string, say?: SayWaiting): Promise<readonly string[]> {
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
  return endTold(async () => (await processesIn(group)).filter((pid) => told.has(pid)), say);
}

/**
 * The programs that are still in a service while it ends, by a number that stays their own. Without the service itself and
 * what systemd runs for its end.
 */
export async function programsInEndingUnit(unit: string): Promise<ReadonlyMap<number, string>> {
  const { ActiveState, MainPID, ControlPID, ControlGroup } = await propertiesOf(unit, ['ActiveState', 'MainPID', 'ControlPID', 'ControlGroup']);
  if (ActiveState !== 'deactivating' || !ControlGroup) return new Map();
  const own = [MainPID, ControlPID];
  const programs = await byProgram((await processesIn(ControlGroup)).filter((pid) => !own.includes(String(pid))));
  const named = await Promise.all([...programs].map(async ([program, pids]) => [program, await programName(pids)] as const));
  return new Map(named.filter(([, name]) => name));
}
