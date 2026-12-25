/** Works out what each request cost: the user's own price, else what the program wrote, else the list. */
import { listedPrice, modelKey, ratesForRequest, requestRates, type ListedPrice, type PriceList, type RequestRates } from '@goodvibes/driver-core/price-list';
import type { ModelRates, OwnPrice, UsagePrices, UsageSpeed } from '@goodvibes/contracts/usage';
import type { UsageStore } from './store.ts';

/** Where the price of a model comes from. */
type PriceOrigin = { readonly rates: ModelRates } | { readonly listedAs: string };

const SPEEDS: readonly UsageSpeed[] = ['standard', 'fast', 'ultrafast'];
/** The programs and providers under which OpenCode sells models itself. */
const OPENCODE_PROVIDERS = new Set(['opencode', 'opencode-go']);

/** What the parts of a request cost, in SQL, with prices for a million tokens. */
function partsAt(rates: RequestRates): Readonly<Record<'input' | 'cacheRead' | 'cacheWrite' | 'output' | 'sum', string>> {
  const input = `input * ${rates.input / 1e6}`;
  const cacheRead = `cache_read * ${rates.cacheRead / 1e6}`;
  const cacheWrite = `((cache_write - cache_write_long) * ${rates.cacheWrite / 1e6} + cache_write_long * ${rates.cacheWriteLong / 1e6})`;
  const output = `output * ${rates.output / 1e6}`;
  return { input, cacheRead, cacheWrite, output, sum: `(${input} + ${cacheRead} + ${cacheWrite} + ${output})` };
}

interface Group {
  readonly model: number;
  readonly provider: number;
  readonly modelName: string;
  readonly providerName: string;
}

export class UsagePricing {
  private list: PriceList | undefined;
  private own: ReadonlyMap<string, OwnPrice>;

  constructor(private readonly store: UsageStore, private readonly now: () => number) {
    const saved = store.db.query<{ model: string; price: string }, []>('SELECT model, price FROM usage_own_prices').all();
    this.own = new Map(saved.map(({ model, price }) => [model, JSON.parse(price) as OwnPrice]));
  }

  /** Takes the user's prices and the list, and works out again what they change. */
  use(own: readonly OwnPrice[], list: PriceList | undefined): void {
    const before = this.own;
    const models = this.store.modelNames();
    const next = new Map(own.map((price) => [price.model, price]));
    if (JSON.stringify([...before]) !== JSON.stringify([...next])) {
      const changed = models.filter(({ name }) => JSON.stringify(origin(name, before)) !== JSON.stringify(origin(name, next)));
      this.store.db.transaction(() => {
        this.store.db.query('DELETE FROM usage_own_prices').run();
        for (const price of own) {
          this.store.db.query('INSERT INTO usage_own_prices (model, price) VALUES (?, ?)').run(price.model, JSON.stringify(price));
        }
        for (const { id } of changed) this.markUnpriced(id);
      })();
      this.own = next;
    }
    if (list && list.fetchedAt !== this.list?.fetchedAt) {
      this.list = list;
      for (const { id, name } of models) {
        const from = origin(name, this.own);
        if ('listedAs' in from && (this.notePrice(from.listedAs) || this.isFreeInOpenCode(name))) this.markUnpriced(id);
      }
    }
    this.priceNew();
  }

  private isFreeInOpenCode(model: string): boolean {
    return this.list?.freeInOpenCode.includes(modelKey(model)) === true;
  }

  private markUnpriced(model: number): void {
    this.store.db.query('UPDATE usage_entries SET is_priced = 0 WHERE model = ?').run(model);
  }

  /** Keeps the price the list has now, beside the ones it had. True when it is the first for this model. */
  private notePrice(model: string): boolean {
    const price = this.list && listedPrice(this.list, model);
    if (!price) return false;
    const newest = this.versions(model).at(-1);
    if (newest && JSON.stringify(newest.price) === JSON.stringify(price)) return false;
    this.store.db.query('INSERT OR REPLACE INTO usage_prices (model, since, price) VALUES (?, ?, ?)')
      .run(model, newest ? this.now() : 0, JSON.stringify(price));
    return newest === undefined;
  }

  private versions(model: string): ReadonlyArray<{ readonly since: number; readonly price: ListedPrice }> {
    const rows = this.store.db.query<{ since: number; price: string }, [string]>('SELECT since, price FROM usage_prices WHERE model = ? ORDER BY since');
    return rows.all(model).map(({ since, price }) => ({ since, price: JSON.parse(price) as ListedPrice }));
  }

