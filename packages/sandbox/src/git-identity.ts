import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, readFileSync, statSync, type Stats } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { runBackendSyncProbe } from './backends.ts';
import { changesLfs, insteadOfFilter, isLfsFilter } from './command-filters.ts';
import { relayed, relayedMerge, relayProgram } from './git-relay.ts';
import { openInPlace } from './folder-handle.ts';
import { folderWith, keepFolders, noteNeeded, ownPlace } from './sandbox-support-folders.ts';
import { isPathAtOrInside, listStandInRoots, resolveRealOrParent } from './paths.ts';
import { placesClosedToCommands } from './project-path-guard.ts';

/** The lists that Git finds by a setting: of files that it ignores, and of attributes. */
type ListKind = 'ignore' | 'attributes';

/**
 * One line of a settings file: a hook, where such a list is, another file with its condition, or any other setting that Git
 * needs in a repository. Keys and values are given byte for byte, each byte as one character. The value is null where only the
 * name of the setting stands there. `fault`: what Git says when it can't read the file.
 */
type Setting =
  | { readonly key: string; readonly value: string | null }
  | { readonly hook: string }
  | { readonly list: ListKind; readonly path: string }
  | { readonly file: string; readonly condition: string | null }
  | { readonly fault: string };

/** What Git exits with when it doesn't know a command or an option. */
export const UNKNOWN_TO_GIT = 129;

const WITHOUT_SYSTEM = 'GIT_CONFIG_NOSYSTEM=1';

/**
 * Git's own parser reads the files. It gets no environment that could lead it elsewhere. It looks into the settings of the computer
 * even when it is only asked about one file, and tells nothing when they are broken.
 */
const runConfig = (args: readonly string[], cwd: string, env: readonly string[]): { readonly bytes?: Buffer; readonly fault?: string; readonly isUnknown?: boolean } => {
  try {
    const own = args[0] === '--file' ? [...env, WITHOUT_SYSTEM] : env;
    const res = runBackendSyncProbe(
      ['env', '-i', `PATH=${process.env['PATH'] ?? '/usr/bin:/bin'}`, ...own, 'git', '-C', cwd, 'config', ...args],
      { stdout: 'pipe', stderr: 'pipe' },
    );
    return res.exitCode === 0 ? { bytes: Buffer.from(res.stdout) } : { fault: Buffer.from(res.stderr ?? []).toString().trim(), isUnknown: res.exitCode === UNKNOWN_TO_GIT };
  } catch (err) {
    return { fault: err instanceof Error ? err.message : String(err) };
  }
};
const askGit = (args: readonly string[], cwd = '/', env: readonly string[] = ['HOME=/']): string | null => runConfig(args, cwd, env).bytes?.toString() ?? null;

