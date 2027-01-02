/**
 * What the user sets for the account of an outside program: one description of the fields for the service,
 * the web app, the phone and the terminal app, and what may be written into them.
 * Without zod, like the rest of what the web app takes from `programs.ts`.
 */
import { MAX_ACCOUNT_NAME_CHARS } from './program-accounts.ts';
import type { DriverId } from './programs.ts';

export const MAX_ACCOUNT_VALUE_CHARS = 16_384;

/** Automatic shortening of a Claude Code conversation is possible between these. */
export const MIN_COMPACT_TOKENS = 100_000;
export const MAX_COMPACT_TOKENS = 1_000_000;

export interface AccountFieldChoice {
  readonly value: string;
  readonly label: string;
}

export interface AccountField {
  readonly id: string;
  readonly kind: 'text' | 'long' | 'secret' | 'choice';
  readonly label: string;
  readonly help?: string | undefined;
  readonly example?: string | undefined;
  /** The first one stands for an empty field. */
  readonly choices?: readonly AccountFieldChoice[] | undefined;
  readonly showWhen?: { readonly field: string; readonly is: readonly string[] } | undefined;
}

export const PATH_FIELD = 'path';
export const HOME_FIELD = 'home';
export const ARGUMENTS_FIELD = 'arguments';
export const COMPACT_FIELD = 'compactAt';
export const ADDRESS_FIELD = 'address';
export const PASSWORD_FIELD = 'password';
export const METHOD_FIELD = 'method';
export const KEY_FIELD = 'apiKey';
export const PROJECT_FIELD = 'project';
export const LOCATION_FIELD = 'location';

/** The ways to sign in to Antigravity, by its own names for them, and what each is called in every list. */
export const ANTIGRAVITY_METHOD_LABELS = {
  'oauth-personal': 'Google account',
  'oauth-business': 'Google account for work (Gemini Enterprise)',
  'gemini-api-key': 'Gemini API key',
  'agent-platform': 'Agent Platform (Google Cloud)',
} as const;

function pathField(command: string, or = ''): AccountField {
  return {
    id: PATH_FIELD,
    kind: 'text',
    label: 'Path of the program',
    help: `Empty: ${command} from your PATH${or}.`,
    example: `/usr/local/bin/${command}`,
  };
}

const LAUNCH_ARGUMENTS: AccountField = {
  id: ARGUMENTS_FIELD,
  kind: 'text',
  label: 'Launch arguments',
  help: 'Added to the command. Quotes hold words with blanks together.',
};

const FIELDS: Readonly<Partial<Record<DriverId, readonly AccountField[]>>> = {
  codex: [
    pathField('codex'),
    {
      id: HOME_FIELD,
      kind: 'text',
      label: 'Codex folder (CODEX_HOME)',
      help: 'Where Codex keeps its sign-in, conversations and settings. Empty: ~/.codex.',
      example: '~/.codex',
    },
    { ...LAUNCH_ARGUMENTS, example: '--enable web_search' },
  ],
  'claude-code': [
    pathField('claude'),
    {
      id: HOME_FIELD,
      kind: 'text',
      label: 'Claude Code folder (CLAUDE_CONFIG_DIR)',
      help: 'Where Claude Code keeps its sign-in, conversations and settings. Empty: ~/.claude.',
      example: '~/.claude',
    },
    {
      id: COMPACT_FIELD,
      kind: 'text',
      label: 'Shorten conversations at (tokens)',
      help: 'From 100000 to 1000000. Claude Code begins about 33000 tokens earlier. Empty: as in Claude Code\'s own settings.',
      example: '400000',
    },
    { ...LAUNCH_ARGUMENTS, example: '--add-dir "~/other project"' },
  ],
  opencode: [
    pathField('opencode'),
    {
      id: ADDRESS_FIELD,
      kind: 'text',
      label: 'Address of a running server',
      help: 'Empty: GoodVibes starts a server of its own.',
      example: 'http://127.0.0.1:4096',
    },
    {
      id: PASSWORD_FIELD,
      kind: 'secret',
      label: 'Password of the server',
      help: 'It stays stored when you change the address, and is sent to the server at the new one.',
    },
  ],
  muse: [pathField('muse')],
  antigravity: [
    pathField('agy', ', then the copy GoodVibes installed'),
    {
      id: METHOD_FIELD,
      kind: 'choice',
      label: 'Sign-in method',
      choices: [
        { value: '', label: 'The one last used to sign in' },
        ...Object.entries(ANTIGRAVITY_METHOD_LABELS).map(([value, label]) => ({ value, label })),
      ],
    },
    {
      id: KEY_FIELD,
      kind: 'secret',
      label: 'API key',
      showWhen: { field: METHOD_FIELD, is: ['gemini-api-key', 'agent-platform'] },
    },
    {
      id: PROJECT_FIELD,
      kind: 'text',
      label: 'Google Cloud project',
      showWhen: { field: METHOD_FIELD, is: ['oauth-business', 'agent-platform'] },
    },
    {
      id: LOCATION_FIELD,
      kind: 'text',
      label: 'Google Cloud location',
      example: 'global',
      showWhen: { field: METHOD_FIELD, is: ['oauth-business', 'agent-platform'] },
    },
  ],
  acp: [
    {
      id: PATH_FIELD,
      kind: 'text',
      label: 'Path of the program',
      help: 'Empty: the command the agent was added with.',
    },
    {
      id: ARGUMENTS_FIELD,
      kind: 'long',
      label: 'Arguments, one per line',
      help: 'Passed on exactly as written. Empty: the arguments the agent was added with.',
    },
    {
      id: METHOD_FIELD,
      kind: 'text',
      label: 'Sign-in method to use first',
      help: 'The id of one of the ways the agent offers. Empty: the agent\'s first.',
    },
  ],
};

