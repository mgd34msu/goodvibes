/**
 * What the agent programs and GoodVibes' own agent have used over time. Without zod, so the web app's
 * first load stays small.
 */
import { PROGRAM_NAMES, type DriverId, type ProgramSwitch } from './programs.ts';

/** The programs that keep records of their own. The others are counted from what GoodVibes noted itself. */
export const RECORDING_PROGRAMS = ['claude-code', 'codex', 'opencode', 'muse', 'antigravity'] as const satisfies readonly DriverId[];

export type RecordingProgram = (typeof RECORDING_PROGRAMS)[number];

/**
 * Programs that never delete a conversation by themselves, so nothing is missing before their first one. Claude
 * Code deletes the ones it has not touched for some time, and GoodVibes did not always note its own replies.
 */
export const KEEPS_ALL_RECORDS: ReadonlySet<string> = new Set<RecordingProgram>(['codex', 'opencode', 'muse', 'antigravity']);

/** Whether GoodVibes counts what a program has used. */
export function usageSwitch(program: RecordingProgram): ProgramSwitch {
  const name = PROGRAM_NAMES[program];
  return {
    key: `drivers.${program}.readUsage`,
    label: name,
    description: `The usage history counts what ${name} used, here and in its own app.`,
    isOnByDefault: true,
  };
}

export const USAGE_SWITCHES: readonly ProgramSwitch[] = RECORDING_PROGRAMS.map(usageSwitch);

export type UsageSpeed = 'standard' | 'fast' | 'ultrafast';

/** Tokens, and what they cost in US dollars. */
export const USAGE_FIGURES = [
  'requests',
  /** New input, which did not come from the cache. */
  'input',
  'cacheRead',
  'cacheWrite',
  /** Contains `thinking`. */
  'output',
  'thinking',
  'costInput',
  'costCacheRead',
  'costCacheWrite',
  'costOutput',
  /** A sum the program wrote down whose parts nobody knows. */
  'costUndivided',
  /** The part of the cost that a subscription paid. */
  'costSubscription',
  /** What the tokens from the cache would have cost more as new input. */
  'saved',
  /** Tokens from the cache for which that is not known. */
  'savedUnknown',
  /** What a faster speed cost more than the standard one. */
  'speedExtra',
  /** Requests at a faster speed for which that is not known. */
  'speedExtraUnknown',
  /** Requests without a known price, and their tokens. */
  'unpriced',
  'unpricedTokens',
] as const;

export type UsageFigures = Readonly<Record<(typeof USAGE_FIGURES)[number], number>>;

/** A figure that is 0 is left out on the way. */
export type SentFigures = Partial<UsageFigures>;

export const NO_USAGE: UsageFigures = Object.freeze(
  Object.fromEntries(USAGE_FIGURES.map((name) => [name, 0])) as Record<(typeof USAGE_FIGURES)[number], number>,
);

export function addFigures(sum: UsageFigures, more: SentFigures): UsageFigures {
  const together = { ...sum };
  for (const name of USAGE_FIGURES) together[name] += more[name] ?? 0;
  return together;
}

export function sumFigures(all: Iterable<SentFigures>): UsageFigures {
  const sum = { ...NO_USAGE };
  for (const figures of all) {
    for (const name of USAGE_FIGURES) sum[name] += figures[name] ?? 0;
  }
  return sum;
}

export function sentFigures(figures: UsageFigures): SentFigures {
  return Object.fromEntries(USAGE_FIGURES.filter((name) => figures[name] !== 0).map((name) => [name, figures[name]]));
}

/** Everything that was processed: new input, from the cache, into the cache, and output. */
export function allTokens(figures: SentFigures): number {
  return (figures.input ?? 0) + (figures.cacheRead ?? 0) + (figures.cacheWrite ?? 0) + (figures.output ?? 0);
}

export function wholeCost(figures: SentFigures): number {
  return (figures.costInput ?? 0) + (figures.costCacheRead ?? 0) + (figures.costCacheWrite ?? 0)
    + (figures.costOutput ?? 0) + (figures.costUndivided ?? 0);
}

/** Whose use it is: a program, and the folder its records are in. Two services that read one folder name the same one. */
export interface UsageOwner {
  /** As `programKey` names it: `claude-code`, `native`, `acp:gemini-cli`. */
  readonly program: string;
  /** Missing for what GoodVibes noted itself. */
  readonly source?: string | undefined;
}

