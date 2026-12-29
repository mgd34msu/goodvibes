/** What the user says about the models in the usage history: their prices, and which ones do not count. */
import type { ModelRates, OwnPrice, UsagePrices } from '@goodvibes/contracts/usage';
import { isUnknownMethod } from './rpc-error.ts';
import type { UsageMachine } from './usage-machines.ts';

/** What went wrong on a machine, or `undefined` where it is saved. */
export type UsageSaving = ReadonlyMap<string, string | undefined>;

const NO_CONNECTION = 'no connection';
const reasonOf = (err: unknown): string => (
  isUnknownMethod(err) ? 'its GoodVibes is too old for this' : err instanceof Error ? err.message : String(err)
);

async function saveOn(machines: readonly UsageMachine[], method: string, params: Record<string, unknown>): Promise<UsageSaving> {
  return new Map(await Promise.all(machines.map(async ({ id, client, isReachable }): Promise<readonly [string, string | undefined]> => {
    if (!isReachable) return [id, NO_CONNECTION];
    try {
      await client.call(method, params);
      return [id, undefined];
    } catch (err) {
      return [id, reasonOf(err)];
    }
  })));
}

/** Without a price, the downloaded list counts again. */
export function saveUsagePrice(machines: readonly UsageMachine[], model: string, price: OwnPrice | undefined): Promise<UsageSaving> {
  return saveOn(machines, 'usage.setPrice', { ...price ?? { model } });
}

/** Leaves a model out of all figures, or counts it again. */
export function countUsageModel(machines: readonly UsageMachine[], model: string, isCounted: boolean): Promise<UsageSaving> {
  return saveOn(machines, 'usage.countModel', { model, isCounted });
}

/** What several machines know of prices. */
export interface KnownUsagePrices {
  /** Every model in the history, and every one with a price of the user's. */
  readonly models: readonly string[];
  readonly own: ReadonlyMap<string, OwnPrice>;
  readonly listed: ReadonlyMap<string, ModelRates>;
  /** What is missing here, one sentence for each machine that did not say its prices. */
  readonly notRead: readonly string[];
  /** The same for each machine that has no connection. */
  readonly away: readonly string[];
  /** What each machine has said, by its id. */
  readonly said: ReadonlyMap<string, UsagePrices>;
}

/** What a machine has said before (`known`) counts while it can't be asked again. */
export async function loadUsagePrices(machines: readonly UsageMachine[], known?: KnownUsagePrices): Promise<KnownUsagePrices> {
  const whyNotRead = (name: string, reason: string): string => `The prices on ${name} could not be read: ${reason}`;
  const [notRead, away]: [string[], string[]] = [[], []];
  const answers = await Promise.all(machines.map(async ({ id, name, client, isReachable }): Promise<readonly (readonly [string, UsagePrices])[]> => {
    const before = known?.said.get(id);
    try {
      if (isReachable) return [[id, await client.call('usage.prices', {}) as UsagePrices]];
      if (!before) away.push(whyNotRead(name, NO_CONNECTION));
    } catch (err) {
      if (!before) notRead.push(whyNotRead(name, reasonOf(err)));
    }
    return before ? [[id, before]] : [];
  }));
  const said = new Map(answers.flat());
  const all = [...said.values()].reverse();
  const own = new Map(all.flatMap((prices) => prices.own.map((price) => [price.model, price])));
  return {
    models: [...new Set([...all.flatMap((prices) => prices.models.map(({ model }) => model)), ...own.keys()])].filter(Boolean).sort(),
    own,
    listed: new Map(all.flatMap((prices) => prices.models.flatMap(({ model, listed }) => listed ? [[model, listed]] : []))),
    notRead,
    away,
    said,
  };
}

/** Whether something is missing that a machine may say when it is asked again. */
export const lacksUsagePrices = (known: KnownUsagePrices | undefined): boolean => (
  !known || known.models.length === 0 || known.notRead.length > 0 || known.away.length > 0
);

export const USAGE_RATE_FIELDS = [
  { key: 'input', name: 'Input', isNeeded: true },
  { key: 'output', name: 'Output', isNeeded: true },
  { key: 'cacheRead', name: 'Read from the cache', isNeeded: false },
  { key: 'cacheWrite', name: 'Written to the cache', isNeeded: false },
] as const satisfies ReadonlyArray<{ key: keyof ModelRates; name: string; isNeeded: boolean }>;

