/**
 * A GoodVibes that is killed leaves its browser running, and that one keeps the profile with your sign-ins to itself.
 * The next GoodVibes ends it. A browser whose GoodVibes still runs stays, and so does every browser of your own.
 */
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateSafeTmpCwd, realPath, runContained, stopChildGracefully } from '@goodvibes/sandbox';
import { unrefTimer } from '@goodvibes/contracts';
import { CdpSessionClient } from './cdp-client.ts';
import { forgetPagesWithCard } from './session-files.ts';

/** Says in the command line of a browser which GoodVibes started it. Chromium takes no notice of it. */
const STARTER_FLAG = '--goodvibes-starter=';
/** Nobody types this one, so it tells a browser that 4.4.0 or an older version started from one of your own. */
const OLDER_ARGUMENT = ' --disable-features=ServiceWorkerBypassFetchHandler,BackgroundFetch ';
/** Time for the browser to write the sign-ins to the disk. */
const GRACE_MS = 3_000;
const LOOK_MS = 50;
/** All processes of a user with their arguments. */
const MAX_LISTING = 16 * 1024 * 1024;

interface SeenProcess {
  readonly parentPid: number;
  /** The program and its arguments, with a space around each. */
  readonly command: string;
}

export function starterArgument(): string {
  return `${STARTER_FLAG}${process.pid}`;
}

/** Ends what a killed GoodVibes left on any of its profiles. */
export async function endLeftBrowsers(profilesRoot: string): Promise<void> {
  let profiles: string[];
  try {
    const root = realPath(profilesRoot);
    profiles = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => join(root, name));
  } catch {
    // There has been no browser yet.
    return;
  }
  if (profiles.length === 0) return;
  const processes = await readProcesses();
  await Promise.all(profiles.map((profileDir) => endLeftBrowser(profileDir, processes)));
}

export async function endLeftBrowser(profileDir: string, seen?: ReadonlyMap<number, SeenProcess>): Promise<void> {
  const processes = seen ?? await readProcesses();
  const onProfile = [...processes].filter(([, { command }]) => (
    // Only the browser itself has no type, the processes below it do.
    command.includes(` --user-data-dir=${profileDir} `) && !command.includes(' --type=')
  ));
  const left = onProfile.filter(([, browser]) => isLeft(browser, processes));
  await Promise.all(left.map(([pid]) => endBrowser(
    { pid, exited: gone(pid), kill: (signal) => { process.kill(pid, signal); } },
    controlAddress(profileDir),
    GRACE_MS,
  )));
  if (processes.size === 0 || left.length !== onProfile.length) return;
  // Chromium does not start on a lock that was made under another name of this computer.
  rmSync(join(profileDir, 'SingletonLock'), { force: true });
  forgetPagesWithCard(profileDir);
}

/** Lets the browser close itself, which keeps what a page has set last, such as a sign-in. A signal doesn't. */
export async function endBrowser(browser: Parameters<typeof stopChildGracefully>[0], address: string | undefined, graceMs: number): Promise<void> {
  await stopChildGracefully(browser, {
    graceMs,
    ...(address ? { cancel: () => new CdpSessionClient(address).sendRoot('Browser.close').then(() => browser.exited).then(() => {}) } : {}),
  });
}

/** Where the browser on a profile takes commands: Chromium writes the port and the path into a file there. */
function controlAddress(profileDir: string): string | undefined {
  try {
    const [, port, path] = /^(\d+)\n(\/devtools\/browser\/[\w-]+)/.exec(readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8')) ?? [];
    return port && path ? `ws://127.0.0.1:${port}${path}` : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a GoodVibes started this browser and has ended since. While it runs, the browser stands below it. */
function isLeft({ parentPid, command }: SeenProcess, processes: ReadonlyMap<number, SeenProcess>): boolean {
  const starter = command.split(` ${STARTER_FLAG}`)[1];
  if (starter === undefined) {
    // 4.4.0 and older did not say who started it. What loses its parent goes to the first process or to systemd.
    return command.includes(OLDER_ARGUMENT)
      && (parentPid <= 1 || /^ (?:\S*\/)?systemd /.test(processes.get(parentPid)?.command ?? ''));
  }
  for (let above = parentPid; above > 1; above = processes.get(above)?.parentPid ?? 0) {
    if (above === Number.parseInt(starter, 10)) return false;
  }
  return true;
}

async function readProcesses(): Promise<ReadonlyMap<number, SeenProcess>> {
  const seen = new Map<number, SeenProcess>();
  if (process.platform === 'linux') {
    for (const pid of readdirSync('/proc').map(Number).filter(Number.isInteger)) {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
        // The name comes second, in parentheses, and may hold spaces and parentheses itself.
        const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ');
        if (state !== 'Z') seen.set(pid, { parentPid: Number(parent), command: ` ${command} ` });
      } catch { /* It has ended meanwhile. */ }
    }
    return seen;
  }
  const { stdout } = await runContained(
    ['/bin/ps', '-ww', '-x', '-o', 'pid=,ppid=,command='],
    {
      cwd: ensurePrivateSafeTmpCwd('goodvibes-browser'),
      // Without this `ps` writes the letters of other languages in a path as `M-C`. launchd gives no language.
      env: { LC_CTYPE: 'UTF-8' },
      exactEnv: true,
      maxOutputBytes: MAX_LISTING,
    },
  );
  for (const [, pid, parent, command] of stdout.matchAll(/^\s*(\d+)\s+(\d+)\s+(.*)$/gm)) {
    seen.set(Number(pid), { parentPid: Number(parent), command: ` ${command} ` });
  }
  return seen;
}

async function gone(pid: number): Promise<void> {
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, LOOK_MS)); });
  }
}
