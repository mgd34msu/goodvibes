import type { UsageSpeed } from '@goodvibes/contracts/usage';

/** One request to a model, as a program's records or GoodVibes' own notes have it. */
export interface UsageEntry {
  /** The same for every copy of the request, in whatever file it stands. */
  readonly key: string;
  readonly at: number;
  readonly model: string;
  readonly provider?: string | undefined;
  readonly conversation: string;
  readonly folder?: string | undefined;
  /** New input, which did not come from the cache. */
  readonly input: number;
  readonly cacheRead: number;
  /** Contains `cacheWriteLong`, what was kept for an hour. */
  readonly cacheWrite: number;
  readonly cacheWriteLong: number;
  /** Contains `thinking`. */
  readonly output: number;
  readonly thinking: number;
  /** In US dollars, when the program wrote it down. */
  readonly cost?: number | undefined;
  /** Whether a subscription paid, when the record itself says so. */
  readonly isSubscription?: boolean | undefined;
  readonly speed: UsageSpeed;
}

export type Fields = Readonly<Record<string, unknown>>;

export function fields(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : undefined;
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** A count of tokens; anything else is none. */
export function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function time(value: unknown): number | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : value;
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : undefined;
}

export function hasTokens(entry: Pick<UsageEntry, 'input' | 'cacheRead' | 'cacheWrite' | 'output'>): boolean {
  return entry.input + entry.cacheRead + entry.cacheWrite + entry.output > 0;
}
