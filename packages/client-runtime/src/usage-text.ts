/** How the usage history is put into figures and sentences, the same in every client. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import {
  addFigures, allTokens, KEEPS_ALL_RECORDS, NO_USAGE, wholeCost,
  type ConversationUsage, type UsageFigures, type UsageRequest, type UsageSpeed,
} from '@goodvibes/contracts/usage';
import { whyNotDone } from './connection-errors.ts';
import type { UsageMachineState, UsageProgramSource, UsageProgramSum } from './usage-history.ts';
import { usageRate } from './usage-prices.ts';

export type UsageMeasure = 'cost' | 'tokens';

export function usageAmount(measure: UsageMeasure, figures: UsageFigures): number {
  return measure === 'cost' ? wholeCost(figures) : allTokens(figures);
}

const DOLLARS = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const TOKENS = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 });

/** `$0.41`, `$1,204.30`, and `<$0.01` rather than nothing. */
export function usageDollars(usd: number): string {
  return usd > 0 && usd < 0.005 ? '<$0.01' : DOLLARS.format(usd);
}

/** `812`, `45.3K`, `1.2B`. */
export const usageTokens = (tokens: number): string => TOKENS.format(tokens);

export function formatUsage(measure: UsageMeasure, amount: number): string {
  return measure === 'cost' ? usageDollars(amount) : usageTokens(amount);
}

/** The amount of a sum; without any known price there is none to show. */
export function usageText(measure: UsageMeasure, figures: UsageFigures): string {
  if (measure === 'cost' && figures.requests > 0 && figures.unpriced === figures.requests) return 'No price';
  return formatUsage(measure, usageAmount(measure, figures));
}

export function usageShare(part: number, whole: number): string {
  if (whole <= 0 || part <= 0) return '0%';
  const percent = part / whole * 100;
  return percent < 1 ? '<1%' : `${Math.round(percent)}%`;
}

/** `1 request`, `1,204 requests`. */
export function usageCount(count: number, one: string): string {
  return `${count.toLocaleString()} ${count === 1 ? one : `${one}s`}`;
}

export function usageDate(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat(DATE_LANGUAGE, { timeZone, day: 'numeric', month: 'short', year: 'numeric' }).format(at);
}

/** `14:00` for an hour, `Dec 3` for a day; with `long`, enough to stand alone. */
export function usageSlotName(at: number, { by, timeZone }: UsageRequest, isLong = false): string {
  return new Intl.DateTimeFormat(DATE_LANGUAGE, {
    timeZone,
    ...(by === 'hour'
      ? { hour: 'numeric', minute: '2-digit', ...(isLong ? { weekday: 'short' } : {}) }
      : { day: 'numeric', month: 'short', ...(isLong ? { weekday: 'short' } : {}) }),
  }).format(at);
}

export const usageModelName = (model: string): string => model || 'Model not named';

/** What the large figure means: the cost, or what the use is worth when a subscription paid for all of it. */
export function usageMeasureName(measure: UsageMeasure, figures: UsageFigures): string {
  if (measure === 'tokens') return 'Tokens';
  return figures.costSubscription > 0 && wholeCost(figures) - figures.costSubscription < 0.005 ? 'Worth' : 'Cost';
}

export function usageCostRemark(figures: UsageFigures): string | undefined {
  const { costSubscription, unpriced, requests } = figures;
  if (unpriced === requests) return undefined;
  if (costSubscription <= 0) return 'An estimate at the prices of the providers’ APIs.';
  if (usageMeasureName('cost', figures) === 'Worth') {
    return 'A subscription paid for this. It is what the use would have cost at the prices of the providers’ APIs.';
  }
  return `An estimate at the prices of the providers’ APIs. Subscriptions paid for the part worth ${usageDollars(costSubscription)}.`;
}

/** Said when a part of the use has no known price. */
export function usageUnpricedRemark(figures: UsageFigures): string | undefined {
  if (figures.unpriced === 0) return undefined;
  return `${usageShare(figures.unpricedTokens, allTokens(figures))} of the tokens have no known price and are not in this figure.`;
}

/** The colours stand for programs in this order, whichever of them are there. */
const COLOURED = ['native', 'claude-code', 'codex', 'opencode', 'muse', 'antigravity'];
const USAGE_COLOUR_COUNT = 8;

/**
 * Which of the colours a program has. It keeps it when others are hidden. ACP agents take the two that are
 * left; further ones have none and share a grey.
 */
export function usageColour(program: string, all: ReadonlyArray<{ readonly program: string }>): number | undefined {
  const place = COLOURED.indexOf(program);
  const agents = all.map((known) => known.program).filter((known) => !COLOURED.includes(known)).sort();
  const colour = place >= 0 ? place : COLOURED.length + agents.indexOf(program);
  return colour < USAGE_COLOUR_COUNT ? colour : undefined;
}

