/** The entry `goodvibes service install` writes for the system's service manager. */
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { AFTER_A_CRASH, endRestOfUnit, freeEndedUnit, programsInEndingUnit, runCommand } from '@goodvibes/driver-core';
import { waitingFor, writeFileAtomic } from '@goodvibes/sandbox';

export type ServiceManager = 'systemd' | 'launchd';

export const SYSTEMD_UNIT = 'goodvibes-daemon.service';
export const LAUNCHD_LABEL = 'dev.goodvibes.daemon';

function escapeSystemdValue(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('A path in the service file contains invalid control characters');
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%');
  return /[\s'"]/.test(value) ? `"${escaped}"` : escaped;
}

/** Only in a command does `$` stand for a variable. */
const escapeSystemdExecArg = (value: string): string => escapeSystemdValue(value).replace(/\$/g, () => '$$');

/** The lines of a systemd entry that give the service a variable and say what it runs. */
export const systemdVariable = (name: string, value: string): string => `Environment=${escapeSystemdValue(`${name}=${value}`)}`;
export const systemdCommand = (words: readonly string[]): string => words.map(escapeSystemdExecArg).join(' ');

/** With this, systemd ends only the service itself and leaves alone what that has started, also after a crash. */
const ENDS_ITSELF = 'KillMode=process';

/**
 * systemd runs this shell whenever the service has ended. After a normal end nothing is left in the service, and it ends as
 * well. After a crash, GoodVibes itself ends what the service had started. But the file may be of an older version, put back
 * by hand, that doesn't know the variable and would start as a service here. That one leaves its programs to systemd, so
 * they are ended here as systemd would do it: told, and after 90 seconds killed. When the user has set a time for the end
 * themselves, systemd tells the shell that it is over.
 *
 * Whom to tell is read by `cat`: `read` in bash starts again after each line, and then skips as many as have just ended.
 */
const SCRIPT_AFTER_THE_END = `
  while IFS=: read -r _ tree group; do
    case "$tree" in "") own=/sys/fs/cgroup$group;; name=systemd) own=/sys/fs/cgroup/systemd$group;; *) continue;; esac;
    [ -r "$own/cgroup.procs" ] && break;
  done < /proc/self/cgroup;
  case "$own" in */${SYSTEMD_UNIT}) ;; *) exit;; esac;
  lists=$own/cgroup.procs;
  for below in "$own"/*/; do [ -d "$below" ] && lists=$(find "$own" -name cgroup.procs) && break; done;
  alone() {
    for list in $lists; do while read -r one; do [ "$one" = $$ ] || return 1; done < "$list"; done;
    return 0;
  };
  tell() {
    for one in $(cat $lists); do case $one in 0|$$) ;; *) kill -s "$1" "$one" 2> /dev/null;; esac; done;
  };
  alone && exit;
  grep -qsF -e ${AFTER_A_CRASH} -- "$@" && exec env ${AFTER_A_CRASH}=1 "$@";
  [ "$(systemctl --user cat ${SYSTEMD_UNIT} | grep -c "^[[:space:]]*KillMode[[:space:]]*=")" -gt 1 ] && exit;
  tenths=900;
  trap "tenths=0" TERM;
  tell TERM;
  tell CONT;
  until alone || [ "$tenths" -le 0 ]; do sleep 0.1; tenths=$((tenths - 1)); done;
  tell KILL;
  until alone || [ "$tenths" -le -20 ]; do sleep 0.1; tenths=$((tenths - 1)); done`;

/** In an entry, `$` stands for a variable and `%` for something of the service. */
const AFTER_THE_END = `ExecStopPost=-/bin/sh -c '${SCRIPT_AFTER_THE_END.trim().replace(/[$%]/g, '$&$&').replace(/\n\s*/g, ' ')}' goodvibes `;

/** The program that runs now is a file of its own, or part of a checkout. */
function lineAfterTheEnd(): string {
  const isRelease = import.meta.dir.startsWith('/$bunfs/');
  // `checkout-integrity.ts` says what the arguments are for. It is not loaded here, since it would finish an update first.
  const words = isRelease
    ? [process.execPath]
    : [process.execPath, '--config=/dev/null', '--no-env-file', '--tsconfig-override=/dev', join(import.meta.dir, 'crash-restart-entry.ts')];
  return AFTER_THE_END + systemdCommand(words);
}

interface LifeLine {
  /** In an entry where something about it is said already, that stays as it is. */
  readonly isSet: RegExp;
  readonly lines: readonly string[];
  /** Not for 4.4.0 and earlier, which leave it to systemd to end their programs. */
  readonly endsItsPrograms?: true;
}

interface Life {
  /** The line that says when the service is started again. */
  readonly restart: string;
  readonly rest: readonly LifeLine[];
}

const LIFE: Readonly<Record<ServiceManager, () => Life>> = {
  systemd: () => ({
    restart: 'RestartSec=3',
    rest: [
      // A service that still stores what it has is not ended by force.
      { isSet: /^\s*Timeout(?:Stop)?Sec\s*=/m, lines: ['TimeoutStopSec=infinity'] },
      // Otherwise systemd ends the whole service when the system kills one command of it because the memory has run out.
      { isSet: /^\s*OOMPolicy\s*=/m, lines: ['OOMPolicy=continue'] },
      // It ends what it has started itself. systemd would kill all of that at once when the service has crashed, and not
      // start it again before all has gone, which never happens to a program that hangs in the system.
      { isSet: /^\s*KillMode\s*=/m, lines: [ENDS_ITSELF, lineAfterTheEnd()], endsItsPrograms: true },
    ],
  }),
  launchd: () => ({
    restart: '  <key>KeepAlive</key><true/>',
    rest: [
      // The same as `TimeoutStopSec`. The manual of `launchd.plist` warns of waiting without an end, which can keep a Mac from shutting down for good.
      { isSet: /ExitTimeOut/, lines: ['  <key>ExitTimeOut</key><integer>600</integer>'] },
      // Otherwise macOS slows down the service, and with it everything the agent runs.
      { isSet: /ProcessType/, lines: ['  <key>ProcessType</key><string>Interactive</string>'] },
    ],
  }),
};

/** The part of an entry that says how the service is kept running, and how it ends. */
export function lifeOfService(kind: ServiceManager): readonly string[] {
  const { restart, rest } = LIFE[kind]();
  return [restart, ...rest.flatMap(({ lines }) => lines)];
}

const ownEnv = (): Record<string, string> => (
  Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))
);

