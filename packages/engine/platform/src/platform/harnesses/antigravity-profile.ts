/**
 * T3-parity isolated profile directory management for Antigravity (`agy acp`).
 *
 * Isolates OAuth tokens and profile settings under a hashed per-profile
 * `GEMINI_HOME` (`<stateDir>/providers/antigravity/<sha256(profileId)>`) while
 * symlinking (or copying on Windows) the user's global `~/.gemini` skills,
 * rules (`AGENTS.md`, `GEMINI.md`), and MCP/skills config into the profile.
 */
import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { logger } from '../utils/logger.js';
import { HostedHarnessPausedError, isHarnessPaused } from './routing.js';

export const ANTIGRAVITY_ACP_APP_DATA_DIR = 'antigravity-acp';
export const ANTIGRAVITY_OAUTH_TOKEN_FILENAME = 'antigravity-oauth-token';
export const ANTIGRAVITY_LEGACY_TOKEN_FILENAME = 'acp_token.json';
const RULE_COPIES_MANIFEST_FILENAME = '.goodvibes-rule-copies.json';

const ANTIGRAVITY_USER_CONFIG_FILES: readonly (readonly string[])[] = [
  ['AGENTS.md'],
  ['GEMINI.md'],
  ['config', 'skills.json'],
  ['config', 'mcp_config.json'],
] as const;

export interface AntigravityProfilePaths {
  readonly profileId: string;
  readonly geminiHome: string;
  readonly acpDirectory: string;
  readonly settingsPath: string;
  readonly tokenPath: string;
  readonly legacyTokenPath: string;
  readonly usageHome: string;
  readonly usageTokenPath: string;
}

