/**
 * The launch arguments and the settings of an account, as the Agent SDK takes them: what has an option
 * of its own goes there, because the SDK sets those itself, and everything else goes to `claude` as it is.
 */
import { readFileSync } from 'node:fs';
import type { Options, SdkPluginConfig, Settings } from '@anthropic-ai/claude-agent-sdk';
import { claudeOptions, type AutonomyLevel } from '@goodvibes/contracts';
import { expandHome } from '@goodvibes/driver-core';
import { asPlainRecord } from './approval-guard.ts';
import { readClaudeSettings } from './claude-settings.ts';

export interface ClaudeLaunch {
  readonly arguments: Readonly<Record<string, string | null>>;
  /** Options that have more than one value, with each value after the first. The SDK takes an option only once. */
  readonly again: readonly string[];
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

/** They take their values with commas between them too. */
const WITH_COMMAS = new Set(['allowedTools', 'allowed-tools', 'disallowedTools', 'disallowed-tools', 'tools', 'betas', 'setting-sources']);
/** They take a path, which no shell opens up here. */
const PATHS = new Set(['mcp-config', 'debug-file', 'system-prompt-file']);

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
  const again: string[] = [];
  const folders: string[] = [];
  const plugins: SdkPluginConfig[] = [];
  const fromFiles: string[] = [];
  const typed: string[] = [];
  let level: AutonomyLevel | undefined;
  let settings: ClaudeLaunch['settings'];
  let thinkingDisplay: ClaudeLaunch['thinkingDisplay'];
  for (const { name, values } of claudeOptions(words).options) {
    const value = values.at(-1);
    switch (name) {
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
        if (WITH_COMMAS.has(name)) {
          const known = rest[name];
          const all = known ? [known, ...values] : values;
          rest[name] = all.length === 0 ? null : all.join(',');
          break;
        }
        const [first = null, ...others] = PATHS.has(name) ? values.map((path) => expandHome(path)) : values;
        if (!Object.hasOwn(rest, name)) rest[name] = first;
        else again.push(first === null ? `--${name}` : `--${name}=${first}`);
        again.push(...others.map((other) => `--${name}=${other}`));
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
    again,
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
