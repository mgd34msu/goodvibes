/**
 * The launch arguments and the settings of an account, as the Agent SDK takes them: what has an option
 * of its own goes there, because the SDK sets those itself, and everything else goes to `claude` as it is.
 */
import { readFileSync } from 'node:fs';
import type { Options, SdkPluginConfig, Settings } from '@anthropic-ai/claude-agent-sdk';
import type { AutonomyLevel } from '@goodvibes/contracts';
import { expandHome } from '@goodvibes/driver-core';
import { asPlainRecord } from './approval-guard.ts';
import { readClaudeSettings } from './claude-settings.ts';

export interface ClaudeLaunch {
  readonly arguments: Readonly<Record<string, string | null>>;
  readonly folders: readonly string[];
  readonly plugins: readonly SdkPluginConfig[];
  /** Goes before the level of the conversation. */
  readonly level?: AutonomyLevel | undefined;
  /** In front of what GoodVibes appends to Claude's instructions. */
  readonly appendPrompt?: string | undefined;
  /** A text when Claude Code itself has to say what is wrong with it. */
  readonly settings?: Readonly<Record<string, unknown>> | string | undefined;
  readonly thinkingDisplay?: 'summarized' | 'omitted' | undefined;
}

const LEVEL_OF_MODE: Readonly<Record<string, AutonomyLevel>> = {
  plan: 'off',
  default: 'low',
  manual: 'low',
  acceptEdits: 'medium',
  auto: 'high',
  bypassPermissions: 'max',
};

/** They take several values, or one with commas. */
const LISTS = new Set(['allowedTools', 'allowed-tools', 'disallowedTools', 'disallowed-tools', 'tools', 'betas', 'setting-sources', 'add-dir']);
/** What follows is always their value, also when it begins with a dash. */
const WITH_VALUE = new Set(['append-system-prompt', 'append-system-prompt-file', 'settings', 'plugin-dir', 'permission-mode', 'thinking-display']);

/** Every flag with its values, in the order in which they were written. */
function flagsOf(words: readonly string[]): readonly { readonly flag: string; readonly values: readonly string[] }[] {
  const flags: { flag: string; values: string[] }[] = [];
  let takesMore = false;
  for (const word of words) {
    const last = flags.at(-1);
    const waits = last !== undefined && last.values.length === 0;
    if (word.startsWith('--') && word.length > 2 && !(waits && WITH_VALUE.has(last.flag))) {
      const at = word.indexOf('=');
      flags.push(at < 0 ? { flag: word.slice(2), values: [] } : { flag: word.slice(2, at), values: [word.slice(at + 1)] });
      takesMore = at < 0;
    } else if (last && takesMore && (waits || LISTS.has(last.flag))) {
      last.values.push(word);
    }
  }
  return flags;
}

function readPromptFile(path: string): string {
  try {
    return readFileSync(expandHome(path), 'utf8').replace(/\r?\n$/, '');
  } catch {
    throw new Error(`The file ${path} from the launch arguments of this account cannot be read.`);
  }
}

function settingsFrom(value: string): Readonly<Record<string, unknown>> | string {
  if (!value.trim().startsWith('{')) return readClaudeSettings(expandHome(value.trim())) ?? value;
  try {
    return asPlainRecord(JSON.parse(value)) ?? value;
  } catch {
    return value;
  }
}

/** `compactAt`: at how many tokens Claude Code shall shorten a conversation, as the account has it. */
export function claudeLaunch(words: readonly string[], compactAt: number | undefined): ClaudeLaunch {
  const rest: Record<string, string | null> = {};
  const folders: string[] = [];
  const plugins: SdkPluginConfig[] = [];
  const fromFiles: string[] = [];
  const typed: string[] = [];
  let level: AutonomyLevel | undefined;
  let settings: ClaudeLaunch['settings'];
  let thinkingDisplay: ClaudeLaunch['thinkingDisplay'];
  for (const { flag, values } of flagsOf(words)) {
    const value = values.at(-1);
    switch (flag) {
      case 'add-dir':
        folders.push(...values.map((folder) => expandHome(folder)));
        break;
      case 'plugin-dir':
        plugins.push(...values.map((path): SdkPluginConfig => ({ type: 'local', path: expandHome(path) })));
        break;
      case 'permission-mode':
        level = (value === undefined ? undefined : LEVEL_OF_MODE[value]) ?? level;
        break;
      case 'dangerously-skip-permissions':
        level = 'max';
        break;
      case 'append-system-prompt':
        if (value !== undefined) typed.push(value);
        break;
      case 'append-system-prompt-file':
        if (value !== undefined) fromFiles.push(readPromptFile(value));
        break;
      case 'settings':
        if (value !== undefined) settings = settingsFrom(value);
        break;
      case 'thinking-display':
        thinkingDisplay = value === 'omitted' ? 'omitted' : 'summarized';
        break;
      default: {
        const known = rest[flag];
        const all = LISTS.has(flag) && known ? [known, ...values] : values;
        rest[flag] = all.length === 0 ? null : LISTS.has(flag) ? all.join(',') : value ?? null;
      }
    }
  }
  if (compactAt !== undefined && typeof settings !== 'string') {
    settings = {
      ...settings,
      autoCompactWindow: compactAt,
      // The variable counts before the setting, so an inherited one has to be replaced too.
      env: { ...asPlainRecord(settings?.['env']), CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compactAt) },
    };
  }
  const appendPrompt = [...fromFiles, ...typed].join('\n\n');
  return {
    arguments: rest,
    folders,
    plugins,
    ...(level === undefined ? {} : { level }),
    ...(appendPrompt ? { appendPrompt } : {}),
    ...(settings === undefined ? {} : { settings }),
    ...(thinkingDisplay === undefined ? {} : { thinkingDisplay }),
  };
}

/** What an account adds to the options of a conversation. */
export function withLaunch(options: Options, launch: ClaudeLaunch): Options {
  const { settings } = launch;
  const own = typeof options.settings === 'object' ? options.settings : {};
  const denied = typeof settings === 'object' && Array.isArray(settings['deniedMcpServers']) ? settings['deniedMcpServers'] : [];
  return {
    ...options,
    ...(settings === undefined ? {} : {
      settings: typeof settings === 'string'
        ? settings
        : Object.assign<Settings, Record<string, unknown>, Settings, Settings>(
          {},
          settings,
          own,
          own.deniedMcpServers ? { deniedMcpServers: [...denied, ...own.deniedMcpServers] } : {},
        ),
    }),
    ...(options.thinking?.type === 'adaptive' && launch.thinkingDisplay
      ? { thinking: { type: 'adaptive', display: launch.thinkingDisplay } }
      : {}),
    ...(launch.plugins.length > 0 ? { plugins: [...launch.plugins] } : {}),
    ...(Object.keys(launch.arguments).length > 0 ? { extraArgs: { ...launch.arguments } } : {}),
    additionalDirectories: [...options.additionalDirectories ?? [], ...launch.folders],
  };
}