const isSameFile = (one: string, other: string): boolean => {
  try {
    return realpathSync(one) === realpathSync(other);
  } catch {
    return false;
  }
};

const isPlainFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** What the user's systemd says of itself, or of the unit named last. Throws with its words when it doesn't answer. */
async function askSystemd(...args: readonly string[]): Promise<(property: string) => string> {
  if (Bun.which('systemctl') === null) throw new Error('this computer has no systemd');
  const { exitCode, stdout, stderr } = await runCommand(['systemctl', '--user', 'show', ...args], { env: ownEnv() });
  if (exitCode !== 0) throw new Error(stderr.trim() || `systemctl ended with ${exitCode}`);
  const lines = stdout.split('\n');
  return (property) => lines.find((line) => line.startsWith(`${property}=`))?.slice(property.length + 1) ?? '';
}

/** One with a space in it stands in quotes. */
const wordsOf = (line: string): string[] => (
  [...line.matchAll(/"((?:[^"\\]|\\.)*)"|\S+/g)].map(([word, quoted]) => quoted?.replace(/\\(.)/g, '$1') ?? word)
);

const valueOf = (variables: readonly string[], name: string): string | undefined => (
  variables.findLast((one) => one.startsWith(`${name}=`))?.slice(name.length + 1)
);

/**
 * The folder of the user's own entries, among those that systemd reads: its `XDG_CONFIG_HOME` may be another one than that
 * of this program. Throws for the systemd of a session with another home folder, too: that one is not ours.
 */