/** Another one once the file has changed. */
const stampOf = ({ dev, ino, size, mtimeMs, ctimeMs }: Stats): string => `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;

/** Empty when there is no such file. */
function stampAt(file: string): string {
  try {
    const st = statSync(file);
    return st.isFile() ? stampOf(st) : '';
  } catch {
    return '';
  }
}

/** The settings that say how Git works in a repository. The others lead to other computers or start programs, and can hold passwords. */
const FOR_REPOSITORIES = new Set([
  'add', 'advice', 'apply', 'author', 'blame', 'branch', 'checkout', 'clean', 'color', 'column', 'commit', 'committer', 'core', 'diff', 'feature', 'fetch',
  'filter', 'format', 'fsck', 'gc', 'grep', 'help', 'i18n', 'index', 'init', 'log', 'merge', 'notes', 'pack', 'pull', 'push', 'rebase', 'rerere', 'revert',
  'safe', 'showbranch', 'splitindex', 'stash', 'status', 'submodule', 'switch', 'tag', 'user', 'versionsort', 'worktree',
]);
const OF_PERSON = /^(?:user|author|committer)\./;
const NAME_OR_EMAIL = /^(?:user|author|committer)\.(?:name|email)$/;

/**
 * The settings by which Git does something else in a repository, or keeps something for longer. A command gets these from the
 * person, so that its Git does what theirs would. None of them starts a program, and those that only change what Git shows are
 * not among them.
 */
const FOR_COMMANDS = new Set([
  'add.ignoreerrors',
  'am.keepcr', 'am.messageid', 'am.threeway', 'mailinfo.scissors',
  'apply.ignorewhitespace', 'apply.whitespace',
  'branch.autosetupmerge', 'branch.autosetuprebase',
  'checkout.defaultremote', 'checkout.guess',
  'clone.defaultremotename', 'clone.filtersubmodules', 'clone.rejectshallow',
  'commit.cleanup',
  'core.autocrlf', 'core.checkroundtripencoding', 'core.checkstat', 'core.commentchar', 'core.commentstring', 'core.eol', 'core.filemode',
  'core.ignorecase', 'core.notesref', 'core.precomposeunicode', 'core.safecrlf', 'core.sharedrepository', 'core.symlinks', 'core.trustctime',
  'core.whitespace',
  'diff.algorithm', 'diff.renamelimit', 'diff.renames',
  'fetch.all', 'fetch.fsckobjects', 'fetch.prune', 'fetch.prunetags', 'fetch.recursesubmodules', 'transfer.fsckobjects',
  'gc.auto', 'gc.autopacklimit', 'gc.bigpackthreshold', 'gc.cruftpacks', 'gc.maxcruftsize', 'gc.pruneexpire', 'gc.reflogexpire',
  'gc.reflogexpireunreachable', 'gc.rerereresolved', 'gc.rerereunresolved', 'gc.worktreepruneexpire', 'maintenance.auto', 'maintenance.strategy',
  'i18n.commitencoding',
  'init.defaultbranch', 'init.defaultobjectformat', 'init.defaultrefformat',
  'merge.autostash', 'merge.branchdesc', 'merge.conflictstyle', 'merge.defaulttoupstream', 'merge.directoryrenames', 'merge.ff', 'merge.log',
  'merge.renamelimit', 'merge.renames', 'merge.renormalize', 'merge.suppressdest',
  'notes.mergestrategy', 'notes.rewritemode', 'notes.rewriteref',
  'pull.autostash', 'pull.ff', 'pull.rebase',
  'push.autosetupremote', 'push.default', 'push.followtags', 'push.recursesubmodules', 'push.useforceifincludes', 'remote.pushdefault',
  'rebase.autosquash', 'rebase.autostash', 'rebase.backend', 'rebase.forkpoint', 'rebase.maxlabellength', 'rebase.missingcommitscheck',
  'rebase.rebasemerges', 'rebase.reschedulefailedexec', 'rebase.updaterefs',
  'rerere.autoupdate', 'rerere.enabled', 'revert.reference',
  'safe.barerepository',
  'stash.index', 'submodule.propagatebranches', 'submodule.recurse',
  'user.useconfigonly',
  'worktree.guessremote', 'worktree.userelativepaths',
]);
/** The same for some branches, and for some commands. */
const FOR_COMMANDS_BY_NAME = /^(?:gc\.[^]+\.reflogexpire(?:unreachable)?|notes\.rewrite\.\w+)$/;
/** Where Git LFS keeps its files, and which it fetches and sends. */
const OF_LFS = /^lfs\.(?:storage|fetchinclude|fetchexclude|skipdownloaderrors|allowincompletepush|setlockablereadonly|lockignoredfiles)$/;

/** Where a path in the settings leads. Null for one in the home folder of somebody else. */
function pathIn(value: string, file: string, home: string): string | null {
  const text = Buffer.from(value, 'latin1').toString();
  const [, name, rest = ''] = /^~([^/]*)([^]*)$/.exec(text) ?? [];
  if (name === undefined) return resolve(dirname(file), text);
  if (name === '') return join(home, rest);
  const own = userInfo();
  return own.username === name ? join(own.homedir, rest) : null;
}

const filesRead = new Map<string, { readonly stamp: string; readonly settings: readonly Setting[]; readonly isPlain: boolean }>();

/** `isPlain`: there is such a file, and nothing else stands in it than names, emails and other files with settings. */
function readFile(file: string, home: string): { readonly settings: readonly Setting[]; readonly isPlain: boolean } {
  const stamp = stampAt(file);
  if (stamp === '') return { settings: [], isPlain: false };
  const before = filesRead.get(file);
  if (before?.stamp === stamp) return before;
  const { bytes, fault } = runConfig(['--file', file, '--no-includes', '-z', '--list'], '/', ['HOME=/']);
  const entries = (bytes?.toString('latin1') ?? '').split('\0').filter(Boolean);
  const settings = fault === undefined ? entries.flatMap((entry) => settingOf(entry, file, home)) : [{ fault }];
  const isPlain = settings.length === entries.length
    && settings.every((setting) => 'file' in setting || ('key' in setting && setting.value !== null && NAME_OR_EMAIL.test(setting.key)))
    && hasPlainText(file) && stampAt(file) === stamp;
  const read = { stamp, settings, isPlain };
  filesRead.set(file, read);
  return read;
}

const readSettings = (file: string, home: string): readonly Setting[] => readFile(file, home).settings;

/** Whether Git tells of all that stands in a settings file. It doesn't of a comment, or of a section with nothing in it. */
function hasPlainText(file: string): boolean {
  let text: string;
  try {
    text = readFileSync(file, 'latin1');
  } catch {
    return false;
  }
  /** Whether a condition stands there without a file yet. */
  let isWaiting = false;
  for (const line of text.split('\n').map((each) => each.trim()).filter(Boolean)) {
    const isSection = line.startsWith('[');
    if (isSection && isWaiting) return false;
    if (/^\[includeIf "[^"\\]*"\]$/i.test(line)) isWaiting = true;
    else if (/^path\s*=[^#;\\]*$/i.test(line)) isWaiting = false;
    else if (!/^(?:\[(?:user|author|committer|include)\]|(?:name|email)\s*=[^#;\\]*)$/i.test(line)) return false;
  }
  return !isWaiting;
}

function settingOf(entry: string, file: string, home: string): readonly Setting[] {
  const cut = entry.indexOf('\n');
  const key = cut < 0 ? entry : entry.slice(0, cut);
  const value = cut < 0 ? null : entry.slice(cut + 1);
  const hook = /^hook\.([^]+)\.event$/.exec(key)?.[1];
  if (hook !== undefined) return value === null ? [] : [{ hook: Buffer.from(hook, 'latin1').toString() }];
  const condition = key === 'include.path' ? null : /^includeif\.([^]*)\.path$/.exec(key)?.[1];
  const list = key === 'core.excludesfile' ? 'ignore' : key === 'core.attributesfile' ? 'attributes' : undefined;
  if (condition !== undefined || list !== undefined) {
    const path = value === null || value.startsWith('%(') ? null : value === '' && condition === undefined ? '' : pathIn(value, file, home);
    if (path === null) return [];
    if (condition === undefined) return list === undefined ? [] : [{ list, path }];
    return [{ file: path, condition: condition === null ? null : inOneSpelling(Buffer.from(condition, 'latin1').toString(), file, home) }];
  }
  if (!FOR_REPOSITORIES.has(key.split('.', 1)[0]!) && !FOR_COMMANDS.has(key) && !OF_LFS.test(key) && !changesLfs(key, value)) return [];
  // This can be an address, and those can hold passwords.
  if (key === 'remote.pushdefault' && value?.includes('://')) return [];
  // Now and then somebody writes a password down here.
  return OF_PERSON.test(key) && !NAME_OR_EMAIL.test(key) && !/^user\.(?:useconfigonly|signingkey)$/.test(key) ? [] : [{ key, value }];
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

/** For a settings file. */
export const quoted = (value: string): string =>
  `"${value.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;

