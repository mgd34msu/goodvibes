import { closeSync, existsSync, fstatSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { TO_READ, writeWholeIn, type HeldFolder } from '@goodvibes/sandbox';
import { inOwnFolder, isNoFolder, openOwnFolder, readFileIn } from './managed-folders.ts';

export interface AntigravityProfilePaths {
  readonly profileDir: string;
  readonly appDataDir: string;
  readonly geminiDir: string;
}

/** The name `agy` is given for its data folder. It joins it beneath the Gemini folder. */
export const ANTIGRAVITY_APP_DATA_NAME = 'antigravity-acp';

const CONFIG = 'config';
const SKILLS = 'skills.json';
/** What the profile takes from the user's `~/.gemini`: rules and MCP servers. */
const USER_RULES = ['AGENTS.md', 'GEMINI.md'] as const;
/** The same from `config` in there. */
const USER_CONFIG = ['mcp_config.json', 'rules'] as const;

function userSkillDirectories(userGeminiDir: string): readonly string[] {
  return [join(userGeminiDir, CONFIG, 'skills'), join(userGeminiDir, 'antigravity-cli', 'skills')];
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseRecord(text: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

function logFailure(what: string, err: unknown): void {
  console.warn(`[goodvibes] ${what}: ${err instanceof Error ? err.message : String(err)}`);
}

/** Where a link leads. Nothing for all else. */
function targetOf(folder: HeldFolder, name: string): string | undefined {
  try {
    return folder.target(name).toString();
  } catch {
    return undefined;
  }
}

/** Whether a name is free. An empty file or folder with it goes. */
function makeRoom(folder: HeldFolder, name: string): boolean {
  if (!folder.has(name)) return true;
  try {
    const fd = folder.open(name, TO_READ);
    const info = fstatSync(fd);
    closeSync(fd);
    if (info.isDirectory()) folder.removeEmpty(name); // refuses a folder with anything in it
    else if (info.isFile() && info.size === 0) folder.remove(name);
    else return false;
    return true;
  } catch {
    return false;
  }
}

/** A link into `~/.gemini`. Anything of the profile's own stays, unless it is an empty file or folder. */
function linkUserEntry(folder: HeldFolder, name: string, target: string): void {
  try {
    if (!existsSync(target)) {
      if (targetOf(folder, name) === target) folder.remove(name);
    } else if (makeRoom(folder, name)) {
      folder.makeLink(name, Buffer.from(target));
    }
  } catch (err) {
    logFailure(`Antigravity does not get ${target}`, err);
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
function nameUserSkills(config: HeldFolder, userGeminiDir: string): void {
  if (targetOf(config, SKILLS) !== undefined) return;
  const directories = userSkillDirectories(userGeminiDir);
  const userSkillsJson = join(userGeminiDir, CONFIG, SKILLS);
  const inherits = existsSync(userSkillsJson) ? [userSkillsJson] : [];
  const entries = directories.filter((d) => isDirectory(d));
  const current = readFileIn(config, SKILLS)?.toString('utf8');
  if (current !== undefined && current !== '' && !isOwnSkillsConfig(current, userSkillsJson, directories)) return;
  if (inherits.length === 0 && entries.length === 0) {
    if (current !== undefined) config.remove(SKILLS);
    return;
  }
  const wanted = skillsConfigText(inherits, entries);
  if (current !== wanted) writeWholeIn(config, SKILLS, Buffer.from(wanted), 0o600);
}

function takeUserConfig(gemini: HeldFolder, userGeminiDir: string): void {
  for (const name of USER_RULES) linkUserEntry(gemini, name, join(userGeminiDir, name));
  let config: HeldFolder;
  try {
    config = gemini.folder(CONFIG, 'make', 0o700);
  } catch (err) {
    // One that is a link is the profile's own arrangement.
    if (!isNoFolder(err)) logFailure('Antigravity does not get your MCP servers and skills', err);
    return;
  }
  try {
    for (const name of USER_CONFIG) linkUserEntry(config, name, join(userGeminiDir, CONFIG, name));
    nameUserSkills(config, userGeminiDir);
  } catch (err) {
    logFailure('Antigravity does not get your skills', err);
  } finally {
    config.close();
  }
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
  const [folder, name] = [dirname(before), basename(before)];
  // Refuses a link.
  openOwnFolder(profileDir, before).close();
  return inOwnFolder(profileDir, geminiDir, (gemini) => inOwnFolder(profileDir, folder, (from) => {
    // Such as a link that leads nowhere.
    if (gemini.has(ANTIGRAVITY_APP_DATA_NAME)) return false;
    from.rename(name, ANTIGRAVITY_APP_DATA_NAME, gemini);
    try {
      from.makeLink(name, Buffer.from(relative(folder, appDataDir)));
    } catch (err) {
      logFailure('A version of GoodVibes before 4.4 has to sign in to Antigravity again', err);
    }
    return true;
  }));
}

/**
 * Make the profile `agy` runs in: its own folders for its sign-in, with the user's rules, skills and
 * MCP servers from `~/.gemini`. Plugins, hooks and the user's own sign-in are not carried over.
 */
export function bringProfileUpToDate(paths: AntigravityProfilePaths, userGeminiDir: string): void {
  const gemini = openOwnFolder(paths.profileDir, paths.geminiDir, 'make');
  try {
    takeOverFormerData(paths);
    openOwnFolder(paths.profileDir, paths.appDataDir, 'make').close();
    takeUserConfig(gemini, userGeminiDir);
  } finally {
    gemini.close();
  }
}

/** What a contained `agy` has to be able to read outside its profile. Never `~/.gemini` as a whole. */
export function userConfigReadBinds(userGeminiDir: string): readonly string[] {
  return [
    ...USER_RULES.map((name) => join(userGeminiDir, name)),
    ...[...USER_CONFIG, SKILLS].map((name) => join(userGeminiDir, CONFIG, name)),
    ...userSkillDirectories(userGeminiDir),
  ].filter((path) => existsSync(path));
}
