/** Dates to remember, the gifts there were for them, and plans: how the apps show, load and save them. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import { monthFormat } from '@goodvibes/contracts/month-names';
import type { GoodVibesClient } from './client.ts';
import type { ProgramRpcCall } from './program-models.ts';

type Caller = Pick<GoodVibesClient, 'call'>;

export type OccasionKind = 'birthday' | 'anniversary' | 'holiday' | 'other';
export type OccasionReminders = 'gift-giving' | 'remember-only' | 'neither';

export interface Occasion {
  readonly id: string;
  readonly title: string;
  readonly kind: OccasionKind;
  readonly month: number;
  readonly day: number;
  readonly year?: number | undefined;
  readonly notes?: string | undefined;
  readonly actionKind: OccasionReminders;
  /** False while `actionKind` is only what fits its kind and name. */
  readonly isReminderChosen: boolean;
  /** The person's own birthday or anniversary. */
  readonly isOwn: boolean;
}

export interface OccasionGift {
  readonly id: string;
  readonly year: number;
  readonly item: string;
  readonly priceUsd?: number | undefined;
  readonly notes?: string | undefined;
}

export interface OccasionPlan {
  readonly id: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso?: string | undefined;
  readonly destination?: string | undefined;
  readonly notes?: string | undefined;
}

export interface Occasions {
  readonly occasions: readonly Occasion[];
  readonly plans: readonly OccasionPlan[];
}

export const OCCASION_KINDS: Readonly<Record<OccasionKind, string>> = {
  birthday: 'Birthday',
  anniversary: 'Anniversary',
  holiday: 'Holiday',
  other: 'Something else',
};

/** When GoodVibes brings a date up. */
export const OCCASION_REMINDERS: Readonly<Record<OccasionReminders, string>> = {
  'gift-giving': 'From two weeks before, for a gift',
  'remember-only': 'From three days before',
  neither: 'Never',
};
/** For a new date nobody has chosen that for. */
export const REMINDERS_BY_ITSELF = 'As fits its kind and name';

/** What the page of the dates says about that. */
export const broughtUpText = ({ actionKind, isReminderChosen, isOwn }: Occasion): string =>
  isOwn && !isReminderChosen && actionKind !== 'neither'
    ? "GoodVibes doesn't bring it up: it is your own date, and you chose no reminder for it"
    : `GoodVibes brings it up: ${OCCASION_REMINDERS[actionKind].toLowerCase()}`;

/** It comes on the same day of the Gregorian calendar each year, which is another day of another calendar in some years. */
const DAY = monthFormat({ month: 'long', day: 'numeric', timeZone: 'UTC' });
const WHOLE_DAY = new Intl.DateTimeFormat(DATE_LANGUAGE, { dateStyle: 'long', timeZone: 'UTC' });

/** The day of a date, with its year where that is known. */
export const occasionDay = ({ month, day, year }: Pick<Occasion, 'month' | 'day' | 'year'>): string =>
  (year === undefined ? DAY : WHOLE_DAY).format(Date.UTC(year ?? 2024, month - 1, day));

/** A date whose reminder is due, until the user has acknowledged it. */
export interface OccasionReminder extends Pick<Occasion, 'id' | 'title' | 'month' | 'day'> {
  readonly daysUntil: number;
  /** The year it comes in. */
  readonly targetYear: number;
  /** Each stage has a reminder of its own. */
  readonly cadenceStage: string;
}

export const whenItComes = ({ daysUntil }: Pick<OccasionReminder, 'daysUntil'>): string =>
  daysUntil === 0 ? 'today' : daysUntil === 1 ? 'tomorrow' : `in ${daysUntil} days`;

export function reminderText(reminder: OccasionReminder): string {
  const { title, daysUntil, cadenceStage } = reminder;
  const day = daysUntil > 1 ? `, on ${occasionDay({ month: reminder.month, day: reminder.day })}` : '';
  const gift = cadenceStage === 'plan_gift' ? ' Time to think of a gift.' : cadenceStage === 'order_gift' ? ' Time to get the gift.' : '';
  return `${title} is ${whenItComes(reminder)}${day}.${gift}`;
}