/** Programs in the order of their colours, as they lie on each other in a column. */
export function inColourOrder<T extends { readonly program: string }>(programs: readonly T[]): T[] {
  const place = ({ program }: T): number => COLOURED.includes(program) ? COLOURED.indexOf(program) : COLOURED.length;
  return [...programs].sort((a, b) => place(a) - place(b) || a.program.localeCompare(b.program));
}

/** What a program used, and what else there is to say beside it. */
export function usageProgramWords(measure: UsageMeasure, { figures, conversations, isHidden, isCounted }: UsageProgramSum): {
  readonly amount: string;
  readonly beside: string;
} {
  const tokens = `${usageText('tokens', figures)} tokens`;
  const other = !isCounted ? '' : `${usageCount(conversations, 'conversation')}, ${measure === 'cost' ? tokens : usageText('cost', figures)}`;
  return { amount: isCounted ? usageText(measure, figures) : 'Not counted', beside: isHidden ? 'hidden' : other };
}

/** A figure with its name. */
export interface UsageFact {
  readonly name: string;
  readonly value: string;
  readonly remark?: string | undefined;
}

export function usageTotals(figures: UsageFigures): UsageFact[] {
  const { input, cacheRead, cacheWrite, output, thinking, saved, savedUnknown } = figures;
  return [
    { name: 'Tokens processed', value: usageTokens(allTokens(figures)) },
    { name: 'Input from the cache', value: usageTokens(cacheRead), remark: `${usageShare(cacheRead, input + cacheRead + cacheWrite)} of the input` },
    { name: 'Input not from the cache', value: usageTokens(input + cacheWrite) },
    { name: 'Output', value: usageTokens(output), ...(thinking > 0 ? { remark: `${usageTokens(thinking)} of it thinking` } : {}) },
    {
      name: 'Saved by the cache',
      value: cacheRead > 0 && savedUnknown >= cacheRead ? 'Not known' : usageDollars(saved),
      ...(savedUnknown > 0 ? { remark: `No price for ${usageShare(savedUnknown, cacheRead)} of the tokens from the cache` } : {}),
    },
  ];
}

/** What is to be said of one model; `whole` is everything that is shown. */
export function usageModelFacts(figures: UsageFigures, whole: UsageFigures): UsageFact[] {
  const { input, cacheRead, cacheWrite, unpricedTokens, requests } = figures;
  const cost = wholeCost(figures);
  const pricedTokens = allTokens(figures) - unpricedTokens;
  return [
    { name: 'Cost', value: usageText('cost', figures) },
    { name: 'Tokens', value: usageText('tokens', figures) },
    { name: 'Per million tokens', value: pricedTokens > 0 ? usageRate(cost / pricedTokens * 1_000_000) : 'No price' },
    { name: 'Input from the cache', value: usageShare(cacheRead, input + cacheRead + cacheWrite) },
    { name: 'Share of all cost', value: usageShare(cost, wholeCost(whole)) },
    { name: 'Requests', value: requests.toLocaleString() },
  ];
}

/** A part of a whole. */
export interface UsagePart {
  readonly name: string;
  readonly amount: number;
  readonly text: string;
  readonly remark?: string | undefined;
}

/** What the tokens or the cost consist of, without the parts that are 0. */
export function usageKinds(measure: UsageMeasure, figures: UsageFigures): UsagePart[] {
  const parts: ReadonlyArray<readonly [string, number]> = measure === 'tokens' ? [
    ['New input', figures.input],
    ['Read from the cache', figures.cacheRead],
    ['Written to the cache', figures.cacheWrite],
    ['Output', figures.output - figures.thinking],
    ['Thinking', figures.thinking],
  ] : [
    ['New input', figures.costInput],
    ['Read from the cache', figures.costCacheRead],
    ['Written to the cache', figures.costCacheWrite],
    ['Output', figures.costOutput],
    ['Not divided by the program', figures.costUndivided],
  ];
  return parts.filter(([, amount]) => amount > 0).map(([name, amount]) => ({ name, amount, text: formatUsage(measure, amount) }));
}

const SPEED_NAMES: Readonly<Record<UsageSpeed, string>> = { standard: 'Standard', fast: 'Fast', ultrafast: 'Fastest' };

