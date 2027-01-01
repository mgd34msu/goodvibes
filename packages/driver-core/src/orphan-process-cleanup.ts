/**
 * Nothing a program started outlives it, and neither it nor they outlive the daemon.
 *
 * Every start has an id, which the program and all it starts carry in their environment. Where systemd
 * runs for the user, the program also has a scope of its own, which a process in it does not leave by
 * starting a new session. Beside the program waits a small shell on a pipe whose other end only the
 * daemon holds: the pipe closes when the daemon dies, however it dies, and the shell ends what is left.
 */
import { randomUUID } from 'node:crypto';
import { PROGRAM_NAMES, unrefTimer, type DriverId } from '@goodvibes/contracts';
import {
  carriedWith, detectLinuxCgroupAvailability, forgetOpenFile, hasVariable, isInUnit, mayEnd, readUntold, readWithHolders, signalProcesses,
  stillRunning, withChildren, type ProgramMark, type SeenProcess,
} from '@goodvibes/sandbox';
import { runCommand } from './run-command.ts';

/**
 * How long a stopped program has to end by itself before it is killed. It needs the time to stop the
 * commands it started and to run the user's exit hooks: without a sandbox nothing else does.
 */
export const PROGRAM_STOP_GRACE_MS = 5_000;

const ID = 'GOODVIBES_PROGRAM_ID';
/** On the watching shell and what it runs, so that they are not taken for the program's own. */
const WATCHES = 'GOODVIBES_WATCHED_PROGRAM';
/** Stands before the id on that shell's command line, for macOS, which hides its variables. */
const WATCHER_NAME = 'goodvibes-watch';
const GRACE_SECONDS = PROGRAM_STOP_GRACE_MS / 1_000;
/** On macOS every look starts a program. */
export const LOOK_AGAIN_MS = process.platform === 'linux' ? 10 : 50;
/** How long the system may take to clear away a process that was killed. */
export const KILLED_MS = 1_000;
/** What may be somebody else's can run for days. */
const LOOK_AT_UNTOLD_MS = 30_000;
/** systemd kills what is left in a scope after the grace itself; the rest is for it to answer. */
const STOP_SCOPE_MS = PROGRAM_STOP_GRACE_MS + 10_000;

export interface ProgramIdentity {
  readonly id: string;
  /** The systemd scope it runs in. */
  readonly unit?: string | undefined;
}

export interface ProgramLaunch extends ProgramIdentity {
  readonly env: Readonly<Record<string, string>>;
  /** Goes before the program's own command line. */
  readonly launcher?: { readonly argv: readonly string[]; readonly mark: ProgramMark } | undefined;
}

/**
 * Arguments: the text of WATCH, the id, the scope or nothing, what the program carries beside the id, then the program
 * with its arguments. The shell starts the watcher as nobody's child and then becomes the program. It gives no variable
 * a value, since the program would inherit it. Descriptor 3 is the daemon's pipe, and 4 the program's open file if it has one.
 */
const LAUNCH = `
( export ${WATCHES}="$2"; unset ${ID}; exec /bin/sh -c "$1" ${WATCHER_NAME} "$2" "$3" "$$" "$4" <&3 3<&- 4<&- >/dev/null 2>&1 & )
if { true <&4; } 2>/dev/null; then exec 3<&4 4<&-; else exec 3<&-; fi
shift 4
exec "$@"`;

/**
 * Arguments: the id, the scope or nothing, the program's process group, and what it carries beside the id: a number, or
 * the path of an open file. On macOS, a file beside that one names what it has left running (see "mac-orphan-record.ts" in the
 * sandbox package). This shell is in that group too, so the group's number cannot become another's meanwhile. A
 * line from the daemon says that there is nothing to do; the end of the pipe without one says that the daemon is gone.
 */
const WATCH = `
trap '' HUP INT TERM
IFS= read -r said && exit 0
[ -n "$2" ] && systemctl --user --no-block stop "$2" && exit 0
started() {
  if [ -r /proc/self/environ ]; then
    {
      grep -lszxF "${ID}=$1" /proc/[0-9]*/environ
      case "$2" in
        /*) ls -l /proc/[0-9]*/fd/3 | grep -F "/\${2##*/}" ;;
        *) grep -lsE "^Max file locks +$2 " /proc/[0-9]*/limits ;;
      esac
    } | cut -d/ -f3 | sort -u | grep -vxF "$$" # This shell carries the number too
  else
    [ -f "$2" ] && [ -O "$2" ] && [ ! -L "$2" ] && [ ! -s "$2" ] && /usr/sbin/lsof -nPw -t -- "$2"
    [ -f "$2.left" ] && [ -O "$2.left" ] && [ ! -L "$2.left" ] && cut -d' ' -f1 "$2.left" | grep -vxF "$$"
    ps -xwwE -o pid=,command= | while read -r pid rest; do
      case " $rest " in *" ${ID}=$1 "*) echo "$pid" ;; esac
    done
  fi
}
for signal in TERM KILL; do
  for pid in $(started "$1" "$4"); do kill -s "$signal" "$pid"; done
  case "$signal $4" in "KILL /"*) rm -f "$4" "$4.left" ;; esac
  # The last one ends this shell too
  kill -s "$signal" -- "-$3"
  sleep ${GRACE_SECONDS}
done`;

