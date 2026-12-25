/**
 * What the user sets for an account of an outside program: one description of the fields for the service,
 * the web app, the phone and the terminal app, and what may be written into them.
 * Without zod, like the rest of what the web app takes from `programs.ts`.
 */
import {
  FIRST_ACCOUNT,
  MAX_ACCOUNT_NAME_CHARS,
  sameProgram,
  type AccountRef,
  type ProgramAccountSettings,
} from './program-accounts.ts';
import { PROGRAM_NAMES, type DriverId } from './programs.ts';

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
  readonly kind: 'text' | 'long' | 'secret' | 'switch' | 'choice';
  readonly label: string;
  readonly help?: string | undefined;
  readonly example?: string | undefined;
  /** The first one stands for an empty field. */
  readonly choices?: readonly AccountFieldChoice[] | undefined;
  /** What an empty switch is at. */
  readonly isOnWhenEmpty?: boolean | undefined;
  readonly showWhen?: { readonly field: string; readonly is: readonly string[] } | undefined;
  /** Only for the first account, or only for the others. */
  readonly only?: 'first' | 'others' | undefined;
}

export const PATH_FIELD = 'path';
export const SHARE_FIELD = 'share';
export const HOME_FIELD = 'home';
export const ARGUMENTS_FIELD = 'arguments';
export const COMPACT_FIELD = 'compactAt';
export const ADDRESS_FIELD = 'address';
export const PASSWORD_FIELD = 'password';
export const METHOD_FIELD = 'method';
export const KEY_FIELD = 'apiKey';
export const PROJECT_FIELD = 'project';
export const LOCATION_FIELD = 'location';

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
      id: SHARE_FIELD,
      kind: 'switch',
      label: 'Share conversations and settings with my first Codex',
      help: 'Both accounts see the same conversations, settings and skills. Only the sign-in is separate; after a change here it is needed again.',
      isOnWhenEmpty: true,
      only: 'others',
    },
    {
      id: HOME_FIELD,
      kind: 'text',
      label: 'Codex folder (CODEX_HOME)',
      help: 'Empty: ~/.codex for your first Codex, and a folder of its own for every other account.',
      example: '~/.codex',
      showWhen: { field: SHARE_FIELD, is: ['off'] },
    },
    { ...LAUNCH_ARGUMENTS, example: '--enable web_search' },
  ],
  'claude-code': [
    pathField('claude'),
    {
      id: HOME_FIELD,
      kind: 'text',
      label: 'Claude Code folder (CLAUDE_CONFIG_DIR)',
      help: 'Empty: ~/.claude for your first Claude Code, and a folder of its own for every other account. Accounts with the same folder share sign-in and conversations.',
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
      help: 'Changing the address to another server removes it.',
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
        { value: 'oauth-personal', label: 'Google account' },
        { value: 'oauth-business', label: 'Google account for work' },
        { value: 'gemini-api-key', label: 'Gemini API key' },
        { value: 'agent-platform', label: 'Agent platform (Google Cloud)' },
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

/** The fields an account of the program has, whether or not they are shown with its present values. */
export function accountFields(account: Pick<AccountRef, 'driverId' | 'id'>): readonly AccountField[] {
  const only = account.id === FIRST_ACCOUNT ? 'others' : 'first';
  return (FIELDS[account.driverId] ?? []).filter((field) => field.only !== only);
}

/** Those that count with the values given. */
export function shownFields(
  account: Pick<AccountRef, 'driverId' | 'id'>,
  values: Readonly<Record<string, string | undefined>>,
): readonly AccountField[] {
  const fields = accountFields(account);
  return fields.filter(({ showWhen }) => {
    const other = showWhen && fields.find(({ id }) => id === showWhen.field);
    return !showWhen || !other || showWhen.is.includes(fieldValue(other, values));
  });
}

/** What a field is at, also when nothing was set. */
export function fieldValue(field: AccountField, values: Readonly<Record<string, string | undefined>>): string {
  const value = values[field.id] ?? '';
  return field.kind === 'switch' && value === '' ? (field.isOnWhenEmpty ? 'on' : 'off') : value;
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

/** Claude Code takes the arguments as pairs of a name and a value, so only the long form can be passed on. */
function claudeArgumentsProblem(words: readonly string[]): string | undefined {
  const wrong = words.find((word, at) => (at === 0 && !/^--[^-=]/.test(word)) || /^-[A-Za-z]$/.test(word));
  if (wrong !== undefined) return `Write options in their long form, like --add-dir, instead of ${wrong}.`;
  for (const [at, word] of words.entries()) {
    if (!word.startsWith('--')) continue;
    const [name = '', value] = word.slice(2).split(/=(.*)/s);
    if (CLAUDE_TAKEN_FLAGS.has(name)) return `GoodVibes sets --${name} itself. Take it out.`;
    const mode = value ?? words[at + 1] ?? '';
    if (name === 'permission-mode' && !CLAUDE_MODES.has(mode)) return `--permission-mode takes one of ${[...CLAUDE_MODES].join(', ')}.`;
  }
  return undefined;
}

/** Why a field cannot be saved like this. */
export function fieldProblem(driverId: DriverId, field: AccountField, value: string): string | undefined {
  const text = value.trim();
  if (!text) return undefined;
  if (value.length > MAX_ACCOUNT_VALUE_CHARS) return 'That is too long.';
  if (value.includes('\0')) return 'That cannot be used here.';
  if (field.kind === 'choice') return field.choices?.some((choice) => choice.value === value) ? undefined : 'Choose one of the list.';
  if (field.kind === 'switch') return value === 'on' || value === 'off' ? undefined : 'It can only be on or off.';
  if (field.id === PATH_FIELD || field.id === HOME_FIELD) {
    return isWholePath(text) ? undefined : 'Write the whole path, beginning with / or ~.';
  }
  if (field.id === ARGUMENTS_FIELD && driverId !== 'acp') {
    const { arguments: words, problem } = splitArguments(value);
    return problem ?? (driverId === 'claude-code' ? claudeArgumentsProblem(words) : undefined);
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

export function accountColorProblem(color: string): string | undefined {
  return /^#[0-9a-f]{6}$/i.test(color) ? undefined : 'Write the colour as #rrggbb.';
}

export function accountNameProblem(account: AccountRef, name: string, others: readonly Pick<ProgramAccountSettings, 'driverId' | 'acpAgentId' | 'id' | 'name'>[]): string | undefined {
  const wanted = name.trim();
  if (!wanted) return 'Give the account a name.';
  if (wanted.length > MAX_ACCOUNT_NAME_CHARS) return 'That name is too long.';
  const same = (other: string): boolean => other.trim().toLowerCase() === wanted.toLowerCase();
  if (account.id !== FIRST_ACCOUNT && same(PROGRAM_NAMES[account.driverId])) return 'That is the name of the program. Choose another one.';
  const isTaken = others.some((other) => sameProgram(other, account) && other.id !== account.id && same(other.name));
  return isTaken ? 'Another account of the program has that name.' : undefined;
}