export interface UsageRow extends UsageOwner, SentFigures {
  /** The beginning of the day or hour. */
  readonly at: number;
  readonly model: string;
  readonly speed: UsageSpeed;
}

export interface UsageProject extends UsageOwner, SentFigures {
  /** Missing when the records do not name one. */
  readonly folder?: string | undefined;
  /** What GoodVibes calls the project with this folder. */
  readonly name?: string | undefined;
  readonly conversations: number;
}

export interface UsageConversation extends UsageOwner, SentFigures {
  /** The program's own id. */
  readonly id: string;
  /** The conversation in GoodVibes, when it was held here. */
  readonly sessionId?: string | undefined;
  readonly title?: string | undefined;
  readonly folder?: string | undefined;
  readonly lastAt: number;
}

export interface UsageSourceCount extends UsageOwner {
  readonly conversations: number;
}

/**
 * How a program's records were read. `none`: there are none. `unknownForm`: this version of the program
 * writes them in a way GoodVibes does not know.
 */
export type UsageProgramStatus = 'read' | 'none' | 'off' | 'unreadable' | 'unknownForm';

export interface UsageProgramState {
  readonly program: string;
  readonly name: string;
  readonly status: UsageProgramStatus;
  /** Nothing the program used since then is missing, as far as its records go. */
  readonly completeSince?: number | undefined;
  /** When its records were last gone through. */
  readonly readAt?: number | undefined;
  readonly unreadFiles: number;
  readonly unreadLines: number;
  readonly folders: readonly string[];
}

export interface UsageRequest {
  readonly from: number;
  readonly to: number;
  readonly timeZone: string;
  readonly by: 'hour' | 'day';
}

/** Files gone through and files to go through. */
export interface UsageReadingProgress {
  readonly done: number;
  readonly all: number;
}

export interface UsageHistory extends UsageRequest {
  /** Names this answer. A client that has it already is only told `unchanged`. */
  readonly mark: string;
  readonly programs: readonly UsageProgramState[];
  /** While the records are being read. */
  readonly reading?: UsageReadingProgress | undefined;
  /** The figures of this period are whole; older records may still be being read. */
  readonly isPeriodRead: boolean;
  readonly rows: readonly UsageRow[];
  readonly counts: readonly UsageSourceCount[];
  readonly projects: readonly UsageProject[];
  /** The ones that used most. */
  readonly conversations: readonly UsageConversation[];
  /** Models the user leaves out of all figures. */
  readonly leftOutModels: readonly string[];
}

export type UsageAnswer =
  | UsageHistory
  | (Pick<UsageHistory, 'mark' | 'programs' | 'reading' | 'isPeriodRead'> & { readonly unchanged: true });

/** What one program used on one day. */
export interface UsageDay extends UsageOwner {
  /** The beginning of the day. */
  readonly at: number;
  readonly tokens: number;
  readonly requests: number;
  /** The requests at a faster speed than the standard one. */
  readonly fast: number;
}

export interface UsageCount {
  readonly name: string;
  readonly count: number;
}

/** What the replies on one machine come to since GoodVibes counts them, also those in chats that are deleted. */
export interface UsageReplies {
  /** How long the longest one took. */
  readonly longestMs?: number | undefined;
  /** How many were given at each thinking level. */
  readonly thinking: readonly UsageCount[];
  readonly skills: readonly UsageCount[];
  /** Calls of the tools of each plugin and MCP server. */
  readonly plugins: readonly UsageCount[];
}

/** Everything that was used, day by day since the first record. */
export interface UsageActivity extends Pick<UsageHistory, 'mark' | 'programs' | 'reading' | 'isPeriodRead'> {
  readonly timeZone: string;
  readonly days: readonly UsageDay[];
  readonly replies: UsageReplies;
}

export type UsageActivityAnswer = UsageActivity | (Omit<UsageActivity, 'timeZone' | 'days'> & { readonly unchanged: true });

/** US dollars for a million tokens. */
export interface ModelRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number | undefined;
  readonly cacheWrite?: number | undefined;
}

/** What the user says a model costs: prices of its own, or those of another model. */
export type OwnPrice =
  | { readonly model: string; readonly rates: ModelRates }
  | { readonly model: string; readonly sameAs: string };

export interface UsagePrices {
  readonly own: readonly OwnPrice[];
  /** The models in the history, with their price in the list if it has one. */
  readonly models: ReadonlyArray<{ readonly model: string; readonly listed?: ModelRates | undefined }>;
  /** When the list was fetched. */
  readonly listedAt?: number | undefined;
}

