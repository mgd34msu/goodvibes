/** The dates of an event as the calendar gives them. An all-day event runs from 00:00:00Z of its first date to 23:59:59Z of its last. */
export interface EventDates {
  readonly startIso: string;
  readonly endIso: string;
  readonly allDay?: boolean | undefined;
}

/** The time zone this device is in. */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** A moment as a `datetime-local` field wants it: the date and time on this device's clock, without a zone. */
export function localDateTimeInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** When an event is, for the reader: the time on this device's clock, or the dates of an all-day event, which no clock moves. */
export function eventWhen(ev: EventDates): string {
  if (!ev.allDay) return new Date(ev.startIso).toLocaleString();
  const date = (iso: string): string => new Date(iso).toLocaleDateString(undefined, { timeZone: 'UTC' });
  const first = date(ev.startIso);
  const last = date(ev.endIso);
  return first === last ? `${first}, all day` : `${first} – ${last}, all day`;
}

/** The days of a month (0 to 11) an event is marked on: the day it starts, and every day it lasts when it is all day. */
export function eventDaysInMonth(ev: EventDates, year: number, month: number): number[] {
  if (!ev.allDay) {
    const start = new Date(ev.startIso);
    return start.getFullYear() === year && start.getMonth() === month ? [start.getDate()] : [];
  }
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Array.from({ length: daysInMonth }, (_, i) => i + 1).filter((day) => {
    const dayMs = Date.UTC(year, month, day);
    return dayMs >= Date.parse(ev.startIso) && dayMs <= Date.parse(ev.endIso);
  });
}
