/** What stands on the profile about the use of GoodVibes and the other programs, the same in every client. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import { thinkingLevelName } from '@goodvibes/contracts/model-options';
import { usageSlots, type UsageActivity, type UsageCount } from '@goodvibes/contracts/usage';
import { usageCount, usageDate, usageShare, usageTokens, usedOnce, type UsageFact, type UsageMachineState } from './usage-history.ts';

export { UsageActivities, usageMachineLine, type UsageFact, type UsageMachine, type UsageMachineState } from './usage-history.ts';

const DAY_MS = 24 * 60 * 60_000;
const DAYS_IN_WEEK = 7;
/** The weeks of a year, with the one that is running now. */
export const WEEKS_IN_YEAR = 53;
/** How many shades there are beside the one for nothing. */
export const ACTIVITY_LEVELS = 4;

interface DaySum {
  readonly at: number;
  readonly tokens: number;
  readonly requests: number;
  readonly fast: number;
}

export interface JoinedActivity {
  readonly timeZone: string;
  /** Those on which something was used, the oldest first. */
  readonly days: readonly DaySum[];
  readonly longestMs?: number | undefined;
  readonly thinking: readonly UsageCount[];
  readonly skills: readonly UsageCount[];
  readonly plugins: readonly UsageCount[];
}

/** `claude_ai_Gmail` → `Gmail`, `plugin_intel_intel` → `intel`. */
function pluginName(id: string): string {
  const [, plugin, server] = /^plugin_(.+?)_(.+)$/u.exec(id) ?? [];
  const name = plugin === undefined || server === undefined ? id.replace(/^claude_ai_/u, '') : plugin === server ? server : `${plugin} ${server}`;
  return name.replaceAll('_', ' ').trim() || id;
}

