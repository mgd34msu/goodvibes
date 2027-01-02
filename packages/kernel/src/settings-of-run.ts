/**
 * Settings that count for one run of the program alone, such as those of `goodvibes run -c model.default=…`. They stand in
 * front of the stored ones for the calls of its connection, for the replies to what it sends, and for the agents those
 * start. Nobody else sees them, and nothing of them is stored as a setting.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** The values by the names of the settings, as JSON. Null is for one that is as if it had never been set. */
export type GivenSettings = Readonly<Record<string, string | null>>;

/** What GoodVibes does by itself goes by these, and not only what this run asks for. So they count for all while the run lasts. */
const COUNTS_FOR_ALL = /^(?:automation|daemon|plugins|power|promptCache\.warming)\./;

export const countsForAll = (key: string): boolean => COUNTS_FOR_ALL.test(key);

export class RunSettings {
  private readonly values: Map<string, string | null>;
  private isOver = false;

  constructor(given: GivenSettings = {}) {
    this.values = new Map(Object.entries(given));
  }

  /** Undefined when this run doesn't have the setting, or is over. */
  get(key: string): string | null | undefined {
    return this.isOver ? undefined : this.values.get(key);
  }

  /** Without a value it is as if the setting had never been set. */
  set(key: string, value?: unknown): void {
    this.values.set(key, value === undefined ? null : JSON.stringify(value));
  }

  /** The setting was changed for good since, and that counts. */
  drop(key: string): void {
    this.values.delete(key);
  }

  keys(): string[] {
    return [...this.values.keys()];
  }

  /** What goes along with something that this run sends; undefined when there is nothing. */
  given(): GivenSettings | undefined {
    return this.isOver || this.values.size === 0 ? undefined : Object.fromEntries(this.values);
  }

  end(): void {
    this.isOver = true;
  }
}

const now = new AsyncLocalStorage<RunSettings | undefined>();

/** The settings of the run that this is done for. */
export const settingsOfRun = (): RunSettings | undefined => now.getStore();

/** Does it for this run, or for none. */
export const withSettingsOfRun = <T>(settings: RunSettings | undefined, work: () => T): T => now.run(settings, work);

/** Does it with what went along with a message. That counts until it is done. */
export function withGivenSettings(given: GivenSettings | undefined, work: () => Promise<void>): Promise<void> {
  if (!given) return now.run(undefined, work);
  const settings = new RunSettings(given);
  return now.run(settings, work).finally(() => settings.end());
}

/** As `RunSettings.given` has given it, after it was stored. */
export function readGivenSettings(value: unknown): GivenSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const given = Object.entries(value).filter((entry): entry is [string, string | null] => entry[1] === null || typeof entry[1] === 'string');
  return given.length > 0 ? Object.fromEntries(given) : undefined;
}
