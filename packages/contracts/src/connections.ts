/**
 * Connections: the proxies and model servers a person added, as the service and its clients see them.
 * Without zod, so the web app's first load stays small.
 */
import { keyHoldLine, keyHoldReason, type KeyHold } from './key-hold.ts';
import { isAtServerOf, keyIsForLine } from './server-address.ts';

/** The wire formats a connection can speak. */
export const CONNECTION_FORMATS = ['openai', 'anthropic', 'gemini'] as const;
export type ConnectionFormat = (typeof CONNECTION_FORMATS)[number];

export const CONNECTION_FORMAT_NAMES: Readonly<Record<ConnectionFormat, string>> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
};

export const MAX_CONNECTION_NAME_CHARS = 64;
export const MAX_CONNECTION_MODELS = 500;

/** Where the key of a connection comes from: kept by GoodVibes, a variable the file names, or it has none. */
export type ConnectionKey = 'stored' | 'variable' | 'missing' | 'none';

export interface Connection {
  /** What the names of its models begin with. An entry of the file that can't be used has a mark made of what it holds instead, `#…`. */
  readonly id: string;
  readonly name: string;
  readonly address: string;
  readonly format: ConnectionFormat;
  readonly key: ConnectionKey;
  /** The variable or stored name the file gives for the key. */
  readonly keyName?: string | undefined;
  readonly hold?: KeyHold | undefined;
  /** The names of models that were typed in, as the address takes them. */
  readonly models: readonly string[];
  /** How many of its models are in the model picker; missing while none is known. */
  readonly modelCount?: number | undefined;
  /** `running` while its server is asked, after it was saved. Then why its list of models could not be read. */
  readonly check?: 'running' | Pick<ConnectionCheck, 'problem' | 'needsKey'> | undefined;
  /** Why an entry written by hand can't be used. */
  readonly problem?: string | undefined;
}

export interface ConnectionList {
  readonly connections: readonly Connection[];
  /** Why `providers.json` can't be read. */
  readonly problem?: string | undefined;
}

/** What came out when the list of models of an address was read. */
export interface ConnectionCheck {
  /** The address as it has to be, with `/v1` where it is needed. */
  readonly address: string;
  readonly format: ConnectionFormat;
  /** The models in the list, as the address calls them. */
  readonly models: readonly string[];
  /** Why the list could not be read. */
  readonly problem?: string | undefined;
  /** It asks for a key, or refused the one it got. */
  readonly needsKey?: boolean | undefined;
}

export interface ConnectionInput {
  /** Missing for a new one. */
  readonly id?: string | undefined;
  readonly name: string;
  readonly address: string;
  /** Missing: whichever the address speaks. */
  readonly format?: ConnectionFormat | undefined;
  /** Missing: as it is. `null`: none. */
  readonly key?: string | null | undefined;
  readonly models?: readonly string[] | undefined;
}

export interface ConnectionTest {
  readonly works: boolean;
  /** What was found out, in a sentence. */
  readonly message: string;
}

const countLine = (count: number): string => (count === 1 ? 'It has 1 model.' : `It has ${count} models.`);

/** What a check found out, in a sentence or two. */
export function connectionCheckLine({ models, problem, needsKey }: Pick<ConnectionCheck, 'models' | 'problem' | 'needsKey'>, typed: readonly string[] = []): string {
  if (problem === undefined) return countLine(models.length);
  return needsKey || typed.length > 0 ? problem : `${problem} Type in the names of its models to use it.`;
}

/** What is known about the server and the models of a connection, for the place that shows it. Nothing when it was never asked. */
export function connectionStateLine({ check, models, modelCount, hold }: Connection): { readonly text: string; readonly isProblem: boolean } | undefined {
  const reason = hold && keyHoldReason(hold);
  if (reason) return { text: reason, isProblem: true };
  if (check === 'running') return { text: 'It is being checked…', isProblem: false };
  if (check?.problem !== undefined) return { text: connectionCheckLine({ ...check, models: [] }, models), isProblem: true };
  return modelCount ? { text: countLine(modelCount), isProblem: false } : undefined;
}

/** Names typed in a field, one per line or with commas between them. */
export function typedModels(text: string): readonly string[] {
  return [...new Set(text.split(/[\n,]/).map((name) => name.trim()).filter(Boolean))];
}

/** The name of a connection that was given none: where it is. */
export function connectionNameOf(address: string): string {
  const [, host] = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#\s]+)/i.exec(address.trim()) ?? [];
  return (host ?? '').slice(0, MAX_CONNECTION_NAME_CHARS);
}

/** In the settings opened from a chat: the connection that has its model was removed, or is only on another computer. */
export const modelFromNowhere = (provider: string): string =>
  `The model of this chat belongs to "${provider}", which is not set up here. Add it as a connection, or choose another model in the chat.`;

/** What is known about the key of a connection, in a few words. */
export function connectionKeyLine({ hold, ...key }: Pick<Connection, 'key' | 'keyName' | 'hold'>): string {
  return hold ? `${keyLine(key)}, ${keyHoldLine(hold)}` : keyLine(key);
}

function keyLine({ key, keyName }: Pick<Connection, 'key' | 'keyName'>): string {
  switch (key) {
    case 'stored': return 'key stored';
    case 'variable': return `key from ${keyName ?? 'a variable'}`;
    case 'missing': return `no key: ${keyName ?? 'its variable'} is not set`;
    case 'none': return 'no key';
  }
}

/** Whether it has a key that goes to an address, which may be another one than its own. */
export function hasKeyFor({ key, address }: Pick<Connection, 'key' | 'address'>, typed: string): boolean {
  return (key === 'stored' || key === 'variable') && isAtServerOf(typed, address);
}

/** What became of its key when its address was changed and no other one was given. */
export function keyLeftLine(before: Connection | undefined, now: Connection): string | undefined {
  if (!before || now.key === 'stored' || now.key === 'variable' || !hasKeyFor(before, before.address)) return undefined;
  return keyIsForLine(before.address);
}

/** What is wrong with a name. */
export function connectionNameProblem(name: string): string | undefined {
  const typed = name.trim();
  if (!typed) return 'Type a name.';
  return typed.length > MAX_CONNECTION_NAME_CHARS ? `A name has at most ${MAX_CONNECTION_NAME_CHARS} characters.` : undefined;
}