/** `estimated`: worked out from the tokens, because the program never said it. `incomplete`: nobody knows the price of some of it. */
export const COST_KINDS = ['estimated', 'incomplete'] as const;

/** What something cost in US dollars. */
export interface Cost {
  /** Missing when nobody knows it. */
  readonly costUsd?: number | undefined;
  /** Missing for a cost that is known and whole. */
  readonly costIs?: (typeof COST_KINDS)[number] | undefined;
}

export function addCosts(...costs: readonly Cost[]): Cost {
  const known = costs.filter(({ costUsd }) => costUsd !== undefined);
  if (known.length === 0) return {};
  const costIs = known.some((cost) => cost.costIs === 'incomplete') ? 'incomplete' : known.find((cost) => cost.costIs)?.costIs;
  return { costUsd: known.reduce((sum, { costUsd = 0 }) => sum + costUsd, 0), ...(costIs ? { costIs } : {}) };
}

/** `~$0.0123` for a cost that was worked out, `$0.0123+` for one that some of it is missing in. */
export function costText({ costUsd, costIs }: Cost, dollars = (usd: number): string => `$${usd.toFixed(4)}`): string | undefined {
  if (costUsd === undefined) return undefined;
  return `${costIs === 'estimated' ? '~' : ''}${dollars(costUsd)}${costIs === 'incomplete' ? '+' : ''}`;
}

/** What one conversation used since it began. */
export interface ConversationUsage {
  readonly figures: SentFigures;
  /** The programs in it whose use is not known, by name. */
  readonly uncounted: readonly string[];
}

const QUARTER_MS = 15 * 60_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

interface LocalTime {
  readonly date: string;
  readonly msOfDay: number;
}

function localClock(timeZone: string): (at: number) => LocalTime {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  return (at) => {
    const parts = new Map(format.formatToParts(at).map(({ type, value }) => [type, value]));
    const number = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.get(type));
    return {
      date: `${parts.get('year')}-${parts.get('month')}-${parts.get('day')}`,
      msOfDay: ((number('hour') * 60 + number('minute')) * 60 + number('second')) * 1000 + (at % 1000),
    };
  };
}

/** The first moment of the day `at` lies in. Where the clocks change at midnight, that is not 0:00. */
function dayStart(at: number, clock: (at: number) => LocalTime): number {
  const { date, msOfDay } = clock(at);
  let start = at - msOfDay;
  while (clock(start).date !== date) start += QUARTER_MS;
  while (clock(start - QUARTER_MS).date === date) start -= QUARTER_MS;
  return start;
}

/** Where each day or hour of a period begins, in the given time zone. */
export function usageSlots({ from, to, timeZone, by }: UsageRequest): readonly number[] {
  const clock = localClock(timeZone);
  const slots: number[] = [];
  if (by === 'hour') {
    for (let at = from - (clock(from).msOfDay % HOUR_MS); at < to; at += HOUR_MS) slots.push(at);
    return slots;
  }
  for (let at = dayStart(from, clock); at < to; at = dayStart(at + DAY_MS + DAY_MS / 4, clock)) slots.push(at);
  return slots;
}

export const USAGE_PERIODS = ['24h', '7d', '30d', '90d'] as const;

export type UsagePeriod = (typeof USAGE_PERIODS)[number];

export const USAGE_PERIOD_NAMES: Readonly<Record<UsagePeriod, string>> = {
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
  '90d': '90 days',
};

/** The past 24 hours by the hour, or the past days by the day; the one that is running now is the last. */
export function usagePeriod(period: UsagePeriod, now: number, timeZone: string): UsageRequest {
  const clock = localClock(timeZone);
  if (period === '24h') {
    const thisHour = now - (clock(now).msOfDay % HOUR_MS);
    return { from: thisHour - 23 * HOUR_MS, to: thisHour + HOUR_MS, timeZone, by: 'hour' };
  }
  const daysBefore = Number.parseInt(period, 10) - 1;
  const today = dayStart(now, clock);
  // From the middle of a day, an hour of summer time more or less does not lead into another one.
  const from = dayStart(today - daysBefore * DAY_MS + DAY_MS / 2, clock);
  return { from, to: dayStart(today + DAY_MS + DAY_MS / 4, clock), timeZone, by: 'day' };
}