let systemFile: string | undefined;
/** The settings of the computer, which every command can read. */
export const findSystemFile = (): string => {
  systemFile ??= /^file:([^\0]+)\0/.exec(askGit(['--system', '--show-origin', '-z', '--name-only', '--list']) ?? '')?.[1] ?? '/etc/gitconfig';
  return systemFile;
};

let hooksOfSystem: string | null | undefined;
/** Where the settings of the computer say that hooks are, or null. */
export const systemHooksPath = (): string | null => {
  if (hooksOfSystem === undefined) hooksOfSystem = askGit(['--system', '--get', 'core.hooksPath'])?.trimEnd() || null;
  return hooksOfSystem;
};

let hasLfsOnSystem: boolean | undefined;
/** Whether Git LFS is set up for all repositories, by the person or on the computer. */
export function hasLfsEverywhere(home = process.env['HOME']?.trim() || homedir()): boolean {
  let isFound = false;
  writeOut(usedSettingsFiles(home), home, (setting) => {
    if ('key' in setting && /^filter\.lfs\.(?:clean|process)$/.test(setting.key)) isFound = true;
    return 'file' in setting;
  });
  if (isFound) return true;
  hasLfsOnSystem ??= Boolean(askGit(['--system', '--get-regexp', '^filter\\.lfs\\.(clean|process)$']));
  return hasLfsOnSystem;
}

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