/** `systemd-run`, when this user has a systemd of their own that starts scopes. Tried once. */
function scopeStarter(env: Readonly<Record<string, string>>): string | undefined {
  // It gets the program's environment; `systemctl` gets the daemon's later.
  if (process.platform !== 'linux' || !env['XDG_RUNTIME_DIR'] || !process.env['XDG_RUNTIME_DIR']) return undefined;
  if (Bun.which('systemctl') === null) return undefined;
  const { available, systemdRunPath } = detectLinuxCgroupAvailability();
  return available ? systemdRunPath ?? undefined : undefined;
}

/** The id for a program that is started with `startMarked`, and the mark that carries it. */
export function markForProgram(): { readonly id: string; readonly mark: ProgramMark } {
  const id = randomUUID();
  return { id, mark: { [ID]: id } };
}

/** How to start a program. A sandbox ends what is in it by itself. */
export function programLaunch(driverId: DriverId, env: Readonly<Record<string, string>>, isContained: boolean): ProgramLaunch {
  const id = randomUUID();
  if (process.platform === 'win32') return { id, env };
  if (isContained) return { id, env: { ...env, [ID]: id } };
  const starter = scopeStarter(env);
  const unit = starter && `goodvibes-${driverId}-${id.slice(0, 8)}.scope`;
  const scope = !starter ? [] : [
    starter, '--user', '--scope', '--quiet', '--collect', `--unit=${unit}`,
    // Without one, the journal gets the program's whole command line.
    `--description=${PROGRAM_NAMES[driverId]} in GoodVibes`,
    `--property=TimeoutStopSec=${GRACE_SECONDS}s`, '--property=Delegate=yes', '--',
  ];
  // systemd-run adds this variable, by which some programs take themselves for a service.
  const launch = starter && env['INVOCATION_ID'] === undefined ? `unset INVOCATION_ID${LAUNCH}` : LAUNCH;
  return {
    id,
    unit,
    env: { ...env, [ID]: id },
    launcher: { argv: [...scope, '/bin/sh', '-c', launch, 'goodvibes', WATCH, id, unit ?? '', carriedWith(id)], mark: { [ID]: id } },
  };
}

/** Whether the program, or something it started, started this process. True for the program itself. */
export function belongsTo(seen: SeenProcess, program: ProgramIdentity): boolean {
  return hasVariable(seen, ID, program.id);
}

/** Ends a scope with everything in it, but never the one this process is in itself. */
async function stopScope(unit: string): Promise<void> {
  if (await isInUnit('self', unit)) return;
  const env = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  await runCommand(['systemctl', '--user', 'stop', unit], { env: Object.fromEntries(env), timeoutMs: STOP_SCOPE_MS });
}

/**
 * Ends what a program that is gone has left running. With `leftover` the program itself was still there
 * when it was looked at, and is ended as well.
 */
export async function endRemains(
  program: ProgramIdentity,
  { leftover, graceMs = PROGRAM_STOP_GRACE_MS }: {
    readonly leftover?: SeenProcess | undefined;
    readonly graceMs?: number | undefined;
  } = {},
): Promise<void> {
  if (program.unit) {
    await stopScope(program.unit).catch(() => {
      // What is in it is found by the id as well.
    });
  }
  const isWatcher = (one: SeenProcess): boolean =>
    hasVariable(one, WATCHES, program.id) || one.variables.includes(`${WATCHER_NAME} ${program.id}`);
  const find = async (): Promise<SeenProcess[]> => {
    const { seen, holders } = await readWithHolders([program.id]);
    const watcher = seen.find(isWatcher);
    const itself = leftover && seen.find(({ pid, startTime }) => pid === leftover.pid && startTime === leftover.startTime);
    // A group keeps its number as long as one of these is in it. After that it may be a stranger's.
    const group = watcher?.groupId ?? (itself?.groupId === itself?.pid ? itself?.groupId : undefined);
    return seen.filter((one) =>
      !isWatcher(one) && (belongsTo(one, program) || holders.get(program.id)?.has(one.pid) || one === itself || one.groupId === group));
  };
  const found = await find();
  if (found.length > 0) {
    await signalProcesses(found, 'SIGTERM');
    const stubborn = await stillThereAfter(found, graceMs);
    // Something may have been started in answer to the first signal.
    const last = [...stubborn, ...await find()];
    await signalProcesses(last, 'SIGKILL');
    await stillThereAfter(last, KILLED_MS);
  }
  await forgetOpenFile(program.id);
}

/** A program that was started with the mark of `markForProgram` and leads a process group of its own. */
export interface RunningProgram extends ProgramIdentity {
  readonly pid: number;
  /** As in `WrappedCommand`. */
  readonly processesAbove: number;
  readonly startedAt: number;
  readonly exited: Promise<unknown>;
  /** Signals it with everything in its group. */
  readonly signal: (signal: 'SIGTERM' | 'SIGKILL') => void;
  /** `signal` reaches everything it has started, also outside its group: it runs in a sandbox of bubblewrap. */
  readonly isAllSignalled: boolean;
}

