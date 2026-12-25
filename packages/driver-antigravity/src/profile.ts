import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';

export interface AntigravityProfilePaths {
  readonly profileDir: string;
  readonly appDataDir: string;
  readonly geminiDir: string;
}

/** The name `agy` is given for its data folder. It joins it beneath the Gemini folder. */
export const ANTIGRAVITY_APP_DATA_NAME = 'antigravity-acp';

/** What the profile takes from the user's `~/.gemini`: rules and MCP servers. */
const USER_CONFIG: ReadonlyArray<{ readonly path: string; readonly directory: boolean }> = [
  { path: 'AGENTS.md', directory: false },
  { path: 'GEMINI.md', directory: false },
  { path: join('config', 'mcp_config.json'), directory: false },
  { path: join('config', 'rules'), directory: true },
];

const COPIES_FILE = '.goodvibes-copies.json';

function userSkillDirectories(userGeminiDir: string): readonly string[] {
  return [join(userGeminiDir, 'config', 'skills'), join(userGeminiDir, 'antigravity-cli', 'skills')];
}

function lstatIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseRecord(text: string | undefined): Record<string, unknown> | null {
  if (text === undefined) return null;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function logFailure(what: string, err: unknown): void {
  console.warn(`[goodvibes] ${what}: ${err instanceof Error ? err.message : String(err)}`);
}

/** A link into `~/.gemini`. Anything of the profile's own stays, unless it is an empty file or folder. */
function linkUserEntry(link: string, target: string, directory: boolean): void {
  const present = lstatIfPresent(link);
  if (!existsSync(target)) {
    if (present?.isSymbolicLink() && readlinkSync(link) === target) unlinkSync(link);
    return;
  }
  if (present) {
    if (present.isFile() && present.size === 0) unlinkSync(link);
    else if (present.isDirectory()) {
      try {
        rmdirSync(link); // refuses a folder with anything in it
      } catch {
        return;
      }
    } else return;
  }
  mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
  symlinkSync(target, link, directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
}

/**
 * Windows needs special rights for file links, so the files are copied at each start. The list of
 * copies tells a copy from a file of the profile's own, and removes it once the original is gone.
 */
function copyUserFile(copies: Record<string, unknown>, key: string, copy: string, source: string): void {
  const present = lstatIfPresent(copy);
  const current = present && !present.isSymbolicLink() ? readIfPresent(copy) : undefined;
  if (present?.isSymbolicLink() || (current !== undefined && current !== '' && current !== copies[key])) {
    delete copies[key];
    return;
  }
  const original = readIfPresent(source);
  if (original === undefined) {
    if (current !== undefined) unlinkSync(copy);
    delete copies[key];
    return;
  }
  mkdirSync(dirname(copy), { recursive: true, mode: 0o700 });
  copyFileSync(source, copy);
  copies[key] = original;
}

function takeUserConfig(geminiDir: string, userGeminiDir: string): void {
  const copiesPath = join(geminiDir, COPIES_FILE);
  const copies = parseRecord(readIfPresent(copiesPath)) ?? {};
  for (const entry of USER_CONFIG) {
    const own = join(geminiDir, entry.path);
    const source = join(userGeminiDir, entry.path);
    try {
      // A linked parent folder is the profile's own arrangement.
      const parent = dirname(own);
      if (parent !== geminiDir && lstatIfPresent(parent)?.isSymbolicLink()) continue;
      if (process.platform === 'win32' && !entry.directory) copyUserFile(copies, entry.path, own, source);
      else linkUserEntry(own, source, entry.directory);
    } catch (err) {
      logFailure(`Antigravity does not get ${source}`, err);
    }
  }
  if (process.platform !== 'win32') return;
  try {
    writeFileSync(copiesPath, JSON.stringify(copies), { mode: 0o600 });
  } catch (err) {
    logFailure('Could not record the files copied for Antigravity', err);
  }
}

/** True for a `skills.json` written here, whichever of the user's skill folders existed then. */
function isOwnSkillsConfig(text: string, userSkillsJson: string, directories: readonly string[]): boolean {
  const parsed = parseRecord(text);
  if (!parsed) return false;
  const paths = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((item) => String(asRecord(item)?.['path'])) : [];
  const inherits = paths(parsed['inherits']).filter((p) => p === userSkillsJson).slice(0, 1);
  const listed = paths(parsed['entries']);
  const entries = directories.filter((d) => listed.includes(d));
  if (inherits.length === 0 && entries.length === 0) return false;
  return text === skillsConfigText(inherits, entries);
}

function skillsConfigText(inherits: readonly string[], entries: readonly string[]): string {
  return `${JSON.stringify({
    ...(inherits.length > 0 ? { inherits: inherits.map((path) => ({ path })) } : {}),
    ...(entries.length > 0 ? { entries: entries.map((path) => ({ path })) } : {}),
  })}\n`;
}

/** `agy` refuses to read through links that leave its folder, so the skills are named, not linked. */
function nameUserSkills(geminiDir: string, userGeminiDir: string): void {
  const configDir = join(geminiDir, 'config');
  const skillsJson = join(configDir, 'skills.json');
  if (lstatIfPresent(configDir)?.isSymbolicLink() || lstatIfPresent(skillsJson)?.isSymbolicLink()) return;
  const directories = userSkillDirectories(userGeminiDir);
  const userSkillsJson = join(userGeminiDir, 'config', 'skills.json');
  const inherits = existsSync(userSkillsJson) ? [userSkillsJson] : [];
  const entries = directories.filter((d) => isDirectory(d));
  const current = readIfPresent(skillsJson);
  if (current !== undefined && current !== '' && !isOwnSkillsConfig(current, userSkillsJson, directories)) return;
  if (inherits.length === 0 && entries.length === 0) {
    if (current !== undefined) unlinkSync(skillsJson);
    return;
  }
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(skillsJson, skillsConfigText(inherits, entries), { mode: 0o600 });
}

/**
 * Up to 4.3 `agy` got an absolute `--app-data-dir`, which it joined beneath the Gemini folder, so that is where
 * its data with the sign-in lies. Should such a version come back, a link leads it to where they are now. Returns
 * whether it was brought from there now.
 */
export function takeOverFormerData({ profileDir, geminiDir, appDataDir }: AntigravityProfilePaths): boolean {
  if (existsSync(appDataDir)) return false;
  const before = join(geminiDir, profileDir, 'app-data');
  if (!existsSync(before)) return false;
  renameSync(before, appDataDir);
  try {
    symlinkSync(relative(dirname(before), appDataDir), before);
  } catch (err) {
    logFailure('A version of GoodVibes before 4.4 has to sign in to Antigravity again', err);
  }
  return true;
}

/**
 * Make the profile `agy` runs in: its own folders for its sign-in, with the user's rules, skills and
 * MCP servers from `~/.gemini`. Plugins, hooks and the user's own sign-in are not carried over.
 */
export function bringProfileUpToDate(paths: AntigravityProfilePaths, userGeminiDir: string): void {
  const privateDir = (dir: string): void => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
  };
  privateDir(paths.profileDir);
  privateDir(paths.geminiDir);
  takeOverFormerData(paths);
  privateDir(paths.appDataDir);

  takeUserConfig(paths.geminiDir, userGeminiDir);
  try {
    nameUserSkills(paths.geminiDir, userGeminiDir);
  } catch (err) {
    logFailure('Antigravity does not get your skills', err);
  }
}

/** What a contained `agy` has to be able to read outside its profile. Never `~/.gemini` as a whole. */
export function userConfigReadBinds(userGeminiDir: string): readonly string[] {
  return [
    ...USER_CONFIG.map((entry) => join(userGeminiDir, entry.path)),
    join(userGeminiDir, 'config', 'skills.json'),
    ...userSkillDirectories(userGeminiDir),
  ].filter((path) => existsSync(path));
}
