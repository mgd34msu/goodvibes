/** Scripts that a setting names after its country, as in `sr_RS@latin`. */
const SCRIPTS: Readonly<Record<string, string>> = { latin: 'Latn', cyrillic: 'Cyrl' };

/** The language that the settings of a computer ask dates to be written in. The first setting that isn't empty decides. */
export function dateLanguageIn(settings: Readonly<Record<string, string | undefined>>): string | undefined {
  const setting = settings['LC_ALL'] || settings['LC_TIME'] || settings['LANG'] || '';
  const [, language = '', country, kind = ''] = /^([a-z]+)(?:_([a-z\d]+))?(?:\.[^@]*)?(?:@(.*))?$/i.exec(setting) ?? [];
  if (['', 'c', 'posix'].includes(language.toLowerCase())) return undefined;
  try {
    return Intl.getCanonicalLocales([language, SCRIPTS[kind.toLowerCase()], country].filter(Boolean).join('-'))[0];
  } catch {
    return undefined;
  }
}

/** For every date and time that a person reads. A browser has no such settings and goes by its own language. */
export const DATE_LANGUAGE = dateLanguageIn((globalThis as { readonly process?: { readonly env?: Record<string, string | undefined> } }).process?.env ?? {});

export interface ClockFormat {
  readonly format: (at: Date | number) => string;
}

/**
 * Writes moments as the clock of this computer shows them, and is made once for many of them. One of `Intl` stays in the
 * time zone it was made in, also when the computer has come to another one.
 */
export function clockFormat(options: Omit<Intl.DateTimeFormatOptions, 'timeZone' | 'timeZoneName'>): ClockFormat {
  const asUtc = new Intl.DateTimeFormat(DATE_LANGUAGE, { ...options, timeZone: 'UTC' });
  return { format: (at) => asUtc.format(Number(at) - new Date(at).getTimezoneOffset() * 60_000) };
}