/** Something of a program that nobody can end any sooner, or of which nobody can say whether it belongs to it. */
export interface NotEnded {
  /** That as a sentence. */
  readonly text: string;
  readonly whenGone: Promise<void>;
}

async function whenGone(processes: readonly SeenProcess[], lookAgainMs = KILLED_MS): Promise<void> {
  for (let left = processes; left.length > 0; left = await stillRunning(left)) {
    await new Promise<void>((resolve) => unrefTimer(setTimeout(resolve, lookAgainMs)));
  }
}

/** What may be left of a program that has ended with everything that is known to be its own. */
async function untoldOf(program: RunningProgram): Promise<NotEnded | undefined> {
  const left = await readUntold(program.id, program.startedAt).catch(() => []);
  if (left.length === 0) return undefined;
  const names = left.map(({ pid, variables }) => `${[...variables.trim()].slice(0, 200).join('')} (process ${pid})`).join(', ');
  const [it, runs] = left.length === 1 ? ['this program, which still runs', 'It was not ended'] : ['these programs, which still run', 'They were not ended'];
  return { text: `It could not be found out whether it has started ${it}: ${names}. ${runs}.`, whenGone: whenGone(left, LOOK_AT_UNTOLD_MS) };
}

/**
 * Ends a program with everything it started, also what has left its group, and returns when nothing of it is left. That
 * takes a moment longer than the program itself: a sandbox is killed at once, and then the system ends what was in it. What
 * hangs in the system, as with a network folder that doesn't answer, can't be ended before that goes on: it is killed
 * and then returned.
 */
export async function endWholeProgram(program: RunningProgram, graceMs: number): Promise<NotEnded | undefined> {
  const left = await endAllOf(program, graceMs);
  await forgetOpenFile(program.id);
  return left;
}

async function endAllOf(program: RunningProgram, graceMs: number): Promise<NotEnded | undefined> {
  let hasExited = false;
  void program.exited.then(() => { hasExited = true; });
  const find = async (): Promise<SeenProcess[]> => {
    const { seen, holders } = await readWithHolders([program.id]).catch(() => ({ seen: [], holders: new Map<string, ReadonlySet<number>>() }));
    // No other process gets the number of one that has ended while something is left in its group.
    const group = !hasExited || !seen.some(({ pid }) => pid === program.pid) ? program.pid : undefined;
    // One that gives itself another name can write over its variables. Its parent is still known.
    return withChildren(seen, (one) =>
      belongsTo(one, program) || holders.get(program.id)?.has(one.pid) || one.pid === group || one.groupId === group);
  };
  const nameOf = ({ pid, startTime }: SeenProcess): string => `${pid} ${startTime}`;
  let left = await find();
  // A helper stands directly below the first process. It ends by itself after the others, and puts things in order then.
  const helper = program.processesAbove > 1 ? left.find(({ parentPid }) => parentPid === program.pid) : undefined;
  const withoutHelper = (): SeenProcess[] => left.filter((one) => !helper || nameOf(one) !== nameOf(helper));
  // Many programs take being told twice as an order to drop everything.
  program.signal('SIGTERM');
  if (!program.isAllSignalled) await signalProcesses(withoutHelper().filter(({ groupId }) => groupId !== program.pid), 'SIGTERM');
  let killed: ReadonlySet<string> | undefined;
  for (let giveUpAt = Date.now() + graceMs; ; giveUpAt = Date.now() + KILLED_MS) {
    while ((left.length > 0 || !hasExited) && Date.now() < giveUpAt) {
      await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
      left = await stillRunning(left);
    }
    // Something may have been started since the last look.
    left = [...new Map([...left, ...await find()].map((one) => [nameOf(one), one])).values()];
    if (left.length === 0) {
      if (hasExited) return await untoldOf(program);
      if (!mayEnd(program.pid)) {
        return { text: 'A program of it runs as another user, so GoodVibes can\'t end it.', whenGone: program.exited.then(() => {}) };
      }
      if (killed) return undefined;
    }
    if (killed && left.every((one) => killed?.has(nameOf(one)))) {
      return { text: 'A program of it was killed, but the system has not cleared it away yet.', whenGone: whenGone(left) };
    }
    program.signal('SIGKILL');
    await signalProcesses(withoutHelper(), 'SIGKILL');
    killed = new Set([...killed ?? [], ...left.map(nameOf)]);
  }
}

/** Waits for processes to end, at most this long. Returns those that did not. */
async function stillThereAfter(processes: readonly SeenProcess[], ms: number): Promise<readonly SeenProcess[]> {
  const giveUpAt = Date.now() + ms;
  let left = processes;
  while (left.length > 0 && Date.now() < giveUpAt) {
    await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
    left = await stillRunning(left);
  }
  return left;
}