/** Which price counts: the one of the downloaded list, one of the user's, or that of another model. */
export type UsagePriceWay = 'list' | 'rates' | 'sameAs';

export const USAGE_PRICE_WAY_NAMES: Readonly<Record<UsagePriceWay, string>> = {
  list: 'The one of the downloaded list',
  rates: 'A price of my own, in US dollars for a million tokens',
  sameAs: 'The same as another model',
};

/** Before anything is known. */
export const NO_USAGE_PRICES: KnownUsagePrices = { models: [], own: new Map(), listed: new Map(), notRead: [], away: [], said: new Map() };

/** A price as the user is writing it. */
export interface UsagePriceDraft {
  readonly way: UsagePriceWay;
  readonly rates: Readonly<Record<keyof ModelRates, string>>;
  readonly sameAs: string;
}

/** What counts for a model now, to be changed. */
export function usagePriceDraft({ own, listed }: KnownUsagePrices, model: string): UsagePriceDraft {
  const price = own.get(model);
  const from = price !== undefined && 'rates' in price ? price.rates : listed.get(model);
  return {
    way: price === undefined ? from ? 'list' : 'rates' : 'sameAs' in price ? 'sameAs' : 'rates',
    rates: { input: String(from?.input ?? ''), output: String(from?.output ?? ''), cacheRead: String(from?.cacheRead ?? ''), cacheWrite: String(from?.cacheWrite ?? '') },
    sameAs: price !== undefined && 'sameAs' in price ? price.sameAs : '',
  };
}

const amountIn = (text: string): number | undefined => {
  const amount = Number(text.trim().replace(',', '.'));
  return text.trim() !== '' && Number.isFinite(amount) && amount >= 0 ? amount : undefined;
};

/** What the draft says, or what it still lacks. No price means the one of the downloaded list. */
export function draftedUsagePrice({ way, rates, sameAs }: UsagePriceDraft, model: string): { readonly price?: OwnPrice | undefined } | { readonly lacks: string } {
  if (model === '') return { lacks: 'Choose a model.' };
  if (way === 'list') return {};
  if (way === 'sameAs') {
    const other = sameAs.trim();
    return other === '' ? { lacks: 'Name the other model.' } : other === model ? { lacks: 'Name another model than this one.' } : { price: { model, sameAs: other } };
  }
  for (const { key, name, isNeeded } of USAGE_RATE_FIELDS) {
    if ((isNeeded || rates[key].trim() !== '') && amountIn(rates[key]) === undefined) return { lacks: `${name}: give an amount in US dollars.` };
  }
  const cacheRead = amountIn(rates.cacheRead);
  const cacheWrite = amountIn(rates.cacheWrite);
  return {
    price: {
      model,
      rates: {
        input: amountIn(rates.input) ?? 0,
        output: amountIn(rates.output) ?? 0,
        ...(cacheRead !== undefined ? { cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      },
    },
  };
}

const RATE = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });

/** A price for a million tokens, which may be a small part of a cent. */
export const usageRate = (usd: number): string => RATE.format(usd);

/** The price of the downloaded list, and what could not be read. Without a model only that, or nothing. */
export function usageListedPrice({ models, listed, notRead, away }: KnownUsagePrices, model: string): string {
  const rates = listed.get(model);
  // A machine says it only of the models it knows, so without an answer about this one nothing is known of its price.
  const isKnown = models.includes(model) || (notRead.length === 0 && away.length === 0);
  const price = rates ? [`Downloaded list: ${usageRatesLine(rates)}`]
    : model !== '' && isKnown ? ['The downloaded list has no price for it.'] : [];
  return [...price, ...notRead, ...(price.length > 0 ? [] : away)].join(' · ');
}

function usageRatesLine(rates: ModelRates): string {
  const parts = USAGE_RATE_FIELDS.flatMap(({ key, name }) => rates[key] === undefined ? [] : [`${name.toLowerCase()} ${usageRate(rates[key])}`]);
  return `${parts.join(', ')} for a million tokens`;
}
