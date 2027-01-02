import type { Database } from 'bun:sqlite';
import { fetchPublicFile } from '@goodvibes/sandbox';

/** The reference rates of the European Central Bank: one euro in each currency, published in the afternoon of every working day. */
const ECB_RATES = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';

/** From the beginning of a rate's day to the end of the seventh after it, so those from before Christmas or Easter still count. */
const COUNTS_FOR_MS = 8 * 24 * 60 * 60_000;

/** Far more than the file has, which is about 2,000 characters long. */
const LONGEST_FILE = 1024 * 1024;

const RATE_DAY_RE = /<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]/;
const RATE_RE = /<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"]([\d.]+)['"]/g;

const readEcbRates = async (stop: AbortSignal): Promise<string> => {
  const { pieces } = await fetchPublicFile(ECB_RATES, stop);
  const decoder = new TextDecoder();
  let text = '';
  for await (const piece of pieces) {
    text += decoder.decode(piece, { stream: true });
    if (text.length > LONGEST_FILE) throw new Error('The answer is no list of exchange rates.');
  }
  return text + decoder.decode();
};

interface PublishedRates {
  /** The day they are from, as `2026-12-24`. */
  readonly day: string;
  /** What one unit of a currency is in dollars. */
  readonly toUsd: ReadonlyMap<string, number>;
}

export function parseEcbRates(xml: string): PublishedRates {
  const day = RATE_DAY_RE.exec(xml)?.[1];
  const perEuro = new Map([['EUR', 1], ...[...xml.matchAll(RATE_RE)].map(([, currency, rate]): [string, number] => [currency!, Number(rate)])]);
  const dollars = perEuro.get('USD');
  if (!day || !dollars || Number.isNaN(Date.parse(day)) || [...perEuro.values()].some((rate) => !Number.isFinite(rate) || rate <= 0)) {
    throw new Error('The answer is no list of exchange rates.');
  }
  return { day, toUsd: new Map([...perEuro].map(([currency, rate]) => [currency, dollars / rate])) };
}

/** What other currencies are in dollars, for the limits of the cards. Asked for only when something costs another currency. */
export class ExchangeRates {
  private readonly stop = new AbortController();
  private reading: Promise<void> | undefined;

  constructor(
    private readonly db: Database,
    /** When the user's day began. */
    private readonly startOfDay: () => number,
    /** New rates are kept now. */
    private readonly onRead: () => void,
    private readonly readRates: (stop: AbortSignal) => Promise<string> = readEcbRates,
  ) {}

  /** No rates that still count are kept, and today's couldn't be read. Otherwise the bank has none for a currency that is missing. */
  couldNotBeRead(): boolean {
    return this.keptToUsd('EUR') === undefined && !this.areOfToday();
  }

  /**
   * What one unit of the currency is in dollars, or nothing when the bank has no rate for it from the last seven days. A purchase
   * waits for the bank only when no rates are kept that still count. Otherwise the new ones are there for the next purchase.
   */
  async toUsd(currency: string): Promise<number | undefined> {
    if (currency === 'USD') return 1;
    if (this.areOfToday()) return this.keptToUsd(currency);
    const reading = this.reading ??= this.read().finally(() => { this.reading = undefined; });
    // The euro is in every list. A currency that isn't in one that still counts isn't in the new one either.
    if (this.keptToUsd('EUR') !== undefined) {
      reading.catch(() => { /* The next purchase asks again. */ });
      return this.keptToUsd(currency);
    }
    await reading;
    return this.stop.signal.aborted ? undefined : this.keptToUsd(currency);
  }

  /** As `toUsd`, but only from the rates that are here already. */
  keptToUsd(currency: string): number | undefined {
    const kept = this.db.query<{ to_usd: number; rate_day: string }, [string]>('SELECT to_usd, rate_day FROM mod_payment_exchange_rates WHERE currency = ?').get(currency);
    return kept && Date.now() - Date.parse(kept.rate_day) < COUNTS_FOR_MS ? kept.to_usd : undefined;
  }

  dispose(): void {
    this.stop.abort();
  }

  private areOfToday(): boolean {
    const { read_at: readAt } = this.db.query<{ read_at: number | null }, []>('SELECT MAX(read_at) AS read_at FROM mod_payment_exchange_rates').get()!;
    return readAt !== null && readAt >= this.startOfDay();
  }

  /** When they can't be read, those of the days before still count, and the next purchase asks again. */
  private async read(): Promise<void> {
    let rates: PublishedRates;
    try {
      rates = parseEcbRates(await this.readRates(this.stop.signal));
    } catch {
      return;
    }
    if (this.stop.signal.aborted) return;
    this.db.transaction(() => {
      this.db.exec('DELETE FROM mod_payment_exchange_rates');
      const add = this.db.query('INSERT INTO mod_payment_exchange_rates (currency, to_usd, rate_day, read_at) VALUES (?, ?, ?, ?)');
      for (const [currency, toUsd] of rates.toUsd) add.run(currency, toUsd, rates.day, Date.now());
    })();
    this.onRead();
  }
}
