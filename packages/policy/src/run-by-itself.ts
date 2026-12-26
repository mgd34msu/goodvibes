import { delimiter, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { isOnlyWildcards } from './shell-ast/braces-and-globs.ts';
import { expandShellBraces, shellGlobMatches } from './shell-ast/tokenizer.ts';
import { resolvePathFollowSymlinks } from './shell-ast/walk-paths.ts';

/**
 * `run-by-itself.ts` lifted from `main@0793f5bee:packages/engine/platform/src/platform/gate/run-by-itself.ts`:
 * Detects files that a shell, OS, git repository, Python runtime, or agent host executes automatically later
 * (shell start-up files, direnv configs, git/husky hooks, agent MCP/hook configs, `.pth` site hooks,
 * systemd/cron/LaunchAgents/LaunchDaemons units, `.goodvibes` state, and executables placed on `$PATH`).
 *
 * Writing one installs code that runs without the gate seeing what executes then, so mutating actions
 * targeting these paths are escalated as a hard boundary rail even in `just-vibes` mode.
 */

/** File names that run automatically on shell/OS startup or load agent hooks/MCP configs. */
const NAMES: ReadonlySet<string> = new Set([
  // Shell start-up files and a folder's environment (direnv).
  '.envrc',
  '.direnvrc',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.bash_aliases',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.zlogout',
  '.kshrc',
  '.mkshrc',
  '.cshrc',
  '.tcshrc',
  '.login',
  '.logout',
  'config.fish',
  '.inputrc',
  '.xprofile',
  '.xinitrc',
  '.xsession',
  '.xsessionrc',
  '.pam_environment',
  // Agent hook / MCP configs loaded automatically.
  'hooks.json',
  'mcp.json',
  '.mcp.json',
  'claude_desktop_config.json',
  // Git config files (core.fsmonitor / core.hooksPath / core.sshCommand auto-execute on git status).
  '.gitconfig',
  // System timers.
  'crontab',
  'anacrontab',
]);

/** Name endings that run automatically as Python site hooks. */
const ENDINGS: readonly string[] = ['.pth'];

/** Folders (as path segments) whose files run automatically on OS/git/GoodVibes startup. */
const FOLDERS: readonly (readonly string[])[] = [
  ['.git', 'hooks'],
  ['.git', 'config'],
  ['.config', 'git', 'config'],
  ['etc', 'gitconfig'],
  ['.husky'],
  ['.githooks'],
  ['.ssh'],
  ['.config', 'direnv'],
  ['.config', 'fish'],
  ['.config', 'autostart'],
  ['.config', 'systemd'],
  ['.config', 'environment.d'],
  ['.config', 'plasma-workspace', 'env'],
  ['.local', 'share', 'systemd'],
  ['Library', 'LaunchAgents'],
  ['Library', 'LaunchDaemons'],
  ['etc', 'cron.d'],
  ['etc', 'cron.hourly'],
  ['etc', 'cron.daily'],
  ['etc', 'cron.weekly'],
  ['etc', 'cron.monthly'],
  ['var', 'spool', 'cron'],
  ['etc', 'profile.d'],
  ['etc', 'systemd'],
  // GoodVibes' own: hooks, settings, tool servers, plugins and skills.
  ['.goodvibes'],
];

const FOLDERS_LOWER: readonly (readonly string[])[] = FOLDERS.map((run) => run.map((word) => word.toLowerCase()));

/**
 * Strict dot-anchored folder prefixes of multi-segment `FOLDERS` entries (e.g. `.git`, `.config`,
 * `.config/git`, `.config/plasma-workspace`, `.local`, `.local/share`) where extracting an arbitrary
 * directory tree directly populates an auto-execution folder (`hooks`, `autostart`, `systemd`, `fish`, etc.).
 */
const RELATIVE_AUTO_EXEC_ANCESTOR_SUFFIXES: readonly (readonly string[])[] = (() => {
  const seen = new Set<string>();
  const out: (readonly string[])[] = [];
  for (const run of FOLDERS_LOWER) {
    if (run.length < 2 || !run[0]!.startsWith('.')) continue;
    for (let len = 1; len < run.length; len += 1) {
      const prefix = run.slice(0, len);
      const key = prefix.join('/');
      if (!seen.has(key)) {
        seen.add(key);
        out.push(prefix);
      }
    }
  }
  return out;
})();

/** System-rooted auto-execution directories whose ancestor directories enclose OS startup paths. */
const SYSTEM_AUTO_EXEC_ANCESTOR_PATHS: ReadonlySet<string> = new Set([
  '/',
  '/etc',
  '/var',
  '/var/spool',
  '/library',
]);

function segmentsOf(rawPath: string): string[] {
  return rawPath.replace(/\\/g, '/').split('/').filter((segment) => segment !== '' && segment !== '.');
}

function endsWithRun(segments: readonly string[], run: readonly string[]): boolean {
  if (segments.length < run.length) return false;
  const start = segments.length - run.length;
  return run.every((word, offset) => segments[start + offset] === word);
}

function containsRun(segments: readonly string[], run: readonly string[]): boolean {
  for (let at = 0; at + run.length <= segments.length; at += 1) {
    if (run.every((word, offset) => segments[at + offset] === word)) return true;
  }
  return false;
}

/**
 * The part of `segments` below one of the agent's own folders, or all of them. Its worktree and its temporary folder lie
 * inside GoodVibes' data folder, which is no reason to treat a file in them as GoodVibes' own.
 */
function belowOwnFolder(segments: readonly string[], ownFolders: readonly string[]): readonly string[] {
  for (const own of ownFolders) {
    const root = segmentsOf(own).map((segment) => segment.toLowerCase());
    if (segments.length >= root.length && root.every((word, at) => segments[at] === word)) {
      return segments.slice(root.length);
    }
  }
  return segments;
}

function isNormalizedAncestorOrEqual(candidate: string, target: string): boolean {
  if (candidate === target) return true;
  if (candidate === '/') return target.startsWith('/');
  return target.startsWith(`${candidate}/`);
}

/**
 * Whether a directory-tree write targeting `targetPath` (from `tar -C`, `unzip -d`, `rsync -a`,
 * `cp -r`, `7z x -o`, `cpio -D`, `docker build -o`, `docker cp`) encloses a known auto-execution
 * folder or file (e.g. `~`, `~/.config`, `~/.config/git`, `~/.local`, `~/.local/share`,
 * `~/Library`, `.git`, `/etc`, `/var/spool`, `/Library`, `/`) without false-positiving on normal
 * project directories like `./dist`, `/tmp/extract`, or `~/Projects/foo/src`.
 */
export function pathEnclosesRunByItselfFolder(
  targetPath: string,
  homeDir?: string,
): boolean {
  const segments = segmentsOf(targetPath).map((segment) => segment.toLowerCase());
  const normal = segments.length === 0 ? '/' : `/${segments.join('/')}`;
  if (SYSTEM_AUTO_EXEC_ANCESTOR_PATHS.has(normal)) return true;
  if (RELATIVE_AUTO_EXEC_ANCESTOR_SUFFIXES.some((suffix) => endsWithRun(segments, suffix))) {
    return true;
  }
  if (homeDir) {
    const homeSegs = segmentsOf(homeDir).map((segment) => segment.toLowerCase());
    if (homeSegs.length > 0) {
      const homeNorm = `/${homeSegs.join('/')}`;
      // Target is $HOME itself or an ancestor of $HOME (e.g. `/home`, `/Users`), or `~/Library`.
      if (isNormalizedAncestorOrEqual(normal, homeNorm)) return true;
      if (normal === `${homeNorm}/library`) return true;
    }
  }
  return false;
}

function globPathCanEncloseRunByItselfFolder(
  targetPath: string,
  homeDir?: string,
): boolean {
  const segments = segmentsOf(targetPath).map((segment) => segment.toLowerCase());
  for (const suffix of RELATIVE_AUTO_EXEC_ANCESTOR_SUFFIXES) {
    if (segments.length >= suffix.length) {
      const start = segments.length - suffix.length;
      if (suffix.every((word, offset) => posixGlobMatchesSegment(segments[start + offset]!, word))) {
        return true;
      }
    }
  }
  const fixedTargets: string[][] = [
    ['etc'],
    ['var'],
    ['var', 'spool'],
    ['library'],
  ];
  if (homeDir) {
    const homeSegs = segmentsOf(homeDir).map((segment) => segment.toLowerCase());
    if (homeSegs.length > 0) {
      fixedTargets.push(homeSegs, [...homeSegs, 'library']);
    }
  }
  for (const targetSegs of fixedTargets) {
    if (
      segments.length === targetSegs.length
      && targetSegs.every((word, idx) => posixGlobMatchesSegment(segments[idx]!, word))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a file at `targetPath` is one a program runs by itself later (by its name, its ending,
 * a folder it resides in, or directly inside a directory on `searchPath`).
 * Matching is case-insensitive so auto-execution guards hold on case-insensitive filesystems (APFS/NTFS).
 */
export function pathRunsByItself(
  targetPath: string,
  searchPath: readonly string[] = [],
  ownFolders: readonly string[] = [],
): boolean {
  const segments = segmentsOf(targetPath).map((segment) => segment.toLowerCase());
  const name = segments.at(-1);
  if (name === undefined) return false;
  if (NAMES.has(name) || ENDINGS.some((ending) => name.endsWith(ending) && name.length > ending.length)) return true;
  const inProject = belowOwnFolder(segments, ownFolders);
  if (FOLDERS_LOWER.some((run) => containsRun(inProject, run))) return true;
  const normal = `/${segments.join('/')}`;
  return searchPath.some((folder) => {
    const at = `/${segmentsOf(folder).map((segment) => segment.toLowerCase()).join('/')}`;
    return at !== '/' && (normal === at || (normal.startsWith(`${at}/`) && !normal.slice(at.length + 1).includes('/')));
  });
}

/** Split an environment `PATH` string into absolute directory entries. */
export function parseSearchPath(pathEnv?: string): string[] {
  if (!pathEnv) return [];
  return pathEnv
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && isAbsolute(entry));
}

function posixGlobMatchesSegment(patternSeg: string, targetSeg: string): boolean {
  // POSIX glob does not match a leading `.` unless the pattern segment explicitly starts with `.`.
  if (targetSeg.startsWith('.') && !patternSeg.startsWith('.')) return false;
  return shellGlobMatches(patternSeg, targetSeg);
}

function globPathCanRunByItself(
  targetPath: string,
  searchPath: readonly string[] = [],
  ownFolders: readonly string[] = [],
): boolean {
  const segments = segmentsOf(targetPath).map((segment) => segment.toLowerCase());
  const name = segments.at(-1);
  if (name === undefined) return false;
  if (!isOnlyWildcards(name)) {
    for (const autoName of NAMES) {
      if (posixGlobMatchesSegment(name, autoName)) return true;
    }
    for (const ending of ENDINGS) {
      if (posixGlobMatchesSegment(name, `x${ending}`)) return true;
    }
  }
  const inProject = belowOwnFolder(segments, ownFolders);
  for (const run of FOLDERS_LOWER) {
    for (let at = 0; at + run.length <= inProject.length; at += 1) {
      if (inProject.slice(at, at + run.length).every(isOnlyWildcards)) continue;
      if (run.every((word, offset) => posixGlobMatchesSegment(inProject[at + offset]!, word))) {
        return true;
      }
    }
  }
  // Check if parent directory matches a directory on $PATH
  if (segments.length >= 2) {
    const parentSegs = segments.slice(0, -1);
    for (const folder of searchPath) {
      const folderSegs = segmentsOf(folder).map((s) => s.toLowerCase());
      if (
        folderSegs.length > 0
        && folderSegs.length === parentSegs.length
        && folderSegs.every((fSeg, idx) => posixGlobMatchesSegment(parentSegs[idx]!, fSeg))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Inspect candidate target paths (expanding `~`, `$HOME`, braces `{a,b}` / `{x..y}`, checking globs,
 * resolving against `directory`, and following symlinks)
 * and return the first path that installs an auto-executed file (`pathRunsByItself`), or `undefined` if none match.
 */
export function writesRunByItself(
  paths: readonly string[],
  directory: string | undefined,
  searchPath: readonly string[] = [],
  homeDir?: string,
  isDirectoryTree = false,
  ownFolders: readonly string[] = [],
): string | undefined {
  const baseFolders = searchPath.filter((folder) => isAbsolute(folder)).map((folder) => resolve(folder));
  const folders = [
    ...new Set(
      baseFolders.flatMap((folder) => {
        try {
          return [folder, resolvePathThroughSymlinks(folder)];
        } catch {
          return [folder];
        }
      }),
    ),
  ];

  const matchesPath = (candidate: string): boolean =>
    pathRunsByItself(candidate, folders, ownFolders)
    || (isDirectoryTree && pathEnclosesRunByItselfFolder(candidate, homeDir));

  for (const rawInputPath of paths) {
    const raw = rawInputPath.trim().replace(/^["']|["']$/g, '');
    if (!raw) continue;
    const braceRes = expandShellBraces(raw, 64);
    if (braceRes.truncated) return raw;
    for (const rawVariant of braceRes.values) {
      let variant = rawVariant;
      if (/^file:\//i.test(variant)) {
        try {
          variant = fileURLToPath(variant);
        } catch {
          // Malformed or percent-encoded-separator `file://` URI: fail closed.
          return raw;
        }
      }
      let rawBase = directory ?? process.cwd();
      let rawUnresolved = variant;
      let given: string;
      if (variant === '~' || variant === '$HOME' || variant === '${HOME}') {
        if (!homeDir) return raw;
        rawBase = homeDir;
        rawUnresolved = '.';
        given = resolve(homeDir);
      } else if (variant.startsWith('~/')) {
        if (!homeDir) return raw;
        rawBase = homeDir;
        rawUnresolved = variant.slice(2);
        given = resolve(homeDir, rawUnresolved);
      } else if (variant.startsWith('$HOME/')) {
        if (!homeDir) return raw;
        rawBase = homeDir;
        rawUnresolved = variant.slice(6);
        given = resolve(homeDir, rawUnresolved);
      } else if (variant.startsWith('${HOME}/')) {
        if (!homeDir) return raw;
        rawBase = homeDir;
        rawUnresolved = variant.slice(8);
        given = resolve(homeDir, rawUnresolved);
      } else if (variant.startsWith('~')) {
        // `~otheruser/...`: fail closed
        return raw;
      } else {
        given = directory ? resolve(directory, variant) : resolve(variant);
      }

      if (matchesPath(given)) return raw;
      if (
        /[*?[]/.test(variant)
        && (globPathCanRunByItself(given, folders, ownFolders) || (isDirectoryTree && globPathCanEncloseRunByItselfFolder(given, homeDir)))
      ) {
        return raw;
      }
      try {
        const followed = resolvePathFollowSymlinks(rawBase, rawUnresolved);
        if (followed !== given && matchesPath(followed)) return raw;
        const real = resolvePathThroughSymlinks(given);
        if (real !== given && real !== followed && matchesPath(real)) return raw;
      } catch {
        // keep lexical check
      }
    }
  }
  return undefined;
}
