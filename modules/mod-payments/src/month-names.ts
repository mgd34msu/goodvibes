/** The number of a month by its name, whole and short, in the languages shops and banks are read in. */
export const MONTHS: ReadonlyMap<string, string> = new Map(['en', 'de', 'fr', 'es', 'it', 'nl', 'pt'].flatMap((language) =>
  (['long', 'short'] as const).flatMap((month) => {
    const names = new Intl.DateTimeFormat(language, { month, timeZone: 'UTC' });
    return Array.from({ length: 12 }, (_, i) => [names.format(Date.UTC(2000, i, 1)).toLowerCase().replace('.', ''), String(i + 1)] as const);
  })));