/** By speed, when something ran faster than standard; otherwise nothing. */
export function usageSpeeds(measure: UsageMeasure, speeds: ReadonlyMap<UsageSpeed, UsageFigures>): UsagePart[] {
  if (!speeds.has('fast') && !speeds.has('ultrafast')) return [];
  return (['standard', 'fast', 'ultrafast'] as const).flatMap((speed) => {
    const figures = speeds.get(speed);
    if (!figures) return [];
    const { speedExtra, speedExtraUnknown, requests } = figures;
    const remark = speedExtraUnknown === requests ? 'What the speed cost extra is not known.'
      : `${usageDollars(speedExtra)} of it for the speed${speedExtraUnknown > 0 ? `; not known for ${speedExtraUnknown} of ${requests} requests` : ''}.`;
    return [{
      name: SPEED_NAMES[speed], amount: usageAmount(measure, figures), text: usageText(measure, figures),
      ...(speed === 'standard' ? {} : { remark }),
    }];
  });
}

/** What a program's figures lack, in one sentence for each machine that lacks something; nothing when they are whole. */
export function usageGaps(sources: readonly UsageProgramSource[], request: UsageRequest): string[] {
  const isOneMachine = new Set(sources.map(({ machineId }) => machineId)).size < 2;
  return sources.flatMap(({ program, name, machine, status, unreadFiles, unreadLines, completeSince }) => {
    const where = isOneMachine ? name : `${name} on ${machine}`;
    if (status === 'off') return [`${where}: not counted, because it is switched off in the settings.`];
    if (status === 'unreadable') return [`${where}: its records cannot be opened, so its use is not counted.`];
    if (status === 'unknownForm') return [`${where}: this version writes its records in a form GoodVibes does not know, so its use is not counted.`];
    if (status === 'none') return [];
    const unread = [
      ...(unreadFiles > 0 ? [usageCount(unreadFiles, 'file')] : []),
      ...(unreadLines > 0 ? [usageCount(unreadLines, 'line')] : []),
    ];
    return [
      ...(unread.length > 0 ? [`${where}: ${unread.join(' and ')} could not be read, so its figures are too low.`] : []),
      ...(!KEEPS_ALL_RECORDS.has(program) && completeSince !== undefined && completeSince > request.from
        ? [`${where}: complete since ${usageDate(completeSince, request.timeZone)}.`] : []),
    ];
  });
}

/** Where a program's figures come from, how that went, and from when on they are whole. */
export function usageSourceWords({ program, status, folders, completeSince }: UsageProgramSource, timeZone: string): {
  readonly records: readonly string[];
  readonly state: string;
  readonly since: string;
} {
  const states = { read: 'read', none: 'nothing found', off: 'switched off', unreadable: 'cannot be opened', unknownForm: 'form not known' };
  return {
    records: folders.length > 0 ? folders : ['GoodVibes’ own notes of its replies'],
    state: states[status],
    since: completeSince === undefined ? '-' : `${KEEPS_ALL_RECORDS.has(program) ? 'its first use, ' : ''}${usageDate(completeSince, timeZone)}`,
  };
}

export function usageMachineLine({ status, reading, error }: Pick<UsageMachineState, 'status' | 'reading' | 'error'>): string {
  const progress = reading && reading.all > 0 ? ` (${reading.done.toLocaleString()} of ${reading.all.toLocaleString()} files)` : '';
  switch (status) {
    case 'asking': return 'asking';
    case 'firstReading': return `reading the records for the first time${progress}`;
    case 'refreshing': return `refreshing${progress}`;
    case 'done': return 'up to date';
    case 'unreachable': return 'no connection';
    case 'tooOld': return 'its GoodVibes is too old for this; update it there';
    case 'failed': return whyNotDone('no answer', error ?? 'unknown error');
  }
}

/** What one conversation used since it began: a few words, the same with tokens and cost, and all there is to say. Nothing when nothing is known. */
export function conversationTotal({ figures: sent, uncounted }: ConversationUsage): {
  readonly short: string;
  readonly both: string;
  readonly long: string;
} | undefined {
  const figures = addFigures(NO_USAGE, sent);
  const { requests, unpriced, unpricedTokens, costSubscription } = figures;
  if (requests === 0) return undefined;
  const tokens = `${usageText('tokens', figures)} tokens`;
  const isPriced = unpriced < requests;
  return {
    short: `${isPriced ? usageText('cost', figures) : tokens} in all`,
    both: isPriced ? `${tokens} · ${usageText('cost', figures)}` : tokens,
    long: [
      `Since it began, this conversation used ${tokens} in ${usageCount(requests, 'request')}.`,
      ...(isPriced ? [`${costSubscription > 0 ? 'At the prices of the providers’ APIs that is worth' : 'They cost'} ${usageText('cost', figures)}.`] : []),
      ...(unpricedTokens > 0 ? [`${isPriced ? `${usageTokens(unpricedTokens)} of the tokens` : 'They'} have no known price.`] : []),
      ...(uncounted.length > 0 ? [`What ${uncounted.join(' and ')} used in it is not known.`] : []),
    ].join(' '),
  };
}
