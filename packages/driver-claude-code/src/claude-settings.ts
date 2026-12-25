/** What GoodVibes reads from Claude Code's own settings files. It never writes them. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildClaudeHarnessEnv, expandHome } from '@goodvibes/driver-core';
import { asPlainRecord } from './approval-guard.ts';

export type ClaudeEnv = Readonly<Record<string, string | undefined>>;

/** The folder with everything Claude Code keeps for the user. One given without a full path lies below the project. */
export function claudeConfigDir(env: ClaudeEnv, cwd: string): string {
  const configured = env['CLAUDE_CONFIG_DIR']?.trim();
  return configured ? resolve(cwd, configured) : join(env['HOME']?.trim() || homedir(), '.claude');
}

interface CompanyFolders {
  readonly current?: string | undefined;
  /** Claude Code still reads the one settings file it once had there. */
  readonly former?: string | undefined;
}

/** Where a company puts what it has set for everybody who uses this machine. */
function companyFolders(env: ClaudeEnv): CompanyFolders {
  switch (process.platform) {
    case 'win32': {
      // In a copied environment `ProgramFiles` and `PROGRAMFILES` are two names, for Windows they are one.
      const variables = new Map(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value?.trim()]));
      const [current, former] = ['PROGRAMFILES', 'PROGRAMDATA'].map((name) => {
        const parent = variables.get(name);
        return parent ? join(parent, 'ClaudeCode') : undefined;
      });
      return { current, former };
    }
    case 'darwin':
      return { current: '/Library/Application Support/ClaudeCode' };
    default:
      return { current: '/etc/claude-code' };
  }
}

const SETTINGS_PART = /^[^.].*\.json$/u;

/** Further files a company's settings can be split into, in the order in which they count. */
function settingsParts(folder: string): readonly string[] {
  try {
    const parts = readdirSync(folder).filter((name) => SETTINGS_PART.test(name));
    return parts.sort().map((name) => join(folder, name));
  } catch {
    return [];
  }
}

/** The settings a company has set for this machine; of two that name the same, the later one counts. */
export function managedClaudeSettings(env: ClaudeEnv): readonly Record<string, unknown>[] {
  const { former, current } = companyFolders(env);
  const files = [former, current].flatMap((folder) => (folder === undefined ? [] : [join(folder, 'managed-settings.json')]));
  if (current !== undefined) files.push(...settingsParts(join(current, 'managed-settings.d')));
  return files.map(readClaudeSettings).filter((settings) => settings !== null);
}

/** A company's list of MCP servers is the only one Claude Code takes: it refuses to start with another. */
export function hasManagedMcpConfig(env: ClaudeEnv): boolean {
  const { current } = companyFolders(env);
  return current !== undefined && existsSync(join(current, 'managed-mcp.json'));
}

/** The environment `claude` runs in, for conversations, checks and the sign-in alike. */
export function buildClaudeCodeEnv(
  baseEnv: ClaudeEnv,
  configDir?: string,
  extraOverrides?: ClaudeEnv,
): Record<string, string> {
  const built = buildClaudeHarnessEnv(baseEnv, {
    claudeConfigDir: configDir,
    ...(extraOverrides ? { extraOverrides } : {}),
  });
  // On macOS the entry in the keychain is named after this text, so a link in it stays one.
  const env = configDir && built['CLAUDE_CONFIG_DIR'] && !configDir.includes('..')
    ? { ...built, CLAUDE_CONFIG_DIR: expandHome(configDir.trim()) }
    : built;
  // The one variable of the settings that Claude Code does not take from there itself.
  const entrypoint = claudeSettingsVariables(env)['CLAUDE_CODE_ENTRYPOINT'];
  return entrypoint ? { ...env, CLAUDE_CODE_ENTRYPOINT: entrypoint } : env;
}

export function readClaudeSettings(path: string): Record<string, unknown> | null {
  try {
    return asPlainRecord(Bun.JSONC.parse(readFileSync(path, 'utf8')));
  } catch {
    // Absent or unreadable: Claude Code has its own say about that file.
    return null;
  }
}

const VARIABLE_TYPES: readonly string[] = ['string', 'number', 'boolean'];

/**
 * The variables Claude Code's settings give it: the user's own, over them the project's when there is
 * one, and over all of them those of a company.
 */
export function claudeSettingsVariables(env: ClaudeEnv, project?: string): Readonly<Record<string, string>> {
  const own = readClaudeSettings(join(claudeConfigDir(env, project ?? process.cwd()), 'settings.json'));
  const ofProject = project
    ? ['settings.json', 'settings.local.json'].map((name) => readClaudeSettings(join(project, '.claude', name)))
    : [];
  const variables = [own, ...ofProject, ...managedClaudeSettings(env)]
    .flatMap((settings) => Object.entries(asPlainRecord(settings?.['env']) ?? {}))
    .filter(([, value]) => VARIABLE_TYPES.includes(typeof value));
  return Object.fromEntries(variables.map(([name, value]) => [name, String(value)]));
}