const reminderOf = ({ id, targetYear, cadenceStage }: OccasionReminder): Record<string, unknown> =>
  ({ occasionId: id, year: targetYear, stage: cadenceStage });

export const loadReminders = async (client: Caller): Promise<readonly OccasionReminder[]> =>
  (await client.call<{ due?: readonly OccasionReminder[] }>('occasions.sweepDue', {})).due ?? [];

/** To be called once they are on the screen and somebody is there: then no device has to be told of them any more. */
export const noteRemindersShown = (client: { readonly call: ProgramRpcCall }, reminders: readonly OccasionReminder[]): Promise<unknown> =>
  client.call('occasions.shown', { reminders: reminders.map(reminderOf) });

/** The next reminder of that date still comes. */
export const acknowledgeReminder = (client: Caller, reminder: OccasionReminder): Promise<unknown> =>
  client.call('occasions.ack', reminderOf(reminder));

/** The days of a plan, from the first to the last. */
export function planDays({ startIso, endIso }: Pick<OccasionPlan, 'startIso' | 'endIso'>): string {
  const first = WHOLE_DAY.format(Date.parse(startIso));
  const last = endIso ? WHOLE_DAY.format(Date.parse(endIso)) : first;
  return last === first ? first : `${first} to ${last}`;
}

/** The dates in the order they come next, from today on. */
export function comingOccasions(occasions: readonly Occasion[], today: Date): readonly Occasion[] {
  const now = (today.getMonth() + 1) * 100 + today.getDate();
  const place = ({ month, day }: Occasion): number => month * 100 + day + (month * 100 + day < now ? 1200 : 0);
  return [...occasions].sort((a, b) => place(a) - place(b));
}

export const giftPrice = ({ priceUsd }: Pick<OccasionGift, 'priceUsd'>): string | undefined => (priceUsd === undefined ? undefined : `$${priceUsd.toFixed(2)}`);

export async function loadOccasions(client: Caller): Promise<Occasions> {
  const [{ occasions = [] }, { plans = [] }] = await Promise.all([
    client.call<Partial<Pick<Occasions, 'occasions'>>>('occasions.list', {}),
    client.call<Partial<Pick<Occasions, 'plans'>>>('occasions.plans.list', {}),
  ]);
  return { occasions, plans };
}

export const loadGifts = async (client: Caller, occasionId: string): Promise<readonly OccasionGift[]> =>
  (await client.call<{ gifts?: readonly OccasionGift[] }>('occasions.gifts.list', { occasionId })).gifts ?? [];

/** What a person fills in about a date. */
export interface OccasionDraft {
  readonly title: string;
  readonly kind: OccasionKind;
  readonly month: string;
  readonly day: string;
  /** Missing until somebody chose it. */
  readonly actionKind?: OccasionReminders | undefined;
  readonly notes: string;
}

export const NEW_OCCASION: OccasionDraft = { title: '', kind: 'birthday', month: '', day: '', notes: '' };

export const occasionDraft = ({ title, kind, month, day, actionKind, isReminderChosen, notes = '' }: Occasion): OccasionDraft =>
  ({ title, kind, month: String(month), day: String(day), ...(isReminderChosen ? { actionKind } : {}), notes });

export function occasionProblem({ title, month, day }: OccasionDraft): string | undefined {
  if (!title.trim()) return 'Enter what it is';
  if (!month.trim() || !day.trim()) return 'Enter the month and the day';
  // A leap year has every day there is.
  const at = new Date(Date.UTC(2024, Number(month) - 1, Number(day)));
  return at.getUTCMonth() + 1 === Number(month) && at.getUTCDate() === Number(day) ? undefined : 'There is no such day';
}

/** Saves a new date, or with an id what is different about that one now. */
export async function saveOccasion(client: Caller, { title, kind, month, day, actionKind, notes }: OccasionDraft, id?: string): Promise<void> {
  await client.call(id === undefined ? 'occasions.save' : 'occasions.edit', {
    ...(id === undefined ? {} : { id }),
    title: title.trim(),
    kind,
    month: Number(month),
    day: Number(day),
    ...(actionKind ? { actionKind } : {}),
    ...(id !== undefined || notes.trim() ? { notes: notes.trim() } : {}),
  });
}

