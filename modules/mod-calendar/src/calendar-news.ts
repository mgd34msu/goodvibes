/**
 * What has come, changed or gone in the connected calendars and the feeds since they were first read. The events a calendar
 * had by then, those of a time nobody had read before, and what was changed here are no news.
 */
import type { CalendarEventRecord } from './index.ts';

export interface CalendarNews {
  readonly what: 'new' | 'changed' | 'gone';
  readonly event: CalendarEventRecord;
  /** How it was before, for one that has `changed`. */
  readonly before?: CalendarEventRecord | undefined;
  /** What has happened, as an agent reads it. */
  readonly text: string;
}

interface Note extends Omit<CalendarNews, 'text'> {
  /** The id of the series, or of the event itself. */
  readonly series: string;
  /** One date of a series that is stored beside it, and not the series. */
  readonly isDate: boolean;
}

interface Found extends Note {
  /** Everything it stands for, itself included. */
  readonly ids: Set<string>;
}

/** So many dates are named of those a series has lost or got. */
const DATES_NAMED = 10;

const isSeries = ({ rrule, rdates }: CalendarEventRecord): boolean => Boolean(rrule) || (rdates?.length ?? 0) > 0;

/** Whether somebody who reads the calendar sees the same event. */
function looksTheSame(a: CalendarEventRecord, b: CalendarEventRecord): boolean {
  const seen = ({ title, startIso, endIso, allDay, location, cancelled, rrule, rdates, exdates }: CalendarEventRecord): string =>
    JSON.stringify([title, startIso, endIso, allDay ?? false, location ?? '', cancelled ?? false, rrule ?? '', rdates ?? [], exdates ?? []]);
  return seen(a) === seen(b);
}

/** Its dates are at other times now, so those that were changed one by one belong to nothing any more. */
const isMovedSeries = ({ what, event, before, isDate }: Note): boolean =>
  what === 'changed' && !isDate && before !== undefined && isSeries(before) && (before.startIso !== event.startIso || before.rrule !== event.rrule);

const withoutDates = (series: CalendarEventRecord): CalendarEventRecord => ({ ...series, rdates: undefined, exdates: undefined });

const notAmong = (dates: readonly string[] = [], others: readonly string[] = []): string[] => dates.filter((iso) => !others.includes(iso));

const howOften = ({ rrule, rdates }: CalendarEventRecord): string =>
  (rrule ? `It repeats by the rule ${rrule}.` : rdates?.length ? 'It is on dates of its own choice.' : 'It doesn\'t repeat.');

export class NewsOfCalendars {
  private notes: Note[] = [];
  /** The changed dates that are gone, by the time their series had for them. */
  private readonly goneDates = new Set<string>();

  constructor(
    private readonly tell: (news: readonly CalendarNews[]) => void,
    private readonly around: {
      /** An event that is over is no news any more. */
      readonly isStillToCome: (event: CalendarEventRecord) => boolean;
      /** Whether its calendar was read before in the time the event is in. */
      readonly wasTimeRead: (event: CalendarEventRecord) => boolean;
      /** The id of the series a date belongs to. */
      readonly seriesOf: (event: CalendarEventRecord) => string;
      /** A changed date as its series has it. Undefined when the series doesn't have that date, or isn't here. */
      readonly asPlanned: (date: CalendarEventRecord) => CalendarEventRecord | undefined;
      /** The date of a series that starts then. Undefined when it has none. */
      readonly dateAt: (series: CalendarEventRecord, startIso: string) => CalendarEventRecord | undefined;
      /** The next date of a series. Undefined when none is still to come. */
      readonly nextDate: (series: CalendarEventRecord) => CalendarEventRecord | undefined;
      readonly describe: (events: readonly CalendarEventRecord[]) => string;
    },
  ) {}

  stored(event: CalendarEventRecord, before: CalendarEventRecord | undefined): void {
    const isDate = event.recurrenceId !== undefined;
    if (before) {
      if (!looksTheSame(before, event)) this.note({ what: 'changed', event, before }, isDate);
      return;
    }
    // One date of a series that was changed is stored beside the series, which still has it as it was.
    const planned = isDate ? this.around.asPlanned(event) : undefined;
    if (planned ? looksTheSame(planned, event) : event.cancelled) return;
    if (this.wasRead(event) || (planned && this.wasRead(planned))) this.note({ what: isDate ? 'changed' : 'new', event, before: planned }, isDate);
  }

  gone(event: CalendarEventRecord): void {
    const isDate = event.recurrenceId !== undefined;
    // Without the change, the date is again as its series has it.
    const planned = isDate ? this.around.asPlanned(event) : undefined;
    const series = this.around.seriesOf(event);
    if (planned) {
      if (!looksTheSame(planned, event)) this.note({ what: 'changed', event: planned, before: event }, true, series);
      return;
    }
    if (isDate) this.goneDates.add(`${series}\0${event.recurrenceId}`);
    if (!event.cancelled) this.note({ what: 'gone', event }, isDate, series);
  }