  /** Works out the cost of every entry that has none yet. */
  priceNew(): void {
    const groups = this.store.db.query<Group, []>(`
      SELECT DISTINCT model, provider, m.name AS modelName, p.name AS providerName
      FROM usage_entries JOIN usage_names m ON m.id = model JOIN usage_names p ON p.id = provider
      WHERE is_priced = 0
    `).all();
    if (groups.length === 0) return;
    this.store.db.transaction(() => {
      for (const group of groups) this.priceGroup(group);
    })();
    this.store.revision += 1;
  }

  private priceGroup(group: Group): void {
    const from = origin(group.modelName, this.own);
    if ('rates' in from) {
      this.set(group, '', requestRates(from.rates, group.modelName), { isOwn: true });
      return;
    }
    if (OPENCODE_PROVIDERS.has(group.providerName) && this.isFreeInOpenCode(group.modelName)) {
      this.set(group, '', requestRates({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, group.modelName), { isOwn: true });
      return;
    }
    this.notePrice(from.listedAs);
    const versions = this.versions(from.listedAs);
    versions.forEach(({ price }, index) => {
      const until = versions[index + 1]?.since ?? Number.MAX_SAFE_INTEGER;
      const sizes = [...(price.longRequests ?? []).map(({ above }) => above), -1].sort((a, b) => b - a);
      for (const speed of SPEEDS) {
        for (const above of sizes) {
          // The later versions and the smaller sizes find only what is left.
          const where = `AND at < ${until} AND speed = '${speed}' AND input + cache_read + cache_write > ${above}`;
          const { rates, isSpeedKnown } = ratesForRequest(price, above + 1, speed);
          const standard = isSpeedKnown ? ratesForRequest(price, above + 1, 'standard').rates : undefined;
          this.set(group, where, requestRates(rates, from.listedAs), {
            standard: standard && requestRates(standard, from.listedAs),
          });
        }
      }
    });
    if (versions.length === 0) this.setUnlisted(group);
  }

  /** `standard`: the prices at the standard speed. `isOwn`: these go before what the program wrote. */
  private set(
    { model, provider }: Group,
    where: string,
    rates: RequestRates,
    { standard, isOwn = false }: { readonly standard?: RequestRates | undefined; readonly isOwn?: boolean },
  ): void {
    const parts = partsAt(rates);
    // When the program wrote one sum, its parts are in the same proportion as the list has them.
    const share = isOwn ? '1.0' : `(CASE WHEN cost IS NULL THEN 1.0 WHEN ${parts.sum} > 0 THEN cost / ${parts.sum} ELSE 0.0 END)`;
    this.store.db.query(`
      UPDATE usage_entries SET is_priced = 1,
        cost_input = ${parts.input} * ${share},
        cost_cache_read = ${parts.cacheRead} * ${share},
        cost_cache_write = ${parts.cacheWrite} * ${share},
        cost_output = ${parts.output} * ${share},
        cost_undivided = ${isOwn ? 'NULL' : `iif(cost > 0 AND ${parts.sum} <= 0, cost, NULL)`},
        saved = ${rates.isCacheReadKnown ? `cache_read * ${(rates.input - rates.cacheRead) / 1e6}` : 'iif(cache_read = 0, 0, NULL)'},
        speed_extra = iif(speed = 'standard', 0, ${standard ? `${parts.sum} - ${partsAt(standard).sum}` : 'NULL'})
      WHERE is_priced = 0 AND model = ? AND provider = ? ${where}
    `).run(model, provider);
  }

  private setUnlisted({ model, provider }: Group): void {
    this.store.db.query(`
      UPDATE usage_entries SET is_priced = 1,
        cost_input = NULL, cost_cache_read = NULL, cost_cache_write = NULL, cost_output = NULL,
        cost_undivided = cost, saved = iif(cache_read = 0, 0, NULL), speed_extra = iif(speed = 'standard', 0, NULL)
      WHERE is_priced = 0 AND model = ? AND provider = ?
    `).run(model, provider);
  }

  prices(): UsagePrices {
    return {
      own: [...this.own.values()],
      models: this.store.modelNames().map(({ name }) => {
        const listed = this.versions(name).at(-1)?.price ?? (this.list && listedPrice(this.list, name));
        if (!listed) return { model: name };
        const { input, output, cacheRead, cacheWrite } = listed;
        return { model: name, listed: { input, output, cacheRead, cacheWrite } };
      }),
      listedAt: this.list?.fetchedAt,
    };
  }
}

/** Follows "count this name like that model". Names that lead back to themselves count as they are. */
function origin(model: string, own: ReadonlyMap<string, OwnPrice>): PriceOrigin {
  const seen = new Set<string>();
  for (let at = model; !seen.has(at);) {
    seen.add(at);
    const price = own.get(at);
    if (!price) return { listedAs: at };
    if ('rates' in price) return { rates: price.rates };
    at = price.sameAs;
  }
  return { listedAs: model };
}
