import { readFile, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { runCommand } from '@goodvibes/driver-core';

const POSIX = ['/etc/profile', '/etc/bashrc', '/etc/bash.bashrc', '~/.profile'];
const BASH = [...POSIX, '~/.bash_profile', '~/.bash_login', '~/.bashrc'];

/** What each shell reads when it starts. What these name goes along. */
const READ_AT_START: Readonly<Record<string, readonly string[]>> = {
  bash: BASH,
  sh: POSIX,
  dash: POSIX,
  ksh: [...POSIX, '/etc/ksh.kshrc', '~/.kshrc'],
  mksh: [...POSIX, '/etc/mkshrc', '~/.mkshrc'],
  zsh: ['/etc', '/etc/zsh', '$ZDOTDIR'].flatMap((folder) => (
    ['zshenv', 'zprofile', 'zshrc', 'zlogin'].map((name) => `${folder}/${folder.startsWith('/') ? '' : '.'}${name}`)
  )),
  fish: ['/etc/fish/config.fish', '/etc/fish/conf.d/*.fish', '$XDG_CONFIG_HOME/fish/config.fish', '$XDG_CONFIG_HOME/fish/conf.d/*.fish'],
};

/** No file that somebody writes for a shell is larger. */
const MOST_BYTES = 1024 * 1024;
/** A shell that neither works nor waits for the disk for so long waits for something that nobody will give it. */
const STUCK_AFTER_MS = 10_000;

/** The files that a word in such a file stands for. */
async function filesOf(word: string, home: string): Promise<readonly string[]> {
  const variables: Readonly<Record<string, string>> = {
    HOME: home,
    ZDOTDIR: process.env['ZDOTDIR'] ?? home,
    XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'] ?? join(home, '.config'),
  };
  const path = word.replace(/^~(?=\/)/, home).replace(/^\$\{?(\w+)\}?/, (whole, name: string) => variables[name] ?? whole);
  // What completes the words that somebody types comes for hundreds of programs, and sets nothing.
  if (!isAbsolute(path) || path.includes('$') || path.includes('**') || /completions?\b/.test(path)) return [];
  if (!/[*?]/.test(path)) return [resolve(path)];
  return Array.fromAsync(new Bun.Glob(path.slice(1)).scan({ cwd: '/', absolute: true, dot: true })).catch(() => []);
}

/** Whether the shell sets the umask somewhere. Otherwise it is the one that everything in the person's session has. */
async function setsUmask(shell: string, home: string): Promise<boolean> {
  const seen = new Set<string>();
  const words = [...READ_AT_START[shell] ?? []];
  for (const word of words) {
    for (const file of await filesOf(word, home)) {
      if (seen.has(file)) continue;
      seen.add(file);
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile() || info.size > MOST_BYTES) continue;
      const text = (await readFile(file, 'utf8').catch(() => '')).replace(/(^|\s)#.*/gm, '$1');
      if (text.includes('\0')) continue; // A program
      if (/\bumask\b/.test(text)) return true;
      words.push(...text.replaceAll('"', '').match(/(?:(?<![\w.~$}/-])|~|\$\{?\w+\}?)\/[\w.*?/-]+/g) ?? []);
    }
  }
  return false;
}

/**
 * What the person's shell leaves out of the rights of new files, when it says so itself. A service of systemd or launchd and
 * the desktop app are not started by that shell. Undefined if there is nothing to know.
 */
export async function umaskOfShell(): Promise<number | undefined> {
  const path = process.env['SHELL'] || userInfo().shell;
  if (!path || !isAbsolute(path)) return undefined;
  const [shell, home] = [basename(path), homedir()];
  if (!(await setsUmask(shell, home))) return undefined;
  // In a terminal on Linux, Bash is started by the session, which has read the one file, and reads the other one itself.
  const argv = shell === 'bash' && process.platform !== 'darwin'
    ? [path, '-l', '-c', 'exec "$0" -i -c umask', path]
    : [path, '-l', '-i', '-c', 'umask'];
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => (
    entry[1] !== undefined && !entry[0].startsWith('GOODVIBES_')
  )));
  const { exitCode, stdout } = await runCommand(argv, { env, stuckAfterMs: STUCK_AFTER_MS });
  // Such a file may write something of its own first.
  const said = stdout.trimEnd().split('\n').at(-1)?.trim() ?? '';
  return exitCode === 0 && /^[0-7]{1,4}$/.test(said) ? Number.parseInt(said, 8) : undefined;
}

/** New files get the rights that they would have if the person made them in a terminal. */
export async function adoptUmaskOfShell(): Promise<void> {
  // Then that shell has started it.
  if (process.stdin.isTTY) return;
  try {
    const umask = await umaskOfShell();
    if (umask !== undefined) process.umask(umask & 0o077);
  } catch {
    // It stays the one that the service was started with.
  }
}