/** Whether a folder that the person trusts, whoever owns it, is one that a command sees. */
function isShownAsSafe(value: string | null, file: string, home: string, shown: readonly string[]): boolean {
  if (value === null || value.startsWith('%(')) return false;
  if (value === '' || value === '*' || value === '.') return true;
  const folder = pathIn(value.replace(/\/\*?$/, ''), file, home);
  return folder !== null && shown.some((root) => isPathAtOrInside(root, folder) || isPathAtOrInside(folder, root));
}

/**
 * A folder with a Git settings file named `0` that holds what a command may know of the person's settings: their name and
 * email, `FOR_COMMANDS`, and the lists of ignored files and attributes, which lie beside it. It has what Git uses in the folders
 * shown to a command, with the conditions under which it uses it. Null if there is nothing.
 * `at` is where the command sees this folder, if that is elsewhere. `asSystemFile` is for the place of the computer's settings
 * file, which it then includes.
 */
export function gitIdentityFolder(home: string, shown: readonly string[], { asSystemFile = false, at }: { readonly asSystemFile?: boolean; readonly at?: string } = {}): string | null {
  const all = home ? keptIn(home) : null;
  if (all === null) return null;
  const lists = new Map<string, () => Buffer>();
  const listIn = (folder: string, kind: ListKind, kept: string | null): string => {
    if (kept !== null) lists.set(basename(kept), () => readFileSync(join(kept, 'git', kind)));
    return lineFor(LIST_SETTINGS[kind], kept === null ? '' : inBytes(join(folder, basename(kept))));
  };
  const usual = LIST_KINDS.flatMap((kind) => {
    const kept = keptList(kind, usualList(kind, home), home);
    return kept === null ? [] : [[kind, kept] as const];
  });
  const isIncluded = (setting: Setting): boolean => 'file' in setting && (setting.condition === null || canApply(setting.condition, shown));
  let isLfsAsUsual = true;
  writeOut(usedSettingsFiles(home), home, (setting) => {
    if ('key' in setting && changesLfs(setting.key, setting.value)) isLfsAsUsual = false;
    return isIncluded(setting);
  });
  const textsFor = (folder: string): readonly string[] => {
    const [own = '', ...included] = writeOut(usedSettingsFiles(home), home, (setting, file) => {
      if ('list' in setting) return listIn(folder, setting.list, setting.path === '' ? null : keptList(setting.list, setting.path, home));
      if ('key' in setting) {
        const { key, value } = setting;
        if (NAME_OR_EMAIL.test(key) || FOR_COMMANDS.has(key) || FOR_COMMANDS_BY_NAME.test(key) || OF_LFS.test(key)
          || (key === 'safe.directory' && isShownAsSafe(value, file, home, shown))) return lineFor(key, value);
        if (isLfsAsUsual && key.startsWith('filter.lfs.')) return lineFor(key, value);
        const instead = insteadOfFilter(key);
        return instead === null ? '' : lineFor(key, instead);
      }
      return isIncluded(setting);
    });
    // Git finds the usual lists by itself, but it may not be able to read them there.
    const first = usual.map(([kind, kept]) => listIn(folder, kind, kept)).join('');
    if (own === '' && first === '') return [];
    return [`${asSystemFile ? `[include]\n\tpath = ${quoted(inBytes(findSystemFile()))}\n` : ''}${first}${own}`, ...included];
  };
  const before = textsFor(at ?? '');
  if (before.length === 0) return null;
  const name = hashOf([at ?? '', ...before].join('\0'));
  const texts = at !== undefined || lists.size === 0 ? before : textsFor(join(all, name));
  return keptFolder(home, name, [...texts.map((text, i) => [String(i), Buffer.from(text, 'latin1')] as const), ...lists]);
}

/**
 * A file for the place of the person's own settings, which are closed to commands. A Git that is started without the variables
 * of the command, as pre-commit and tox do it, opens those, and ends when it can't. So it finds the same there as every other
 * Git: `settings` is that file as the command sees it, or null if there is nothing to find. Null if it can't be written.
 */