async function ownSystemd(): Promise<{ readonly folder: string | undefined; readonly variables: readonly string[] }> {
  const say = await askSystemd('--property=UnitPath', '--property=Environment');
  const variables = wordsOf(say('Environment'));
  const home = valueOf(variables, 'HOME');
  if (home === undefined || !isSameFile(home, homedir())) {
    throw new Error(`the systemd that answers here is for another home folder${home === undefined ? '' : ` (${home})`}`);
  }
  return { folder: wordsOf(say('UnitPath')).find((folder) => folder.endsWith('/systemd/user')), variables };
}

/** What systemd or launchd knows of the background service. */
export interface KeptService {
  readonly isInstalled: boolean;
  /** The process it runs now. That one may be waiting until another GoodVibes has ended. */
  readonly pid?: number;
  /** The folder it keeps its data in. */
  readonly dataDir: string;
}

export const usualDataDir = (): string => join(homedir(), '.goodvibes', 'v4');

/** Throws when systemd can't be asked. */
export async function serviceOfSystemd(): Promise<KeptService> {
  const [{ variables }, say] = await Promise.all([
    ownSystemd(),
    askSystemd('--property=LoadState', '--property=MainPID', '--property=Environment', SYSTEMD_UNIT),
  ]);
  const pid = Number(say('MainPID'));
  return {
    isInstalled: say('LoadState') === 'loaded',
    ...(pid > 0 ? { pid } : {}),
    dataDir: valueOf([...variables, ...wordsOf(say('Environment'))], 'GOODVIBES_HOME') ?? usualDataDir(),
  };
}

export interface ServiceFile {
  readonly path: string;
  /** An entry that GoodVibes 4.4.0 and earlier wrote to `~/.config`, although systemd reads another folder. */
  readonly unread?: string;
}