export interface PrepareAntigravityProfileOptions {
  readonly profileDir: string;
  readonly profileId?: string | undefined;
  readonly userHome?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

/**
 * Hashes `profileId` with SHA-256 so case-only differences remain separate on
 * case-insensitive filesystems (macOS APFS, Windows NTFS), matching T3 Code.
 */
export function resolveAntigravityProfileDir(
  stateDir: string,
  profileId = 'default',
): string {
  const normalized = profileId.trim() || 'default';
  const digest = createHash('sha256').update(normalized, 'utf8').digest('hex');
  return join(resolve(stateDir), 'providers', 'antigravity', digest);
}

export function buildAntigravityProfilePaths(
  profileDir: string,
  profileId = 'default',
): AntigravityProfilePaths {
  const geminiHome = resolve(profileDir);
  const acpDirectory = join(geminiHome, ANTIGRAVITY_ACP_APP_DATA_DIR);
  const usageHome = join(geminiHome, 'usage-home');
  return {
    profileId: profileId.trim() || 'default',
    geminiHome,
    acpDirectory,
    settingsPath: join(acpDirectory, 'settings.json'),
    tokenPath: join(acpDirectory, ANTIGRAVITY_OAUTH_TOKEN_FILENAME),
    legacyTokenPath: join(acpDirectory, ANTIGRAVITY_LEGACY_TOKEN_FILENAME),
    usageHome,
    usageTokenPath: join(usageHome, '.gemini', 'antigravity-cli', ANTIGRAVITY_OAUTH_TOKEN_FILENAME),
  };
}

/**
 * CLI arguments for launching `agy acp` with an optional isolated profile dir.
 * `--app-data-dir` is joined beneath `--gemini-dir` by `agy`.
 */
export function buildAntigravityAcpArgs(profileDir?: string): string[] {
  const trimmed = profileDir?.trim();
  if (trimmed && !trimmed.startsWith('-')) {
    return ['acp', '--gemini-dir', trimmed, '--app-data-dir', ANTIGRAVITY_ACP_APP_DATA_DIR];
  }
  return ['acp'];
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readOptionalUtf8(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function userSkillDirectories(baseDir: string): readonly [string, string] {
  return [
    join(baseDir, 'skills'),
    join(baseDir, 'antigravity', 'skills'),
  ];
}

async function linkUserConfigEntry(
  linkPath: string,
  targetPath: string,
  linkType: 'dir' | 'junction' | 'file',
): Promise<void> {
  try {
    const targetExists = await pathExists(targetPath);
    if (!targetExists) {
      // Remove dangling symlink so agy mkdir does not fail on it.
      try {
        await readlink(linkPath);
        await rm(linkPath, { force: true });
      } catch {
        // Not a symlink or does not exist.
      }
      return;
    }

    let existingTarget: string | undefined;
    try {
      const rawLink = await readlink(linkPath);
      existingTarget = resolve(dirname(linkPath), rawLink);
    } catch {
      // May not exist, or may be an empty placeholder created by agy.
      try {
        const info = await lstat(linkPath);
        if (info.isFile() && info.size === 0) {
          await unlink(linkPath);
        } else if (info.isDirectory()) {
          // rmdir fails safely if non-empty, preserving user-owned profile files.
          await rmdir(linkPath);
        } else {
          // Non-empty real file owned by the profile: leave untouched.
          return;
        }
      } catch {
        // Either did not exist or non-empty directory.
        if (await pathExists(linkPath)) return;
      }
    }

    if (existingTarget === resolve(targetPath)) return;
    if (existingTarget !== undefined) {
      await rm(linkPath, { force: true });
    }
    await mkdir(dirname(linkPath), { recursive: true });
    await symlink(targetPath, linkPath, linkType);
  } catch (error) {
    logger.warn('[antigravity-profile] Could not link user config entry into profile', {
      link: linkPath,
      target: targetPath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function copyUserConfigFilesWindows(profileDir: string, userHome: string): Promise<void> {
  const manifestPath = join(profileDir, RULE_COPIES_MANIFEST_FILENAME);
  let copies: Record<string, string> = {};
  const manifestRaw = await readOptionalUtf8(manifestPath);
  if (manifestRaw) {
    try {
      const parsed: unknown = JSON.parse(manifestRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string') copies[k] = v;
        }
      }
    } catch {
      copies = {};
    }
  }

  for (const segments of ANTIGRAVITY_USER_CONFIG_FILES) {
    const key = segments.join('/');
    const linkPath = join(profileDir, ...segments);
    const targetPath = join(userHome, '.gemini', ...segments);
    try {
      const current = await readOptionalUtf8(linkPath);
      if (current !== undefined && current !== '' && current !== copies[key]) {
        delete copies[key];
        continue;
      }
      const source = await readOptionalUtf8(targetPath);
      if (source === undefined) {
        if (current !== undefined) await rm(linkPath, { force: true });
        delete copies[key];
        continue;
      }
      await mkdir(dirname(linkPath), { recursive: true });
      await writeFile(linkPath, source, 'utf8');
      copies[key] = source;
    } catch (error) {
      logger.warn('[antigravity-profile] Could not copy user config file into profile', {
        link: linkPath,
        target: targetPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    await writeFile(manifestPath, JSON.stringify(copies), 'utf8');
  } catch {
    // Non-fatal manifest write failure.
  }
}

/**
 * Prepare an isolated Antigravity profile directory:
 * - Ensures `<profileDir>` and `<profileDir>/antigravity-acp` exist with `0o700`.
 * - Writes `antigravity-acp/settings.json` (`{ auth: { type: "oauth-personal" } }`).
 * - Links `~/.gemini` skills and config files (copies config files on Windows).
 */
export async function prepareAntigravityProfile(
  options: PrepareAntigravityProfileOptions,
): Promise<AntigravityProfilePaths> {
  if (isHarnessPaused('antigravity')) {
    throw new HostedHarnessPausedError('antigravity');
  }
  const platform = options.platform ?? process.platform;
  const userHome = options.userHome ?? homedir();
  const paths = buildAntigravityProfilePaths(options.profileDir, options.profileId);

  for (const dir of [paths.geminiHome, paths.acpDirectory]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (platform !== 'win32') {
      await chmod(dir, 0o700);
    }
  }

  // `auth.type` names the chosen method so logout only clears that method. Never holds a secret.
  await writeFile(
    paths.settingsPath,
    `${JSON.stringify({ auth: { type: 'oauth-personal' } })}\n`,
    'utf8',
  );

  const userGemini = join(userHome, '.gemini');
  const linkDirs = userSkillDirectories(paths.geminiHome);
  const targetDirs = userSkillDirectories(userGemini);
  const dirLinkType: 'dir' | 'junction' = platform === 'win32' ? 'junction' : 'dir';

  await linkUserConfigEntry(linkDirs[0], targetDirs[0], dirLinkType);
  await linkUserConfigEntry(linkDirs[1], targetDirs[1], dirLinkType);

  if (platform === 'win32') {
    await copyUserConfigFilesWindows(paths.geminiHome, userHome);
  } else {
    for (const segments of ANTIGRAVITY_USER_CONFIG_FILES) {
      await linkUserConfigEntry(
        join(paths.geminiHome, ...segments),
        join(userGemini, ...segments),
        'file',
      );
    }
  }

  return paths;
}
