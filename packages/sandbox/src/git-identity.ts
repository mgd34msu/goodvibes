import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { openInPlace } from './held-folder.ts';
import { isPathAtOrInside, listStandInRoots, resolveRealOrParent } from './paths.ts';
import { placesClosedToCommands } from './project-places.ts';

/** One line of a settings file that matters here: a name or email, a hook, a list of ignored files, or another file with its condition. */
type Setting =
  | { readonly key: string; readonly value: string }
  | { readonly hook: string }
  | { readonly ignored: string }
  | { readonly file: string; readonly condition: string | null };

/** Git's own parser reads the files. It gets no environment that could lead it elsewhere. */
const askGit = (args: readonly string[], cwd = '/', env: readonly string[] = ['HOME=/']): string | null => {
  try {
    const res = runBackendSyncProbe(
      ['env', '-i', `PATH=${process.env['PATH'] ?? '/usr/bin:/bin'}`, ...env, 'git', '-C', cwd, 'config', ...args],
      { stdout: 'pipe', stderr: 'ignore' },
    );
    return res.exitCode === 0 ? new TextDecoder().decode(res.stdout) : null;
  } catch {
    return null;
  }
};

/** Another one once the file has changed. */
const stampOf = ({ dev, ino, size, mtimeMs, ctimeMs }: Stats): string => `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;

const filesRead = new Map<string, { readonly stamp: string; readonly settings: readonly Setting[] }>();

function readSettings(file: string, home: string): readonly Setting[] {
  let stamp: string;
  try {
    const st = statSync(file);
    if (!st.isFile()) return [];
    stamp = stampOf(st);
  } catch {
    return [];
  }
  const before = filesRead.get(file);
  if (before?.stamp === stamp) return before.settings;
  const settings: Setting[] = [];
  for (const entry of (askGit(['--file', file, '--no-includes', '-z', '--list']) ?? '').split('\0')) {
    const cut = entry.indexOf('\n');
    if (cut < 0) continue;
    const key = entry.slice(0, cut);
    const value = entry.slice(cut + 1);
    if (/^(?:user|author|committer)\.(?:name|email)$/.test(key)) {
      settings.push({ key, value });
      continue;
    }
    const hook = /^hook\.([^]+)\.event$/.exec(key)?.[1];
    if (hook !== undefined) {
      settings.push({ hook });
      continue;
    }
    const condition = key === 'include.path' ? null : /^includeif\.([^]*)\.path$/.exec(key)?.[1];
    if ((condition === undefined && key !== 'core.excludesfile') || /^~[^/]|^%\(/.test(value)) continue;
    const path = value.startsWith('~/') ? join(home, value.slice(2)) : resolve(dirname(file), value);
    settings.push(condition === undefined ? { ignored: path } : { file: path, condition: condition === null ? null : inOneSpelling(condition, file, home) });
  }
  filesRead.set(file, { stamp, settings });
  return settings;
}

/** A folder condition by the real path of its folder: in the sandbox, that is the only one there is. */
function inOneSpelling(condition: string, file: string, home: string): string {
  const [, kind, pattern] = /^(gitdir(?:\/i)?:)([^]*)$/.exec(condition) ?? [];
  if (!kind || !pattern) return condition;
  try {
    let path = pattern;
    if (pattern.startsWith('~/')) path = `${home}/${pattern.slice(2)}`;
    else if (pattern.startsWith('./')) path = `${dirname(resolveRealOrParent(file))}/${pattern.slice(2)}`;
    const folder = folderOf(path);
    if (!isAbsolute(folder)) return condition;
    const real = resolveRealOrParent(folder);
    return `${kind}${real === folder ? folder : real.replace(/[\\*?[]/g, '\\$&')}${path.slice(folder.length)}`;
  } catch {
    // A link that leads to itself.
    return condition;
  }
}

/** The folder a pattern begins with, up to where it leaves something open. */
const folderOf = (pattern: string): string => {
  const literal = pattern.split(/[\\*?[]/, 1)[0]!;
  return literal.slice(0, literal.lastIndexOf('/'));
};

/** Whether the condition can be true for a project that a command sees: the others are nobody's business there. */
function canApply(condition: string, shown: readonly string[]): boolean {
  const [, ignoreCase, pattern] = /^gitdir(\/i)?:([^]*)$/.exec(condition) ?? [];
  if (!pattern || !isAbsolute(pattern)) return true;
  const folder = folderOf(pattern) || '/';
  const same = ignoreCase ? true : undefined;
  return shown.some((root) => isPathAtOrInside(root, folder, same) || isPathAtOrInside(folder, root, same));
}

const quoted = (value: string): string =>
  `"${value.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;

let systemFile: string | undefined;
/** The settings of the computer, which every command can read. */
const findSystemFile = (): string => {
  systemFile ??= /^file:([^\0]+)\0/.exec(askGit(['--system', '--show-origin', '-z', '--name-only', '--list']) ?? '')?.[1] ?? '/etc/gitconfig';
  return systemFile;
};

/** Whether Git leaves out the settings of the computer in this environment, and whatever stands in their place. */
export const isWithoutSystemGitSettings = (env: Readonly<Record<string, string | undefined>>): boolean =>
  !/^(?:|0+|false|no|off)$/i.test(env['GIT_CONFIG_NOSYSTEM'] ?? '');

/** Where a person's own settings are, in the order Git reads them. */
export function gitSettingsFiles(home: string): readonly string[] {
  return [join(process.env['XDG_CONFIG_HOME']?.trim() || join(home, '.config'), 'git', 'config'), join(home, '.gitconfig')];
}

/**
 * Flags that keep Git from running the hooks in the person's own settings (`hook.<name>.command`): `core.hooksPath` is
 * only about hooks in files. They are for Git runs in the environment of `buildHardenedGitEnv`.
 */
export function withoutPersonalHooks(home = process.env['HOME']?.trim() || homedir()): readonly string[] {
  const names = new Set<string>();
  const seen = new Set<string>();
  const look = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const setting of readSettings(file, home)) {
      if ('hook' in setting) names.add(setting.hook);
      else if ('file' in setting) look(setting.file);
    }
  };
  gitSettingsFiles(home).forEach(look);
  return [...names].flatMap(withoutHook);
}

