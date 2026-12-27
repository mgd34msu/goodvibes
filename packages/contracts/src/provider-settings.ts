/**
 * What a provider needs beside its key, such as the project or the region it is used in, as the service and its clients
 * see it. Without zod, so the web app's first load stays small.
 */
import { typedSecret } from './pasted-secret.ts';

export interface ProviderSetting {
  /** The name it is stored under. */
  readonly key: string;
  readonly label: string;
  readonly help?: string | undefined;
  /** What counts now. Missing as long as nothing names one. */
  readonly value?: string | undefined;
  /** Where that comes from: typed in, out of the sign-in on this computer, what is used without one, or a variable. */
  readonly from?: 'entered' | 'sign-in' | 'usual' | { readonly variable: string } | undefined;
}

/** What signs in at such a provider now: a key, or the sign-in on this computer. Missing when there is neither. */
export type ProviderAccess = 'key' | 'sign-in';

/** What to say beside the field for its key. */
export function providerKeyLine(access: ProviderAccess | undefined): string {
  switch (access) {
    case 'key': return 'There is a key. Leave this empty to keep it.';
    case 'sign-in': return 'The sign-in on this computer is used. Leave this empty to keep it.';
    default: return 'Still missing. It is stored encrypted.';
  }
}

/** What alone keeps a provider that has a key or a sign-in from being used. */
export function onlyMissing({ settings = [], access }: {
  readonly settings?: readonly ProviderSetting[] | undefined;
  readonly access?: ProviderAccess | undefined;
}): string | undefined {
  const missing = access && settings.find(({ value }) => value === undefined);
  return missing && `${missing.label} is missing`;
}

/** What was typed in for it, for the field in which it is changed. */
export const enteredValue = ({ value, from }: ProviderSetting): string => (from === 'entered' ? value ?? '' : '');

/** Which one is used and why, in one line. */
export function providerSettingLine({ value, from }: ProviderSetting): string {
  if (value === undefined) return 'Still missing.';
  if (typeof from === 'object') return `Used now: ${value}, from ${from.variable} where GoodVibes was started.`;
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