export interface GiftDraft {
  readonly year: string;
  readonly item: string;
  readonly price: string;
  readonly notes: string;
}

export const newGift = (): GiftDraft => ({ year: String(new Date().getFullYear()), item: '', price: '', notes: '' });

export const giftDraft = ({ year, item, priceUsd, notes = '' }: OccasionGift): GiftDraft =>
  ({ year: String(year), item, price: priceUsd === undefined ? '' : String(priceUsd), notes });

export function giftProblem({ year, item, price }: GiftDraft): string | undefined {
  if (!item.trim()) return 'Enter what the gift is';
  if (!/^[1-9]\d{3}$/.test(year.trim())) return 'Enter the year with four digits';
  return Number.isFinite(Number(price)) && Number(price) >= 0 ? undefined : 'The price is a number';
}

/** Notes a new gift for this date. */
export async function addGift(client: Caller, occasionId: string, { year, item, price, notes }: GiftDraft): Promise<void> {
  await client.call('occasions.gifts.add', {
    occasionId,
    year: Number(year),
    item: item.trim(),
    ...(price.trim() ? { priceUsd: Number(price) } : {}),
    ...(notes.trim() ? { notes: notes.trim() } : {}),
  });
}

export async function changeGift(client: Caller, { id }: Pick<OccasionGift, 'id'>, { year, item, price, notes }: GiftDraft): Promise<void> {
  await client.call('occasions.gifts.edit', {
    id, year: Number(year), item: item.trim(), priceUsd: price.trim() ? Number(price) : null, notes: notes.trim(),
  });
}

/** `deleted` is false when it was gone already. */
export const deleteGift = (client: Caller, { id }: Pick<OccasionGift, 'id'>): Promise<{ readonly deleted: boolean }> =>
  client.call<{ readonly deleted: boolean }>('occasions.gifts.delete', { id });

export interface PlanDraft {
  readonly title: string;
  /** Such as `2027-03-08`. */
  readonly first: string;
  readonly last: string;
  readonly destination: string;
  readonly notes: string;
}

export const NEW_PLAN: PlanDraft = { title: '', first: '', last: '', destination: '', notes: '' };

const dayOf = (iso: string): string => iso.slice(0, 10);

export const planDraft = ({ title, startIso, endIso, destination = '', notes = '' }: OccasionPlan): PlanDraft =>
  ({ title, first: dayOf(startIso), last: endIso ? dayOf(endIso) : '', destination, notes });

export function planProblem({ title, first, last }: PlanDraft): string | undefined {
  if (!title.trim()) return 'Enter what it is';
  if (!first) return 'Enter the first day';
  return last && last < first ? 'The last day is before the first' : undefined;
}

export async function savePlan(client: Caller, { title, first, last, destination, notes }: PlanDraft): Promise<void> {
  await client.call('occasions.plans.save', {
    title: title.trim(),
    startIso: first,
    ...(last ? { endIso: last } : {}),
    ...(destination.trim() ? { destination: destination.trim() } : {}),
    ...(notes.trim() ? { notes: notes.trim() } : {}),
  });
}

/** A plan can have been saved with the time of day, which the apps don't show. It keeps that on another day too. */
export async function changePlan(client: Caller, { id, startIso, endIso }: OccasionPlan, { title, first, last, destination, notes }: PlanDraft): Promise<void> {
  const start = `${first}${startIso.slice(10)}`;
  const end = `${last}${endIso?.slice(10) ?? ''}`;
  await client.call('occasions.plans.edit', {
    id,
    title: title.trim(),
    startIso: start,
    endIso: last ? (end < start ? last : end) : null,
    destination: destination.trim(),
    notes: notes.trim(),
  });
}

/** `deleted` is false when it was gone already. */
export const deletePlan = (client: Caller, { id }: Pick<OccasionPlan, 'id'>): Promise<{ readonly deleted: boolean }> =>
  client.call<{ readonly deleted: boolean }>('occasions.plans.delete', { id });