/** Flags that keep Git from running one hook from its settings, in the same environment. */
export const withoutHook = (name: string): readonly string[] => name.includes('=')
  // With -c, the name would end at the first "=". That variable is always there, as 0.
  ? [`--config-env=hook.${name}.enabled=GIT_TERMINAL_PROMPT`]
  : ['-c', `hook.${name}.event=`, '-c', `hook.${name}.enabled=false`];

/**
 * Git ends at a hook in its settings that is named like one of its events, whatever it is asked to do that could start a
 * hook, and no flag takes such a setting back. It says only the name. This says where to change it. `folder` is the top
 * folder of the worktree.
 */
export function explainHookName(stderr: string, folder: string): string {
  const name = /hook friendly-name '([\w-]+)' collides with a known event name/.exec(stderr)?.[1];
  if (!name) return stderr;
  const home = process.env['HOME']?.trim() || homedir();
  const more = process.env['XDG_CONFIG_HOME']?.trim();
  const found = askGit(
    ['--null', '--show-origin', '--get-all', `hook.${name}.event`], folder, [`HOME=${home}`, ...(more ? [`XDG_CONFIG_HOME=${more}`] : [])],
  )?.split('\0') ?? [];
  const files = new Set(found.flatMap((origin, i) => (i % 2 === 0 && origin.startsWith('file:') && found[i + 1] ? [resolve(folder, origin.slice(5))] : [])));
  const where = files.size > 0 ? ` in ${[...files].join(' and ')}` : '';
  return `Git stops at the setting hook.${name}.event${where}, because a hook can't be named like a Git event. `
    + `Give it another name there, for example hook.my-${name}.`;
}

/**
 * A folder with a Git settings file named `0` that holds only the name and email of the person: the ones Git uses in
 * the folders shown to a command, with the conditions under which it uses them. Null if there are none.
 * `asSystemFile` is for the place of the computer's settings file, which it then includes.
 */