export function gitSettingsCover(home: string, settings: string | null, all = keptIn(home)): string | null {
  const text = settings === null ? '' : `[include]\n\tpath = ${quoted(inBytes(settings))}\n`;
  const folder = all && folderWith(all, `cover-${hashOf(text)}`, [['config', Buffer.from(text, 'latin1')]]);
  return folder && join(folder, 'config');
}

/** And where a Git looks for them that is started without `XDG_CONFIG_HOME`. */
const gitSettingsPlaces = (home: string): readonly string[] => [...new Set([...gitSettingsFiles(home), join(home, '.config', 'git', 'config')])];

/** The places of the person's own settings, which are closed to commands: by their names, and where links there lead. */
export function closedGitSettings(home: string, realPathOf = resolveRealOrParent): ReadonlySet<string> {
  return new Set(gitSettingsPlaces(home).flatMap((file) => {
    try {
      return [file, realPathOf(file)];
    } catch {
      return [file]; // A link that leads to itself
    }
  }));
}

/**
 * Those of these places that hold nothing but what a command is told anyway (`gitIdentityFolder`, with the same `shown`): it
 * may as well read them there. A Git that is called by its full path, without the variables of the command, does. The files that
 * they include have to be in one of the `readable` folders.
 */
export function openGitSettings(home: string, shown: readonly string[], readable: readonly string[]): ReadonlySet<string> {
  // The command is told those in there instead.
  if (process.env['GIT_CONFIG_GLOBAL']) return new Set();
  let closed: readonly string[] | undefined;
  const isReadable = (file: string): boolean => {
    const path = resolveRealOrParent(file);
    closed ??= placesClosedToCommands();
    return readable.some((folder) => isPathAtOrInside(path, folder)) && !closed.some((place) => isPathAtOrInside(path, place));
  };
  const isOpen = (file: string, above: readonly string[]): boolean => {
    if (above.includes(file) || above.length >= 10) return false;
    const { settings, isPlain } = readFile(file, home);
    return isPlain && settings.every((setting) => !('file' in setting)
      || ((setting.condition === null || canApply(setting.condition, shown)) && isReadable(setting.file) && isOpen(setting.file, [...above, file])));
  };
  return new Set(gitSettingsPlaces(home).flatMap((file) => {
    try {
      return isOpen(file, []) ? [file, resolveRealOrParent(file)] : [];
    } catch {
      return []; // A link that leads to itself
    }
  }));
}

export const inBytes = (text: string): string => Buffer.from(text).toString('latin1');

/** One setting as it stands in a settings file. */
export function lineFor(key: string, value: string | null): string {
  const [, section, part, name] = /^([^.]+)\.(?:([^]*)\.)?([^.]+)$/.exec(key) ?? [];
  if (!section || !name) return '';
  return `[${section}${part === undefined ? '' : ` "${part.replace(/[\\"]/g, '\\$&')}"`}]\n\t${name}${value === null ? '' : ` = ${quoted(value)}`}\n`;
}

/** Keys and values byte for byte, each byte as one character. */
type EverySetting = ReadonlyArray<{ readonly key: string; readonly value: string | null }>;
/** By their folder. */
const lastEvery = new Map<string, { readonly at: number; readonly settings: EverySetting; readonly isWithoutSystem: boolean }>();

/**
 * All that the person and the computer have set for Git in a folder, also under a condition. Passwords can be among it, so it is only
 * for what reaches a server for the person. It is read again after a minute, and after `forgetGitSettings`.
 */
export const everyGitSetting = (folder: string): EverySetting => readEveryGitSetting(folder).settings;

/** Whether Git gives up on the settings of the computer in this folder, so that it can only work without them. */
export function isSystemGitSettingsBroken(folder: string): boolean {
  try {
    return readEveryGitSetting(folder).isWithoutSystem;
  } catch {
    // It is others that are broken.
    return false;
  }
}

function readEveryGitSetting(folder: string): { readonly settings: EverySetting; readonly isWithoutSystem: boolean } {
  for (const [known, { at }] of lastEvery) if (Math.abs(Date.now() - at) >= 60_000) lastEvery.delete(known);
  const before = lastEvery.get(folder);
  if (before) return before;
  const { entries, isWithoutSystem } = listSettings(folder);
  const settings = entries.flatMap((entry) => {
    const cut = entry.indexOf('\n');
    const key = cut < 0 ? entry : entry.slice(0, cut);
    // What they include is listed as well.
    return key === '' || /^include(?:if)?\./.test(key) ? [] : [{ key, value: cut < 0 ? null : entry.slice(cut + 1) }];
  });
  const read = { at: Date.now(), settings, isWithoutSystem };
  lastEvery.set(folder, read);
  return read;
}