/** The fields the account of a program has, whether or not they are shown with its present values. */
export function accountFields(driverId: DriverId): readonly AccountField[] {
  return FIELDS[driverId] ?? [];
}

/** Those that count with the values given. */
export function shownFields(driverId: DriverId, values: Readonly<Record<string, string | undefined>>): readonly AccountField[] {
  return accountFields(driverId).filter(({ showWhen }) => !showWhen || showWhen.is.includes(values[showWhen.field] ?? ''));
}

// --- What a value may be -----------------------------------------------------------------------------

/**
 * Launch arguments as a shell splits them: quotes hold together, a backslash protects a blank, a quote or
 * another backslash. Nothing else means anything, so a Windows path stays whole.
 */
export function splitArguments(text: string): { readonly arguments: readonly string[]; readonly problem?: string | undefined } {
  const all: string[] = [];
  let current: string | undefined;
  let quote: '"' | "'" | undefined;
  for (let at = 0; at < text.length; at += 1) {
    const char = text.charAt(at);
    const next = text.charAt(at + 1);
    if (char === '\\' && quote !== "'" && (quote ? next === quote || next === '\\' : /[\s"'\\]/.test(next))) {
      current = (current ?? '') + next;
      at += 1;
    } else if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current ??= '';
    } else if (/\s/.test(char)) {
      if (current !== undefined) all.push(current);
      current = undefined;
    } else {
      current = (current ?? '') + char;
    }
  }
  if (current !== undefined) all.push(current);
  return { arguments: all, ...(quote ? { problem: `A ${quote === '"' ? 'double' : 'single'} quote is not closed.` } : {}) };
}

/** GoodVibes talks to `claude` through these itself. */
const CLAUDE_TAKEN_FLAGS = new Set([
  'print',
  'input-format',
  'output-format',
  'include-partial-messages',
  'permission-prompt-tool',
  'resume',
  'continue',
  'session-id',
  'fork-session',
]);
const CLAUDE_MODES = new Set(['default', 'manual', 'plan', 'acceptEdits', 'auto', 'bypassPermissions']);

/** Several values can follow these. */
const CLAUDE_LISTS = new Set([
  'allowedTools',
  'allowed-tools',
  'disallowedTools',
  'disallowed-tools',
  'tools',
  'betas',
  'setting-sources',
  'add-dir',
  'mcp-config',
  'file',
  'channels',
  'dangerously-load-development-channels',
]);
/** What follows is always their value, also when it begins with a dash. */
const CLAUDE_WITH_VALUE = new Set(['append-system-prompt', 'append-system-prompt-file', 'settings', 'plugin-dir', 'permission-mode', 'thinking-display']);
/** No value follows these. */
const CLAUDE_SWITCHES = new Set([
  'allow-dangerously-skip-permissions',
  'chrome',
  'dangerously-skip-permissions',
  'disable-slash-commands',
  'ide',
  'no-chrome',
  'no-session-persistence',
  'strict-mcp-config',
  'verbose',
]);

export interface ClaudeOption {
  readonly name: string;
  readonly values: readonly string[];
}

/** The options of a line for `claude` in the order in which they were written, and the words that belong to none of them. */
export function claudeOptions(words: readonly string[]): { readonly options: readonly ClaudeOption[]; readonly stray: readonly string[] } {
  const options: { name: string; values: string[] }[] = [];
  const stray: string[] = [];
  let takesMore = false;
  for (const word of words) {
    const last = options.at(-1);
    const waits = last !== undefined && last.values.length === 0;
    if (word.startsWith('--') && word.length > 2 && !(waits && CLAUDE_WITH_VALUE.has(last.name))) {
      const at = word.indexOf('=');
      const name = word.slice(2, at < 0 ? undefined : at);
      options.push({ name, values: at < 0 ? [] : [word.slice(at + 1)] });
      takesMore = at < 0 && !CLAUDE_SWITCHES.has(name);
    } else if (last && takesMore && (waits || CLAUDE_LISTS.has(last.name))) {
      last.values.push(word);
    } else {
      stray.push(word);
    }
  }
  return { options, stray };
}

/** Claude Code takes the arguments as pairs of a name and a value, so only the long form can be passed on. */
function claudeArgumentsProblem(words: readonly string[], isSaved: boolean): string | undefined {
  const wrong = words.find((word, at) => (at === 0 && !/^--[^-=]/.test(word)) || /^-[A-Za-z]$/.test(word));
  if (wrong !== undefined) return `Write options in their long form, like --add-dir, instead of ${wrong}.`;
  const { options, stray } = claudeOptions(words);
  for (const { name, values } of options) {
    if (CLAUDE_TAKEN_FLAGS.has(name)) return `GoodVibes sets --${name} itself. Take it out.`;
    if (name === 'permission-mode' && !CLAUDE_MODES.has(values[0] ?? '')) return `--permission-mode takes one of ${[...CLAUDE_MODES].join(', ')}.`;
  }
  const [word] = stray;
  return word === undefined || isSaved ? undefined : `"${word}" belongs to no option. Take it out, or write its option in front of it again.`;
}

/** Why a field cannot be saved like this. `isSaved`: it is already, and the account goes on with all that can be used of it. */
export function fieldProblem(driverId: DriverId, field: AccountField, value: string, isSaved = false): string | undefined {
  const text = value.trim();
  if (!text) return undefined;
  if (value.length > MAX_ACCOUNT_VALUE_CHARS) return 'That is too long.';
  if (value.includes('\0')) return 'That cannot be used here.';
  if (field.kind === 'choice') return field.choices?.some((choice) => choice.value === value) ? undefined : 'Choose one of the list.';
  if (field.id === PATH_FIELD || field.id === HOME_FIELD) {
    return isWholePath(text) ? undefined : 'Write the whole path, beginning with / or ~.';
  }
  if (field.id === ARGUMENTS_FIELD && driverId !== 'acp') {
    const { arguments: words, problem } = splitArguments(value);
    return problem ?? (driverId === 'claude-code' ? claudeArgumentsProblem(words, isSaved) : undefined);
  }
  if (field.id === COMPACT_FIELD) {
    const tokens = Number(text);
    return /^\d+$/.test(text) && tokens >= MIN_COMPACT_TOKENS && tokens <= MAX_COMPACT_TOKENS
      ? undefined
      : `Write a number from ${MIN_COMPACT_TOKENS} to ${MAX_COMPACT_TOKENS}.`;
  }
  if (field.id === ADDRESS_FIELD) {
    if (!URL.canParse(text)) return 'Write the address with http:// in front.';
    const { protocol, username, password } = new URL(text);
    if (protocol !== 'http:' && protocol !== 'https:') return 'Write the address with http:// in front.';
    return username || password ? 'Write the password into its own field.' : undefined;
  }
  return undefined;
}

function isWholePath(path: string): boolean {
  return /^(?:~(?:$|[\\/])|\/|[A-Za-z]:[\\/]|\\\\)/.test(path);
}

export function variableNameProblem(name: string): string | undefined {
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)
    ? undefined
    : 'A name begins with a letter or _, followed by letters, digits and _.';
}

export function accountNameProblem(name: string): string | undefined {
  const wanted = name.trim();
  if (!wanted) return 'Give the account a name.';
  return wanted.length > MAX_ACCOUNT_NAME_CHARS ? 'That name is too long.' : undefined;
}
