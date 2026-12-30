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

type Found = Omit<CalendarNews, 'text'>;

/** Whether somebody who reads the calendar sees the same event. */
function looksTheSame(a: CalendarEventRecord, b: CalendarEventRecord): boolean {
  const seen = ({ title, startIso, endIso, allDay, location, cancelled, rrule, rdates, exdates }: CalendarEventRecord): string =>
    JSON.stringify([title, startIso, endIso, allDay ?? false, location ?? '', cancelled ?? false, rrule ?? '', rdates ?? [], exdates ?? []]);
  return seen(a) === seen(b);
}

export class NewsOfCalendars {
  private readonly found = new Map<string, Found>();

  constructor(
    private readonly tell: (news: readonly CalendarNews[]) => void,
    private readonly around: {
      /** An event that is over is no news any more. */
      readonly isStillToCome: (event: CalendarEventRecord) => boolean;
      /** Whether its calendar was read before in the time the event is in. */
      readonly wasTimeRead: (event: CalendarEventRecord) => boolean;
      /** The id of the series a date belongs to. */
      readonly seriesOf: (event: CalendarEventRecord) => string;
      readonly describe: (events: readonly CalendarEventRecord[]) => string;
    },
  ) {}

  stored(event: CalendarEventRecord, before: CalendarEventRecord | undefined): void {
    if (before) {
      if (!looksTheSame(before, event)) this.note({ what: 'changed', event, before });
    } else if (!event.cancelled && this.around.isStillToCome(event) && this.around.wasTimeRead(event)) {
      // One date of a series that was moved is stored beside the series.
      this.note({ what: event.recurrenceId === undefined ? 'new' : 'changed', event });
    }
  }

  gone(event: CalendarEventRecord): void {
    this.note({ what: 'gone', event });
  }

  private note(found: Found): void {
    const { isStillToCome, seriesOf } = this.around;
    if (!isStillToCome(found.event)) return;
    // The dates of a series can come one by one. The first of them stands for all.
    const key = `${found.what}\0${seriesOf(found.event)}`;
    const known = this.found.get(key);
    if (!known || found.event.startIso < known.event.startIso) this.found.set(key, found);
  }

  /** To be called when what was going on is stored. */
  send(): void {
    if (this.found.size === 0) return;
    const { describe } = this.around;
    const news = [...this.found.values()].map((found): CalendarNews => {
      const { what, event, before } = found;
      const now = describe([event]);
      return {
        ...found,
        text: what === 'new'
          ? `This is new in a connected calendar.\n${now}`
          : what === 'gone' ? `This is gone from a connected calendar.\n${now}` : `This was changed in a connected calendar.\n${now}${before ? `\nBefore:\n${describe([before])}` : ''}`,
      };
    });
    this.found.clear();
    this.tell(news);
  }
}