/** The settings of the computer and the person as Git lists them. */
function listSettings(folder: string): { readonly entries: readonly string[]; readonly isWithoutSystem: boolean } {
  const env = ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']
    .flatMap((name) => (process.env[name] ? [`${name}=${process.env[name]}`] : name === 'HOME' ? [`HOME=${homedir()}`] : []));
  const list = ['--includes', '-z', '--list'];
  const { bytes: all, fault, isUnknown } = runConfig(['--show-scope', ...list], folder, env);
  if (!isUnknown) {
    const bytes = all ?? runConfig(['--show-scope', ...list], folder, [...env, WITHOUT_SYSTEM]).bytes;
    if (!bytes) throw new Error(`Git can't read the settings: ${fault}`);
    const fields = bytes.toString('latin1').split('\0');
    return { entries: fields.filter((_, i) => i % 2 === 1 && /^(?:system|global)$/.test(fields[i - 1]!)), isWithoutSystem: all === undefined };
  }
  // Git before 2.26 doesn't say whose they are, and with `--global` it reads only one of the two files.
  const ofPerson = gitSettingsFiles(process.env['HOME']?.trim() || homedir()).filter((file) => existsSync(file)).map((file) => {
    const { bytes, fault: reason } = runConfig(['--file', file, ...list], folder, env);
    if (!bytes) throw new Error(`Git can't read the settings: ${reason}`);
    return bytes;
  });
  const ofComputer = isWithoutSystemGitSettings(process.env) ? undefined : runConfig(['--system', ...list], folder, env).bytes;
  // It isn't there in most cases, and then Git can go without it as well.
  return { entries: [ofComputer, ...ofPerson].flatMap((bytes) => bytes?.toString('latin1').split('\0') ?? []), isWithoutSystem: !ofComputer };
}

const filesOfOthers = new Map<string, { readonly stamp: string; readonly settings: EverySetting }>();

/** All that stands in one settings file, such as that of a repository, without what it includes. Nothing if Git can't read it. */
export function settingsIn(file: string): EverySetting {
  const stamp = stampAt(file);
  const before = filesOfOthers.get(file);
  if (before?.stamp === stamp) return before.settings;
  const entries = stamp === '' ? [] : (runConfig(['--file', file, '--no-includes', '-z', '--list'], '/', ['HOME=/']).bytes?.toString('latin1') ?? '').split('\0');
  const settings = entries.filter(Boolean).map((entry) => {
    const cut = entry.indexOf('\n');
    return { key: cut < 0 ? entry : entry.slice(0, cut), value: cut < 0 ? null : entry.slice(cut + 1) };
  });
  filesOfOthers.set(file, { stamp, settings });
  return settings;
}

/** For after something has failed: the person may change them before they try it again. */
export const forgetGitSettings = (): void => lastEvery.clear();

/**
 * The text of a settings file that stands for these ones, and behind it the files that it includes under a condition, which are
 * called by their number, with `prefix` before it. `write` says what is written for a setting, and whether a file is included.
 */
function writeOut(files: readonly string[], home: string, write: (setting: Setting, file: string) => string | boolean, prefix = ''): readonly string[] {
  const texts: string[] = [''];
  const render = (file: string, above: readonly string[]): string => {
    if (above.includes(file) || above.length >= 10) return '';
    let text = '';
    for (const setting of readSettings(file, home)) {
      const written = write(setting, file);
      if (typeof written === 'string') text += written;
      if (written !== true || !('file' in setting)) continue;
      const included = render(setting.file, [...above, file]);
      if (setting.condition === null || included === '') text += included;
      else text += `[includeIf ${quoted(inBytes(setting.condition))}]\n\tpath = "${prefix}${texts.push(included) - 1}"\n`;
    }
    return text;
  };
  texts[0] = files.map((file) => render(file, [])).join('');
  return texts;
}