function sum(lists: ReadonlyArray<readonly UsageCount[]>, nameOf = (name: string): string => name): UsageCount[] {
  const all = new Map<string, number>();
  for (const { name, count } of lists.flat()) all.set(nameOf(name), (all.get(nameOf(name)) ?? 0) + count);
  return [...all].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** Adds machines up. Each has only the replies that were given on it, while several can read the same records. */
export function joinActivity(states: readonly UsageMachineState<UsageActivity>[], timeZone: string): JoinedActivity | undefined {
  const machines = states.flatMap(({ id, name, history }) => history?.timeZone === timeZone ? [{ id, name, history }] : []);
  if (machines.length === 0) return undefined;
  const days = new Map<number, DaySum>();
  for (const { at, tokens, requests, fast } of usedOnce(machines, (history) => history.days).pick((history) => history.days, (day) => String(day.at))) {
    const known = days.get(at) ?? { at, tokens: 0, requests: 0, fast: 0 };
    days.set(at, { at, tokens: known.tokens + tokens, requests: known.requests + requests, fast: known.fast + fast });
  }
  const replies = machines.map(({ history }) => history.replies);
  const lengths = replies.flatMap(({ longestMs }) => longestMs ?? []);
  return {
    timeZone,
    days: [...days.values()].sort((a, b) => a.at - b.at),
    ...(lengths.length > 0 ? { longestMs: Math.max(...lengths) } : {}),
    thinking: sum(replies.map(({ thinking }) => thinking)),
    skills: sum(replies.map(({ skills }) => skills)),
    plugins: sum(replies.map(({ plugins }) => plugins), pluginName),
  };
}

/** `45s`, `12m 5s`, `3h 20m`, `2d 18h`. */
export function lengthText(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const units: ReadonlyArray<readonly [string, number]> = [['d', 86_400], ['h', 3_600], ['m', 60], ['s', 1]];
  const first = units.findIndex(([, size]) => seconds >= size);
  if (first < 0) return '0s';
  const [unit, size] = units[first]!;
  const next = units[first + 1];
  const rest = next ? Math.floor((seconds % size) / next[1]) : 0;
  return `${Math.floor(seconds / size)}${unit}${next && rest > 0 ? ` ${rest}${next[0]}` : ''}`;
}

interface Streak {
  readonly from: number;
  readonly to: number;
  readonly days: number;
}

/** Days in a row on which something was used. One goes on until a whole day has passed without anything. */
function streaks({ days, timeZone }: JoinedActivity, now: number): { readonly longest?: Streak | undefined; readonly current?: Streak | undefined } {
  const [first] = days;
  if (!first) return {};
  const used = new Set(days.map(({ at }) => at));
  const all = usageSlots({ from: first.at, to: Math.max(now, first.at + 1), timeZone, by: 'day' });
  let longest: Streak | undefined;
  let running: Streak | undefined;
  for (const at of all) {
    if (used.has(at)) {
      running = { from: running?.from ?? at, to: at, days: (running?.days ?? 0) + 1 };
      if (running.days > (longest?.days ?? 0)) longest = running;
    } else if (at !== all.at(-1)) running = undefined;
  }
  return { longest, current: running };
}

export function activityFacts(activity: JoinedActivity, now: number): UsageFact[] {
  const { days, longestMs, timeZone } = activity;
  const [first] = days;
  const peak = days.reduce<DaySum | undefined>((most, day) => day.tokens > (most?.tokens ?? 0) ? day : most, undefined);
  const { longest, current } = streaks(activity, now);
  const date = (at: number): string => usageDate(at, timeZone);
  const span = ({ from, to }: Streak): string => from === to ? date(from) : `${date(from)} to ${date(to)}`;
  return [
    { name: 'Lifetime tokens', value: usageTokens(days.reduce((all, { tokens }) => all + tokens, 0)), ...(first ? { remark: `Since ${date(first.at)}` } : {}) },
    { name: 'Peak tokens', value: usageTokens(peak?.tokens ?? 0), ...(peak ? { remark: `On ${date(peak.at)}` } : {}) },
    { name: 'Longest task', value: longestMs === undefined ? '-' : lengthText(longestMs), remark: 'The reply that took longest' },
    { name: 'Longest streak', value: usageCount(longest?.days ?? 0, 'day'), ...(longest ? { remark: span(longest) } : {}) },
    { name: 'Current streak', value: usageCount(current?.days ?? 0, 'day'), ...(current ? { remark: `Since ${date(current.from)}` } : {}) },
  ];
}

export function activityInsights({ days, thinking, skills }: JoinedActivity): UsageFact[] {
  const requests = days.reduce((all, day) => all + day.requests, 0);
  const fast = days.reduce((all, day) => all + day.fast, 0);
  const replies = thinking.reduce((all, { count }) => all + count, 0);
  const [most] = thinking;
  return [
    { name: 'Fast mode', value: `${usageShare(fast, requests)} of requests` },
    { name: 'Most used thinking level', value: most ? `${thinkingLevelName(most.name || 'default')} · ${usageShare(most.count, replies)}` : '-' },
    { name: 'Skills explored', value: skills.length.toLocaleString() },
    { name: 'Total skills used', value: skills.reduce((all, { count }) => all + count, 0).toLocaleString() },
  ];
}

export const ACTIVITY_VIEWS = ['daily', 'weekly', 'cumulative'] as const;
export type ActivityView = (typeof ACTIVITY_VIEWS)[number];
export const ACTIVITY_VIEW_NAMES: Readonly<Record<ActivityView, string>> = { daily: 'Daily', weekly: 'Weekly', cumulative: 'Cumulative' };

export interface ActivityCell {
  readonly at: number;
  /** From 0 for nothing to `ACTIVITY_LEVELS`. */
  readonly level: number;
  /** All there is to say of it. */
  readonly text: string;
}

export interface ActivityWeek {
  /** The month that begins in it, where there is room for its name. */
  readonly month?: string | undefined;
  /** From Sunday on; those that are still to come are missing. */
  readonly days: readonly ActivityCell[];
}

/** The weeks up to today. By the week, all days of one have the same shade. */
export function activityCalendar({ days, timeZone }: JoinedActivity, view: ActivityView, now: number, weeks = WEEKS_IN_YEAR): readonly ActivityWeek[] {
  const today = usageSlots({ from: now, to: now + 1, timeZone, by: 'day' })[0]!;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(now));
  // From the middle of a day, an hour of summer time more or less does not lead into another one.
  const from = today + DAY_MS / 2 - (weekday + (weeks - 1) * DAYS_IN_WEEK) * DAY_MS;
  const all = usageSlots({ from, to: now + 1, timeZone, by: 'day' });
  const used = new Map(days.map(({ at, tokens }) => [at, tokens]));
  const columns = Array.from({ length: Math.ceil(all.length / DAYS_IN_WEEK) }, (_, week) => all.slice(week * DAYS_IN_WEEK, (week + 1) * DAYS_IN_WEEK));

  let before = days.reduce((sumBefore, { at, tokens }) => at < all[0]! ? sumBefore + tokens : sumBefore, 0);
  const amounts = columns.map((column) => {
    const byDay = column.map((at) => used.get(at) ?? 0);
    if (view === 'daily') return byDay;
    if (view === 'weekly') return byDay.map(() => byDay.reduce((sumOfWeek, tokens) => sumOfWeek + tokens, 0));
    return byDay.map((tokens) => { before += tokens; return before; });
  });

  // One very long day would leave all others the same pale shade, so it goes by how many were less
  const inOrder = (view === 'weekly' ? amounts.map(([week = 0]) => week) : amounts.flat()).filter((tokens) => tokens > 0).sort((a, b) => a - b);
  const levels = new Map(inOrder.map((tokens, index) => [tokens, Math.ceil((index + 1) / inOrder.length * ACTIVITY_LEVELS)]));
  const levelOf = (tokens: number): number => view === 'cumulative' ? Math.ceil(tokens / Math.max(1, before) * ACTIVITY_LEVELS) : levels.get(tokens) ?? 0;

  const textOf = (at: number, sunday: number, tokens: number): string => {
    const amount = tokens > 0 ? `${usageTokens(tokens)} tokens` : 'Nothing';
    if (view === 'daily') return `${amount} on ${usageDate(at, timeZone)}`;
    return view === 'weekly' ? `${amount} in the week from ${usageDate(sunday, timeZone)}` : `${amount} up to ${usageDate(at, timeZone)}`;
  };
  const monthOf = new Intl.DateTimeFormat(DATE_LANGUAGE, { timeZone, month: 'short' });
  const months = columns.map(([sunday]) => monthOf.format(sunday));
  return columns.map((column, week) => {
    const isNew = week > 0 ? months[week] !== months[week - 1] : months[1] === months[0] && months[2] === months[0];
    return {
      // The last column has no room beside it for a name
      ...(isNew && week < columns.length - 1 ? { month: months[week] } : {}),
      days: column.map((at, day) => ({ at, level: levelOf(amounts[week]![day]!), text: textOf(at, column[0]!, amounts[week]![day]!) })),
    };
  });
}
