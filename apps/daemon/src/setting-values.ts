/** What a setting can hold, so that a value it does not understand is refused instead of being kept without any effect. */
import type { z } from 'zod';
import { speechLanguage } from '@goodvibes/contracts';

export interface SettingKind {
  /** What comes after "must be". */
  readonly expects: string;
  /** The value as it is kept, or undefined when the setting does not understand it. */
  readonly read: (value: unknown) => unknown;
}

const WORDS_FOR_SWITCHES: Readonly<Record<string, boolean>> = { true: true, on: true, yes: true, false: false, off: false, no: false };

const isEmpty = (value: unknown): boolean => typeof value === 'string' && !value.trim();

export const SWITCH: SettingKind = {
  expects: 'true or false (on or off)',
  read: (value) => (typeof value === 'string' ? WORDS_FOR_SWITCHES[value.trim().toLowerCase()] : typeof value === 'boolean' ? value : undefined),
};

/** A name of digits alone comes as a number. */
export const TEXT: SettingKind = {
  expects: 'text',
  read: (value) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined),
};

export const LANGUAGE: SettingKind = {
  expects: 'a language, such as en-US',
  read: (value) => (isEmpty(value) ? '' : speechLanguage(value) && value),
};

/** Empty, it is as it was before anything was chosen. */
export function oneOf(choices: readonly string[]): SettingKind {
  return {
    expects: `one of ${choices.join(', ')}`,
    read: (value) => (isEmpty(value) ? null : choices.find((choice) => typeof value === 'string' && choice === value.trim())),
  };
}

/** More than 0, unless `least` says otherwise. Empty, it is as it was before anything was chosen. `sign` may stand behind the number. */
export function numberOf(expects: string, { least = Number.MIN_VALUE, most = Number.MAX_SAFE_INTEGER, isWhole = false, sign = '' } = {}): SettingKind {
  return {
    expects,
    read: (value) => {
      if (isEmpty(value)) return null;
      const typed = typeof value === 'string' ? value.trim() : value;
      const asked = typeof typed === 'string' ? Number(sign && typed.endsWith(sign) ? typed.slice(0, -sign.length) : typed) : typed;
      return typeof asked === 'number' && asked >= least && asked <= most && (!isWhole || Number.isInteger(asked)) ? asked : undefined;
    },
  };
}

/** A text is a list too, with commas between its entries. */
export function listOf(others: SettingKind): SettingKind {
  return {
    ...others,
    read: (value) => (typeof value === 'string' ? value.split(',').map((entry) => entry.trim()).filter(Boolean) : others.read(value)),
  };
}

export const LIST: SettingKind = listOf({
  expects: 'a list, such as ["the first", "the second"]',
  read: (value) => (Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : undefined),
});

export function shapedAs(schema: z.ZodType<unknown>, expects: string): SettingKind {
  return { expects, read: (value) => schema.safeParse(value).data };
}