/** The person's settings for the Git runs of GoodVibes itself, which can't read the files of the person. */
export interface GitSettings {
  /** For `GIT_CONFIG_GLOBAL`, where something outside of the sandbox starts the programs of the person: Git asks for them, see `makeRelay`. */
  readonly file: string;
  /** The same without their filters, where all that Git starts is in the sandbox with it. */
  readonly withoutFilters: string;
  /** The same without any program, where Git starts none. */
  readonly withoutPrograms: string;
  /** Folders in which Git finds these files and what they name. */
  readonly folders: readonly string[];
  /** Which list of ignored files each copy is of. The empty name stands for one that is empty, missing or closed to commands. */
  readonly ignoreLists: ReadonlyMap<string, string>;
  /** The folder with the programs of the person's filters, for `relayed`. Null when there are none. */
  readonly filters: string | null;
  /** Those among them that are Git LFS, by their names there. */
  readonly lfsFilters: ReadonlyMap<string, string>;
  /** The programs that join two versions of a file, each byte as one character. The first one is `m1` for `relayedMerge`. */
  readonly mergePrograms: readonly string[];
  /** Where Git LFS keeps its files. */
  readonly lfsStorage: string | undefined;
}

let lastSettings: { readonly home: string; readonly stamps: ReadonlyMap<string, string>; readonly settings: GitSettings; readonly end: () => void } | undefined;

/** For as long as something works with them: the person can change theirs meanwhile. */
export const keepGitSettings = ({ folders, filters }: GitSettings): (() => void) => keepFolders(filters === null ? folders : [...folders, filters]);

/**
 * Git goes wherever a path in the project leads, so it could store whatever it can read there. That is why it doesn't get
 * the person's own settings files, but others that hold what it needs of them, and copies of the lists of ignored files and
 * attributes.
 */
export function gitSettings(home = process.env['HOME']?.trim() || homedir()): GitSettings {
  if (lastSettings?.home === home && [...lastSettings.stamps].every(([path, stamp]) => stampAt(path) === stamp)) return lastSettings.settings;
  const files = gitSettingsFiles(home);
  const stamps = new Map(files.map((file) => [file, stampAt(file)]));
  const folders = new Set<string>();
  const ignoreLists = new Map<string, string>();
  const listOf = (kind: ListKind, path: string): string => {
    stamps.set(path, stampAt(path));
    const folder = path === '' ? null : keptList(kind, path, home);
    const copy = folder === null ? '' : join(folder, 'git', kind);
    if (kind === 'ignore') ignoreLists.set(copy, path);
    if (folder !== null) {
      folders.add(folder);
      stamps.set(copy, stampAt(copy));
    }
    return lineFor(LIST_SETTINGS[kind], inBytes(copy));
  };
  // Git looks for them at their usual place otherwise, and gives up when it may not read them.
  const usualLists = LIST_KINDS.map((kind) => listOf(kind, usualList(kind, home))).join('');
  const programs: string[] = [];
  const lfsFilters = new Map<string, string>();
  const mergePrograms: string[] = [];
  let lfsStorage: string | undefined;
  const write = (startedBy: 'relay' | 'git' | null) => (setting: Setting, file: string): string | boolean => {
    if ('fault' in setting) throw new Error(`Git can't read the settings in "${file}": ${setting.fault}`);
    if ('hook' in setting) return false;
    if ('list' in setting) return listOf(setting.list, setting.path);
    if ('file' in setting) {
      stamps.set(setting.file, stampAt(setting.file));
      return true;
    }
    const { key, value } = setting;
    if (key === 'lfs.storage' && value) lfsStorage = Buffer.from(value, 'latin1').toString();
    // What it starts may run code of the project, which has to stay out of the sandbox that Git has for itself.
    if (startedBy !== 'git' && /^diff\.(?:external|[^]+\.(?:command|textconv))$/.test(key)) return '';
    if (/^merge\.[^]+\.driver$/.test(key) && value?.trim() && startedBy !== 'git') {
      return startedBy === null ? '' : lineFor(key, relayedMerge(`m${mergePrograms.push(value)}`));
    }
    if (!key.startsWith('filter.')) return lineFor(key, value);
    if (startedBy !== 'relay') return '';
    const [, filter = '', way] = /^filter\.([^]+)\.(clean|smudge|process)$/.exec(key) ?? [];
    if (way === undefined || !value?.trim()) return lineFor(key, value);
    const program = relayProgram(value, way === 'process');
    const name = `p${programs.push(program)}`;
    if (isLfsFilter(filter, value)) lfsFilters.set(name, program);
    return lineFor(key, relayed(name, way === 'process'));
  };
  const all = ([['', 'relay'], ['without-', 'git'], ['plain-', null]] as const).flatMap(([prefix, startedBy]) =>
    writeOut(files, home, write(startedBy), prefix).map((text, i) => [`${prefix}${i}`, Buffer.from(`${i === 0 ? usualLists : ''}${text}`, 'latin1')] as const));
  const folder = keptFolder(home, `git-${hashOf(Buffer.concat(all.flatMap(([, text]) => [text, Buffer.of(0)])))}`, all);
  const filters = programs.length === 0 ? null : keptFolder(home, `filters-${hashOf(programs.join('\0'))}`, programs.map((text, i) => [`p${i + 1}`, Buffer.from(text, 'latin1')]));
  if (folder === null || (programs.length > 0 && filters === null)) throw new Error('the settings for Git could not be written down');
  const settings: GitSettings = {
    file: join(folder, '0'), withoutFilters: join(folder, 'without-0'), withoutPrograms: join(folder, 'plain-0'), folders: [folder, ...folders], ignoreLists,
    filters, lfsFilters, mergePrograms, lfsStorage,
  };
  lastSettings?.end();
  lastSettings = { home, stamps: stamps.set(join(folder, '0'), stampAt(join(folder, '0'))), settings, end: keepGitSettings(settings) };
  return settings;
}

