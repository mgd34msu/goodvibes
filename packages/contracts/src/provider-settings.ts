/**
 * What a provider needs beside its key, such as the project or the region it is used in, as the service and its clients
 * see it. Without zod, so the web app's first load stays small.
 */
import { keyHoldLine, type KeyHold } from './key-availability.ts';
import { typedSecret } from './pasted-secret.ts';
import { keyInEnvironmentNote, type KeyPlace } from './stored-credentials.ts';

export interface ProviderSetting {
  /** The name it is stored under. */
  readonly key: string;
  readonly label: string;
  readonly help?: string | undefined;
  /** What counts now. Missing as long as nothing names one. */
  readonly value?: string | undefined;
  /** Where that comes from: typed in, out of the sign-in on this computer, what is used without one, or a variable. */
  readonly from?: 'entered' | 'sign-in' | 'usual' | { readonly variable: string } | undefined;
  /** Why it can't be that one, in a sentence. */
  readonly problem?: string | undefined;
}

/** What signs in at such a provider now: a key, or the sign-in on this computer. Missing when there is neither. */
export type ProviderAccess = 'key' | 'sign-in';

/** Which key a provider is used with, for its row. */
export const keyPlaceLine = ({ name, isVariable }: KeyPlace): string =>
  `${name}, ${isVariable ? 'from where GoodVibes was started' : 'stored in GoodVibes'}`;

/** What the list of providers says of the key of one. */
export interface ProviderStanding {
  readonly keyPlace?: KeyPlace | undefined;
  readonly hold?: KeyHold | undefined;
}

export const providerStandingLine = ({ keyPlace, hold }: ProviderStanding): string => {
  const held = hold && ('problem' in hold ? `${keyHoldLine(hold)}: ${hold.problem}` : keyHoldLine(hold));
  return [keyPlace && keyPlaceLine(keyPlace), held].filter(Boolean).join(', ');
};

/** What to say beside the field for its key, which is stored under `name`. */
export function providerKeyLine({ access, keyPlace }: {
  readonly access?: ProviderAccess | undefined;
  readonly keyPlace?: KeyPlace | undefined;
}, name: string): string {
  if (keyPlace?.isVariable) {
    return keyPlace.name === name
      ? keyInEnvironmentNote(name)
      : `${keyPlace.name} from where GoodVibes was started is used. A key you enter here is used instead.`;
  }
  if (keyPlace || access === 'key') return 'There is a key. Leave this empty to keep it.';
  return access === 'sign-in' ? 'The sign-in on this computer is used. Leave this empty to keep it.' : 'Still missing. It is stored encrypted.';
}

/** What alone keeps a provider that has a key or a sign-in from being used. */
export function onlyMissing({ settings = [], access }: {
  readonly settings?: readonly ProviderSetting[] | undefined;
  readonly access?: ProviderAccess | undefined;
}): string | undefined {
  if (!access) return undefined;
  const missing = settings.find(({ value }) => value === undefined);
  if (missing) return `${missing.label} is missing`;
  const wrong = settings.find(({ problem }) => problem !== undefined);
  return wrong && `${wrong.label} is not right`;
}

/** What was typed in for it, for the field in which it is changed. */
export const enteredValue = ({ value, from }: ProviderSetting): string => (from === 'entered' ? value ?? '' : '');

/** Which one is used and why, in one line. */
export function providerSettingLine({ key, value, from, problem }: ProviderSetting): string {
  if (value === undefined) return 'Still missing.';
  if (typeof from === 'object') {
    const used = problem
      ? `${problem} It comes from ${from.variable} where GoodVibes was started.`
      : `Used now: ${value}, from ${from.variable} where GoodVibes was started.`;
    return from.variable === key ? `${used} What you enter here counts once GoodVibes is started without it.` : used;
  }
  if (problem) return problem;
  switch (from) {
    case 'sign-in': return `Used now: ${value}, from the sign-in on this computer.`;
    case 'usual': return `Used now: ${value}, because none is entered.`;
    default: return `Used now: ${value}, as entered here.`;
  }
}

/** What was saved of it, for the notice after that. */
export const savedAccess = (name: string, key: string, saved: Readonly<Record<string, unknown>>): string =>
  `Saved ${Object.hasOwn(saved, key) ? 'the key for' : 'the settings of'} ${name}`;

/**
 * What to store of the form for a provider: the key if one was typed, and each setting that was changed. null takes out
 * one that was emptied.
 */
export function changedAccess(key: string, settings: readonly ProviderSetting[], typed: Readonly<Record<string, string>>): Record<string, string | null> {
  const typedKey = typedSecret(typed[key] ?? '');
  return {
    ...(typedKey ? { [key]: typedKey } : {}),
    ...Object.fromEntries(settings.flatMap((setting) => {
      const text = typed[setting.key]?.trim();
      return text === undefined || text === enteredValue(setting) ? [] : [[setting.key, text || null]];
    })),
  };
}
