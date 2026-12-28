import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';

/** What a provider answered the last time it was asked for its models. */
export interface ModelListReport {
  readonly providerId: string;
  /** How many models of it are shown. */
  readonly count?: number | undefined;
  readonly source?: string | undefined;
  readonly listedAt?: number | undefined;
  /** Why its list could not be read. */
  readonly error?: string | undefined;
  /** Nobody has set it up: it was only looked for on this computer. */
  readonly isUnused?: boolean | undefined;
}

/** What `models.catalog` and `models.refresh` say of the lists that the models are from. */
export interface ModelLists {
  /** When the list of models.dev is from. */
  readonly fetchedAt?: number | null | undefined;
  readonly reports?: readonly ModelListReport[] | undefined;
  readonly modelsDevProblem?: string | undefined;
}

const asSentence = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`);

const dayAndTime = (at: number): string => new Date(at).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' });

/** For each provider whose list could not be read: why, and what is shown in its place. */
export function listNotices({ reports = [] }: ModelLists): Readonly<Record<string, string>> {
  return Object.fromEntries(reports.flatMap(({ providerId, count, source, listedAt, error }) => {
    if (!error) return [];
    const shown = !count || source === 'none' ? '' : source === 'cache' && listedAt !== undefined
      ? ` These are its models of ${dayAndTime(listedAt)}.`
      : ' These are the models that GoodVibes knows of.';
    return [[providerId.toLowerCase(), `${asSentence(error)}${shown}`]];
  }));
}

/** Why the prices and sizes of the models are old, or missing. */
export function detailsNotice({ modelsDevProblem, fetchedAt }: ModelLists): string | undefined {
  if (!modelsDevProblem) return undefined;
  return `${asSentence(modelsDevProblem)} ${fetchedAt ? `Prices and sizes are those of ${dayAndTime(fetchedAt)}.` : 'Prices and sizes can be missing.'}`;
}

/** The providers that are set up and gave no list of their models. */
export function providersWithoutList({ reports = [] }: ModelLists): readonly string[] {
  return reports.flatMap(({ providerId, error, isUnused }) => (error && !isUnused ? [providerId] : []));
}