export function gitIdentityFolder(home: string, shown: readonly string[], asSystemFile: boolean): string | null {
  if (!home) return null;
  const texts: string[] = [''];
  const render = (file: string, above: readonly string[]): string => {
    if (above.includes(file) || above.length >= 10) return '';
    let text = '';
    for (const setting of readSettings(file, home)) {
      if ('hook' in setting || 'ignored' in setting) continue;
      if ('key' in setting) {
        const [section, name] = setting.key.split('.');
        text += `[${section}]\n\t${name} = ${quoted(setting.value)}\n`;
        continue;
      }
      if (setting.condition !== null && !canApply(setting.condition, shown)) continue;
      const included = render(setting.file, [...above, file]);
      if (setting.condition === null || included === '') text += included;
      else text += `[includeIf ${quoted(setting.condition)}]\n\tpath = "${texts.push(included) - 1}"\n`;
    }
    return text;
  };
  const own = usedSettingsFiles(home).map((file) => render(file, [])).join('');
  if (own === '') return null;
  texts[0] = asSystemFile ? `[include]\n\tpath = ${quoted(findSystemFile())}\n${own}` : own;
  return keptFolder(home, hashOf(texts.join('\0')), texts.map((text, i) => [String(i), text]));
}

const usedSettingsFiles = (home: string): readonly string[] => {
  const elsewhere = process.env['GIT_CONFIG_GLOBAL'];
  return elsewhere ? [elsewhere] : gitSettingsFiles(home);
};

const hashOf = (content: string | Uint8Array): string => createHash('sha256').update(content).digest('hex').slice(0, 32);

/** A folder with these files that stays for later. The name is another one for every other content. */
function keptFolder(home: string, name: string, files: ReadonlyArray<readonly [path: string, content: string | Uint8Array]>): string | null {
  const root = listStandInRoots(home)[0];
  if (!root) return null;
  const all = join(dirname(root), 'git-identity');
  const folder = join(all, name);
  const isThere = (): boolean => files.every(([path]) => existsSync(join(folder, path)));
  if (isThere()) return folder;
  let fresh = '';
  try {
    mkdirSync(all, { recursive: true, mode: 0o700 });
    fresh = mkdtempSync(join(all, 'new-'));
    for (const [path, content] of files) {
      mkdirSync(dirname(join(fresh, path)), { recursive: true, mode: 0o700 });
      writeFileSync(join(fresh, path), content, { mode: 0o600 });
    }
    renameSync(fresh, folder);
    return folder;
  } catch {
    if (fresh) rmSync(fresh, { recursive: true, force: true });
    return isThere() ? folder : null;
  }
}

/** Git takes no longer list either. */
const MOST_IGNORED_BYTES = 100 * 1024 * 1024;
let lastIgnored: { readonly stamp: string; readonly folder: string | null } | undefined;

/**
 * A folder for programs that leave out what Git ignores, to use as their home folder and as `XDG_CONFIG_HOME`: it holds
 * nothing but the person's own list of what Git ignores everywhere. Null if there is none. Commands may have changed where
 * that list is, so it is only taken from a place that they can read themselves.
 */
export function gitIgnoreFolder(home = process.env['HOME']?.trim() || homedir()): string | null {
  let named: string | undefined;
  const look = (file: string, above: readonly string[]): void => {
    if (above.includes(file) || above.length >= 10) return;
    for (const setting of readSettings(file, home)) {
      if ('ignored' in setting) named = setting.ignored;
      // Whether another condition is true depends on the repository.
      else if ('file' in setting && setting.condition === null) look(setting.file, [...above, file]);
    }
  };
  for (const file of usedSettingsFiles(home)) look(file, []);
  let fd: number | undefined;
  try {
    const path = resolveRealOrParent(named ?? join(process.env['XDG_CONFIG_HOME']?.trim() || join(home, '.config'), 'git', 'ignore'));
    if (placesClosedToCommands().some((place) => isPathAtOrInside(path, place))) return null;
    fd = openInPlace(path);
    const list = fstatSync(fd);
    if (!list.isFile() || list.size === 0 || list.size > MOST_IGNORED_BYTES) return null;
    const stamp = stampOf(list);
    if (lastIgnored?.stamp !== stamp || (lastIgnored.folder && !existsSync(lastIgnored.folder))) {
      const content = readFileSync(fd);
      lastIgnored = { stamp, folder: keptFolder(home, `ignored-${hashOf(content)}`, [['git/ignore', content]]) };
    }
    return lastIgnored.folder;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