export async function findServiceFile(kind: ServiceManager): Promise<ServiceFile> {
  if (kind === 'launchd') return { path: join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`) };
  const usual = join(homedir(), '.config', 'systemd', 'user', SYSTEMD_UNIT);
  const stated = process.env['XDG_CONFIG_HOME']?.trim();
  const folder = await ownSystemd().then((systemd) => systemd.folder, () => undefined)
    ?? (stated && isAbsolute(stated) ? join(stated, 'systemd', 'user') : dirname(usual));
  const path = join(folder, SYSTEMD_UNIT);
  // Somebody may have linked the one to the other, so that systemd finds it.
  if (isSameFile(path, usual)) return { path: isPlainFile(path) ? path : usual };
  return { path, ...(isPlainFile(usual) ? { unread: usual } : {}) };
}

/** The data folder that an entry of systemd names, when systemd itself can't be asked. */
export function dataDirIn(unit: string): string {
  const variables = readFileSync(unit, 'utf8').split('\n')
    .flatMap((line) => wordsOf(/^\s*Environment=(.*)$/.exec(line)?.[1]?.replaceAll('%%', '%') ?? ''));
  return valueOf(variables, 'GOODVIBES_HOME') ?? usualDataDir();
}

/** Deletes an entry, with the link that says when systemd starts it. */
export function dropEntry(path: string): void {
  rmSync(join(dirname(path), 'default.target.wants', SYSTEMD_UNIT), { force: true });
  rmSync(path, { force: true });
}

/** Deletes an entry that systemd doesn't read. */
export function dropUnreadEntry({ unread }: ServiceFile): void {
  if (unread !== undefined) dropEntry(unread);
}

/** Brings an entry that systemd doesn't read to where it does. Says whether there was something to do. */
export function moveUnreadEntry(file: ServiceFile): boolean {
  const { path, unread } = file;
  if (unread === undefined || lstatSync(path, { throwIfNoEntry: false })) return false;
  const text = readFileSync(unread, 'utf8');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, text, { mode: 0o600, ensurePrivateParent: false });
  dropUnreadEntry(file);
  return true;
}

async function changeServiceEntry(change: (text: string, kind: ServiceManager) => string): Promise<void> {
  const kind = process.platform === 'darwin' ? 'launchd' : 'systemd';
  const { path } = await findServiceFile(kind);
  let text: string;
  try {
    // A link belongs to somebody who keeps the file elsewhere.
    if (!lstatSync(path).isFile()) return;
    text = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  const changed = change(text, kind);
  if (changed === text) return;
  writeFileAtomic(path, changed, { mode: 0o600, ensurePrivateParent: false });
  // launchd reads it at the next login.
  if (kind === 'launchd') return;
  await runCommand(['systemctl', '--user', 'daemon-reload'], { env: ownEnv() });
}

/** Also when another version wrote it, with another script. */
const isLineAfterTheEnd = (line: string): boolean => line.startsWith('ExecStopPost=') && line.includes(AFTER_A_CRASH);

/**
 * Entries that GoodVibes 4.4.0 and earlier wrote, and those written by hand, lack some of it. While the version before
 * still runs, only what is right for its end, too, is added.
 */
export function completedEntry(text: string, kind: ServiceManager, running: 'this version' | 'version before'): string {
  const { restart, rest } = LIFE[kind]();
  // The program may be another file than when the line was written.
  const lines = text.split('\n').map((line) => (isLineAfterTheEnd(line) ? lineAfterTheEnd() : line));
  const missing = rest
    .filter(({ isSet, endsItsPrograms }) => !isSet.test(text) && (running === 'this version' || !endsItsPrograms))
    .flatMap((one) => one.lines);
  // Written by hand, an entry of systemd may lack that line, but not the heading of this part.
  const at = lines.includes(restart) ? lines.indexOf(restart) : lines.findIndex((line) => line.trim() === '[Service]');
  if (at !== -1) lines.splice(at + 1, 0, ...missing);
  return lines.join('\n');
}

export const completeServiceEntry = (running: 'this version' | 'version before'): Promise<void> => (
  changeServiceEntry((text, kind) => completedEntry(text, kind, running))
);

/** For when the version before comes back: only systemd ends the programs of 4.4.0 and earlier. A later one adds the lines again. */
export const leaveServiceEntryToVersionBefore = (): Promise<void> => changeServiceEntry((text) => {
  const lines = text.split('\n');
  return lines.some(isLineAfterTheEnd) ? lines.filter((line) => line !== ENDS_ITSELF && !isLineAfterTheEnd(line)).join('\n') : text;
});

type Say = (line: string) => void;

const hangs = (program: string): string => (
  `${program} hangs in the system, as with a network folder that does not answer, and can't be ended before that goes on. GoodVibes does not wait for it any longer.`
);

/** Says of each program only once that it is waited for, and any other line once. */
export function onceEach(say: Say): (line: string, program?: number) => void {
  const said = new Set<number | string>();
  return (line, program) => {
    if (!said.has(line) && !(program !== undefined && said.has(program))) say(line);
    said.add(line);
    // What waits for a command and what waits for the rest of the service may have different numbers for one program.
    if (program !== undefined) said.add(program);
  };
}

/**
 * Ends what the service had started and has not ended itself. For the service, as the last it does, and for after a crash.
 * Once `timeIsUp` is aborted, what still works then is ended as well.
 */
export async function endRestOfService(say: Say, timeIsUp?: AbortSignal): Promise<void> {
  for (const program of await endRestOfUnit(SYSTEMD_UNIT, say, timeIsUp)) say(hangs(program));
}

/**
 * For whoever waits until systemd has ended the service, and maybe started it again. Each time the function it returns is
 * called, it says what else the service waits for. When the service has ended by a crash, or is a version that doesn't end
 * its programs itself, one of them would hold that up for as long as it wants, so that one is ended.
 */
export function watchEndOfService(say: Say): () => Promise<void> {
  const sayOnce = onceEach(say);
  let before: ReadonlyMap<number, string> = new Map();
  return async () => {
    for (const program of await freeEndedUnit(SYSTEMD_UNIT, sayOnce).catch(() => [])) sayOnce(hangs(program));
    const programs = await programsInEndingUnit(SYSTEMD_UNIT).catch(() => new Map<number, string>());
    // Most end within a moment, and nobody has to know about those.
    for (const [program, name] of programs) if (before.has(program)) sayOnce(waitingFor(name), program);
    before = programs;
  };
}