const usedSettingsFiles = (home: string): readonly string[] => {
  const elsewhere = process.env['GIT_CONFIG_GLOBAL'];
  return elsewhere ? [elsewhere] : gitSettingsFiles(home);
};

export const hashOf = (content: string | Uint8Array): string => createHash('sha256').update(content).digest('hex').slice(0, 32);

/** Where all of `keptFolder` are. */
export function keptIn(home: string): string | null {
  const root = listStandInRoots(home)[0];
  return root ? ownPlace(join(dirname(root), 'git-identity')) : null;
}

/** `folderWith` in GoodVibes' own data. */
export function keptFolder(home: string, name: string, files: Parameters<typeof folderWith>[2]): string | null {
  const all = keptIn(home);
  return all === null ? null : folderWith(all, name, files);
}

/** Git takes no longer list either. */
const MOST_LIST_BYTES = 100 * 1024 * 1024;
const LIST_KINDS = ['ignore', 'attributes'] as const satisfies readonly ListKind[];
const LIST_SETTINGS: Readonly<Record<ListKind, string>> = { ignore: 'core.excludesfile', attributes: 'core.attributesfile' };
const listsKept = new Map<string, { readonly stamp: string; readonly folder: string | null }>();

/** Where Git looks for a list when no setting names one. */
const usualList = (kind: ListKind, home: string): string => join(process.env['XDG_CONFIG_HOME']?.trim() || join(home, '.config'), 'git', kind);

/** A folder with a copy of this list in its folder `git`. Null when there is nothing in it, or it is where no command can read it. */
function keptList(kind: ListKind, named: string, home: string): string | null {
  // Few people have one, and to fail at it takes longer.
  if (!existsSync(named)) return null;
  let fd: number | undefined;
  try {
    const path = resolveRealOrParent(named);
    fd = openInPlace(path);
    const list = fstatSync(fd);
    if (!list.isFile() || list.size === 0 || list.size > MOST_LIST_BYTES) return null;
    const [key, stamp] = [`${kind}\0${path}`, stampOf(list)];
    const before = listsKept.get(key);
    if (before?.stamp === stamp && (before.folder === null || existsSync(before.folder))) {
      if (before.folder !== null) noteNeeded(before.folder);
      return before.folder;
    }
    if (placesClosedToCommands().some((place) => isPathAtOrInside(path, place))) return null;
    const content = readFileSync(fd);
    const folder = keptFolder(home, `${kind === 'ignore' ? 'ignored' : kind}-${hashOf(content)}`, [[`git/${kind}`, content]]);
    listsKept.set(key, { stamp, folder });
    return folder;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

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
      if ('list' in setting) named = setting.list === 'ignore' ? setting.path : named;
      // Whether another condition is true depends on the repository.
      else if ('file' in setting && setting.condition === null) look(setting.file, [...above, file]);
    }
  };
  for (const file of usedSettingsFiles(home)) look(file, []);
  return named === '' ? null : keptList('ignore', named ?? usualList('ignore', home), home);
}
