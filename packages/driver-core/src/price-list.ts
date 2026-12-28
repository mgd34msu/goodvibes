/** What the model providers take for their models, by the names the programs use for them. */
import type { ModelRates, OwnPrice, UsageSpeed } from '@goodvibes/contracts/usage';

/** The prices of a request with more input than `above` tokens. */
export interface LongRequestRates extends ModelRates {
  readonly above: number;
}

export interface ListedPrice extends ModelRates {
  readonly longRequests?: readonly LongRequestRates[] | undefined;
  readonly fast?: ModelRates | undefined;
}

export interface PriceList {
  readonly fetchedAt: number;
  /** By `modelKey`: what the model's own provider takes, or all others when that one does not list it. */
  readonly models: Readonly<Record<string, ListedPrice>>;
  /** Models of OpenCode's own service that cost nothing, by `modelKey`. */
  readonly freeInOpenCode: readonly string[];
}

const HOSTS_PREFIX = /^(?:(?:global|us-gov|us|eu|apac|ap|jp|au|ca)\.)?(?:anthropic|meta|amazon|cohere|mistral|deepseek|openai|google|qwen)\./u;

/** One name for a model, however a program or provider spells it: `anthropic/claude-opus-4.6[1m]` is `claude-opus-4-6`. */
export function modelKey(name: string): string {
  return name.trim().toLowerCase()
    .replace(/\[[^\]]*\]$/u, '')
    .replace(/^.*\//u, '')
    .replace(HOSTS_PREFIX, '')
    .replace(/-v\d+:\d+$/u, '')
    .replace(/[._@\s]+/gu, '-');
}

const DATE_AT_END = /-20\d{2}-?\d{2}-?\d{2}$/u;

export function listedPrice(list: PriceList, model: string): ListedPrice | undefined {
  const key = modelKey(model);
  const names = [key, key.replace(/-latest$/u, ''), key.replace(DATE_AT_END, '')];
  const known = names.find((name) => Object.hasOwn(list.models, name));
  return known === undefined ? undefined : list.models[known];
}

/** Where the price of a model comes from: the user gave it, or the list has it under this name. */
export type PriceOrigin = { readonly rates: ModelRates } | { readonly listedAs: string };

/** Follows "count this name like that model". Names that lead back to themselves count as they are. */
export function priceOrigin(model: string, own: ReadonlyMap<string, OwnPrice>): PriceOrigin {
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

export interface RequestRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** Into the cache for an hour instead of five minutes. */
  readonly cacheWriteLong: number;
  /** The list says what reading from the cache costs. */
  readonly isCacheReadKnown: boolean;
}

/** The prices for one request; a price the list leaves out is that of new input. */
export function requestRates(rates: ModelRates, model: string): RequestRates {
  const cacheWrite = rates.cacheWrite ?? rates.input;
  return {
    input: rates.input,
    output: rates.output,
    cacheRead: rates.cacheRead ?? rates.input,
    cacheWrite,
    // Anthropic takes twice the price of new input for it. The list has no field for that.
    cacheWriteLong: modelKey(model).startsWith('claude-') ? 2 * rates.input : cacheWrite,
    isCacheReadKnown: rates.cacheRead !== undefined,
  };
}

/** What the list has for a request of this size and speed; `isSpeedKnown` is false when it has only the standard speed. */
export function ratesForRequest(
  price: ListedPrice,
  inputTokens: number,
  speed: UsageSpeed,
): { readonly rates: ModelRates; readonly isSpeedKnown: boolean } {
  const standard = price.longRequests?.filter(({ above }) => inputTokens > above).sort((a, b) => b.above - a.above)[0] ?? price;
  if (speed === 'standard') return { rates: standard, isSpeedKnown: true };
  return speed === 'fast' && price.fast ? { rates: price.fast, isSpeedKnown: true } : { rates: standard, isSpeedKnown: false };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function price(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readRates(value: unknown): ModelRates | undefined {
  const cost = record(value);
  const input = price(cost?.['input']);
  const output = price(cost?.['output']);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = price(cost?.['cache_read']);
  const cacheWrite = price(cost?.['cache_write']);
  return { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}) };
}

const LONG_CONTEXT_FIELD = /^context_over_(\d+)k$/u;

