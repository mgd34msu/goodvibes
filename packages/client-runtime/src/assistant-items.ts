/** Something on the list of the assistant while a person writes it, for both apps. */
import type { AssistantItem, SaveItem } from '@goodvibes/contracts';
import { dueAt } from './assistant-text.ts';

export interface ItemDraft {
  readonly title: string;
  readonly note: string;
  /** `YYYY-MM-DD`, or empty. */
  readonly day: string;
  /** `HH:MM` on that day, or empty. */
  readonly time: string;
}

export const NEW_ITEM: ItemDraft = { title: '', note: '', day: '', time: '' };

const two = (n: number): string => String(n).padStart(2, '0');
const dayOf = (at: Date): string => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;

/** On this device's clock. */
export function itemDraft({ title, note = '', due }: AssistantItem): ItemDraft {
  if (due === undefined) return { ...NEW_ITEM, title, note };
  const at = new Date(dueAt(due));
  return { title, note, day: dayOf(at), time: due.includes('T') ? `${two(at.getHours())}:${two(at.getMinutes())}` : '' };
}

/** Whether the calendar has it. `Date` makes another day of one that it lacks, such as February 31. */
function isDay(day: string): boolean {
  const at = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(`${day}T`);
}

/** Why it can't be saved yet, as a sentence without its period. */
export function itemProblem({ title, day, time }: ItemDraft): string | undefined {
  if (!title.trim()) return 'Say what it is about';
  if (day && !isDay(day)) return 'The day is written like 2027-01-31';
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return 'The time is written like 09:30';
  if (time && !day) return 'Choose the day this time is on';
  return undefined;
}

/** The moment with the offset this device has at that time. */
function momentOf(day: string, time: string): string {
  const offset = -new Date(`${day}T${time}:00`).getTimezoneOffset();
  const [hours, minutes] = [Math.floor(Math.abs(offset) / 60), Math.abs(offset) % 60];
  return `${day}T${time}:00${offset < 0 ? '-' : '+'}${two(hours)}:${two(minutes)}`;
}

/** What is sent for it. Of one that is there already, what the form has no field for stays as it is. */
export function itemToSave({ title, note, day, time }: ItemDraft, before?: AssistantItem): SaveItem {
  return {
    ...(before ? { id: before.id } : {}),
    title: title.trim(),
    ...(note.trim() ? { note: note.trim() } : {}),
    ...(day ? { due: time ? momentOf(day, time) : day } : {}),
    ...(before?.lookAt === undefined ? {} : { lookAt: before.lookAt }),
    ...(before?.project === undefined ? {} : { project: before.project }),
  };
}