  private wasRead(event: CalendarEventRecord): boolean {
    const { wasTimeRead, nextDate } = this.around;
    if (wasTimeRead(event)) return true;
    // A series can have begun long before the time that is read.
    const next = isSeries(event) ? nextDate(event) : undefined;
    return next !== undefined && wasTimeRead(next);
  }

  private note(news: Omit<CalendarNews, 'text'>, isDate: boolean, series = this.around.seriesOf(news.event)): void {
    const { isStillToCome } = this.around;
    const { what, event, before } = news;
    if (!isStillToCome(event) && !(before && isStillToCome(before))) return;
    this.notes.push({ what, event, before, series, isDate });
  }

  /** The dates of a series can come one by one. The first of them stands for all. */
  private together(): Found[] {
    const { notes } = this;
    // What becomes of its changed dates goes without saying when a whole series has come or gone.
    const whole = new Set(notes.filter(({ what, event, isDate }) => what !== 'changed' && !isDate && isSeries(event)).map(({ series }) => series));
    const moved = new Set(notes.filter(isMovedSeries).map(({ series }) => series));
    const goneOfMoved = notes.filter(({ what, series, isDate }) => what === 'gone' && isDate && moved.has(series));
    const goesWithoutSaying = ({ what, event, series, isDate }: Note): boolean => isDate && (whole.has(series) || (moved.has(series)
      && (what === 'gone' || goneOfMoved.some((one) => one.series === series && looksTheSame(one.event, event)))));
    const found = new Map<string, Found>();
    for (const note of notes) {
      if (goesWithoutSaying(note)) continue;
      const key = `${note.what}\0${note.series}\0${note.isDate}`;
      const known = found.get(key);
      const ids = known?.ids ?? new Set<string>();
      ids.add(note.event.id);
      if (!known || note.event.startIso < known.event.startIso) found.set(key, { ...note, ids });
    }
    return [...found.values()];
  }

  /** To be called when what was going on is stored. */
  send(): void {
    if (this.notes.length === 0) return;
    const news = this.together().flatMap((found): CalendarNews[] => {
      const { what, event, before } = found;
      const text = this.textOf(found);
      return text === undefined ? [] : [{ what, event, before, text }];
    });
    this.notes = [];
    this.goneDates.clear();
    if (news.length > 0) this.tell(news);
  }

  private textOf({ what, event, before, ids }: Found): string | undefined {
    const more = ids.size - 1;
    const others = (how: string): string[] => (more > 0 ? [`${more} more of its dates ${how} as well.`] : []);
    if (what === 'new') return ['This is new in a connected calendar.', ...this.asItIs(event, isSeries(event)), ...others(more === 1 ? 'is new' : 'are new')].join('\n');
    if (what === 'gone') return ['This is gone from a connected calendar.', ...this.asItIs(event, isSeries(event)), ...others(more === 1 ? 'is gone' : 'are gone')].join('\n');
    const dates = before && isSeries(before) && isSeries(event) ? this.otherDates(event, before) : [];
    const isMore = before && !looksTheSame(withoutDates(before), withoutDates(event));
    // Only dates that are over are others now.
    if (before && !isMore && dates.length === 0) return undefined;
    const isOften = before !== undefined && (before.rrule ?? '') !== (event.rrule ?? '');
    return [
      'This was changed in a connected calendar.',
      ...this.asItIs(event, isOften),
      ...dates,
      ...(isMore ? ['Before:', ...this.asItIs(before, isOften)] : []),
      ...others(more === 1 ? 'was changed' : 'were changed'),
    ].join('\n');
  }

  /** A series is shown by its next date: its first can be years ago. */
  private asItIs(event: CalendarEventRecord, isOftenSaid: boolean): string[] {
    const { describe, nextDate } = this.around;
    const next = isSeries(event) ? nextDate(event) : event;
    return [describe([next ?? event]), ...(isOftenSaid ? [howOften(event)] : []), ...(next ? [] : ['No date of it is still to come.'])];
  }

  /** The dates still to come that a series has lost or got one by one. */
  private otherDates(event: CalendarEventRecord, before: CalendarEventRecord): string[] {
    const { dateAt, describe, isStillToCome, seriesOf } = this.around;
    const series = seriesOf(event);
    const named = (says: string, of: CalendarEventRecord, dates: readonly string[]): string[] => {
      const toCome = dates.flatMap((iso) => dateAt(of, iso) ?? []).filter(isStillToCome).sort((a, b) => a.startIso.localeCompare(b.startIso));
      if (toCome.length === 0) return [];
      const left = toCome.length - DATES_NAMED;
      return [says, describe(toCome.slice(0, DATES_NAMED)), ...(left > 0 ? [`And ${left} more.`] : [])];
    };
    return [
      ...named('It is no longer on:', before, [
        ...notAmong(event.exdates, before.exdates).filter((iso) => !this.goneDates.has(`${series}\0${iso}`)), ...notAmong(before.rdates, event.rdates),
      ]),
      ...named('It is now also on:', event, [...notAmong(before.exdates, event.exdates), ...notAmong(event.rdates, before.rdates)]),
    ];
  }
}