/** The prices above a certain input. Beside `tiers` the list keeps the older `context_over_200k`, also where the limit is another one. */
function readLongRequests(cost: Readonly<Record<string, unknown>>): LongRequestRates[] {
  const above = (size: unknown, value: unknown): LongRequestRates[] => {
    const rates = readRates(value);
    return rates && typeof size === 'number' && size > 0 ? [{ ...rates, above: size }] : [];
  };
  const tiers = (Array.isArray(cost['tiers']) ? cost['tiers'] : []).flatMap((value) => {
    const tier = record(record(value)?.['tier']);
    return tier?.['type'] === 'context' ? above(tier['size'], value) : [];
  });
  if (tiers.length > 0) return tiers;
  return Object.entries(cost).flatMap(([name, value]) => {
    const thousands = LONG_CONTEXT_FIELD.exec(name)?.[1];
    return thousands === undefined ? [] : above(Number(thousands) * 1000, value);
  });
}

/** The prices in a model's entry of the `models.dev` list. */
export function readListedPrice(model: Readonly<Record<string, unknown>>): ListedPrice | undefined {
  const cost = record(model['cost']);
  const rates = readRates(cost);
  if (!cost || !rates) return undefined;
  const longRequests = readLongRequests(cost);
  const fast = readRates(record(record(record(model['experimental'])?.['modes'])?.['fast'])?.['cost']);
  return { ...rates, ...(longRequests.length > 0 ? { longRequests } : {}), ...(fast ? { fast } : {}) };
}

/** Who makes a model, by the beginning of its `modelKey`, as the list names the providers. */
export const MAKER_LINES: ReadonlyArray<readonly [name: RegExp, providers: readonly string[]]> = [
  [/^claude-/u, ['anthropic']],
  [/^(?:gpt-|chatgpt-|codex-|o\d)/u, ['openai']],
  [/^(?:gemini-|gemma-)/u, ['google']],
  [/^grok-/u, ['xai']],
  [/^deepseek-/u, ['deepseek']],
  [/^(?:mistral-|codestral-|devstral-|magistral-|ministral-|pixtral-)/u, ['mistral']],
  [/^kimi-/u, ['moonshotai']],
  [/^glm-/u, ['zai', 'zhipuai']],
  [/^(?:qwen|qwq)/u, ['alibaba']],
  [/^minimax-/u, ['minimax']],
  [/^(?:llama-|muse-)/u, ['meta', 'llama']],
  [/^command-/u, ['cohere']],
];

const OPENCODE_SERVICES = new Set(['opencode', 'opencode-go']);

const isSame = (a: ListedPrice, b: ListedPrice): boolean =>
  a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead && a.cacheWrite === b.cacheWrite;

/** Reads the whole `models.dev` list. A model whose maker is not in it has a price only if all others agree on it. */
export function readPriceList(payload: unknown, fetchedAt: number): PriceList {
  const offers = new Map<string, Array<{ readonly provider: string; readonly price: ListedPrice }>>();
  const free = new Set<string>();
  for (const [provider, entry] of Object.entries(record(payload) ?? {})) {
    for (const [id, value] of Object.entries(record(record(entry)?.['models']) ?? {})) {
      const model = record(value);
      const listed = model && readListedPrice(model);
      if (!listed) continue;
      const key = modelKey(id);
      if (listed.input === 0 && listed.output === 0) {
        // A subscription and a trial have the price 0 in the list too.
        if (OPENCODE_SERVICES.has(provider)) free.add(key);
        continue;
      }
      const known = offers.get(key);
      if (known) known.push({ provider, price: listed });
      else offers.set(key, [{ provider, price: listed }]);
    }
  }
  const models: Record<string, ListedPrice> = {};
  for (const [key, all] of offers) {
    const makers = MAKER_LINES.find(([name]) => name.test(key))?.[1] ?? [];
    const own = makers.flatMap((maker) => all.filter(({ provider }) => provider === maker))[0]?.price;
    const first = all[0]!.price;
    const found = own ?? (all.every((offer) => isSame(offer.price, first)) ? first : undefined);
    if (found) models[key] = found;
  }
  return { fetchedAt, models, freeInOpenCode: [...free] };
}

/** A price list read back from disk; `undefined` when it is none. */
export function savedPriceList(value: unknown): PriceList | undefined {
  const saved = record(value);
  const models = record(saved?.['models']);
  const { fetchedAt, freeInOpenCode } = saved ?? {};
  if (!models || typeof fetchedAt !== 'number' || !Array.isArray(freeInOpenCode)) return undefined;
  return {
    fetchedAt,
    models: models as Record<string, ListedPrice>,
    freeInOpenCode: freeInOpenCode.filter((name) => typeof name === 'string'),
  };
}
