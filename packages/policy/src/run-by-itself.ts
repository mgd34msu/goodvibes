import { delimiter, isAbsolute, resolve } from 'node:path';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';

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
  // System timers.
  'crontab',
  'anacrontab',
]);

/** Name endings that run automatically as Python site hooks. */
const ENDINGS: readonly string[] = ['.pth'];

/** Folders (as path segments) whose files run automatically on OS/git/GoodVibes startup. */
const FOLDERS: readonly (readonly string[])[] = [
  ['.git', 'hooks'],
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

function segmentsOf(rawPath: string): string[] {
  return rawPath.replace(/\\/g, '/').split('/').filter((segment) => segment !== '' && segment !== '.');
}

function containsRun(segments: readonly string[], run: readonly string[]): boolean {
  for (let at = 0; at + run.length <= segments.length; at += 1) {
    if (run.every((word, offset) => segments[at + offset] === word)) return true;
  }
  return false;
}

/**
 * Whether a file at `targetPath` is one a program runs by itself later (by its name, its ending,
 * a folder it resides in, or directly inside a directory on `searchPath`).
 */
export function pathRunsByItself(targetPath: string, searchPath: readonly string[] = []): boolean {
  const segments = segmentsOf(targetPath);
  const name = segments.at(-1);
  if (name === undefined) return false;
  if (NAMES.has(name) || ENDINGS.some((ending) => name.endsWith(ending) && name.length > ending.length)) return true;
  if (FOLDERS.some((run) => containsRun(segments, run))) return true;
  const normal = `/${segments.join('/')}`;
  return searchPath.some((folder) => {
    const at = `/${segmentsOf(folder).join('/')}`;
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

/**
 * Inspect candidate target paths (expanding `~`, `$HOME`, resolving against `directory`, and following symlinks)
 * and return the first path that installs an auto-executed file (`pathRunsByItself`), or `undefined` if none match.
 */
export function writesRunByItself(
  paths: readonly string[],
  directory: string | undefined,
  searchPath: readonly string[] = [],
  homeDir?: string,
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

  for (const rawInputPath of paths) {
    const raw = rawInputPath.trim().replace(/^["']|["']$/g, '');
    if (!raw) continue;
    let given: string;
    if (raw === '~' || raw === '$HOME' || raw === '${HOME}') {
      if (!homeDir) return raw;
      given = resolve(homeDir);
    } else if (raw.startsWith('~/')) {
      if (!homeDir) return raw;
      given = resolve(homeDir, raw.slice(2));
    } else if (raw.startsWith('$HOME/')) {
      if (!homeDir) return raw;
      given = resolve(homeDir, raw.slice(6));
    } else if (raw.startsWith('${HOME}/')) {
      if (!homeDir) return raw;
      given = resolve(homeDir, raw.slice(8));
    } else if (raw.startsWith('~')) {
      // `~otheruser/...`: fail closed
      return raw;
    } else {
      given = directory ? resolve(directory, raw) : resolve(raw);
    }

    if (pathRunsByItself(given, folders)) return raw;
    try {
      const real = resolvePathThroughSymlinks(given);
      if (real !== given && pathRunsByItself(real, folders)) return raw;
    } catch {
      // keep lexical check
    }
  }
  return undefined;
}
