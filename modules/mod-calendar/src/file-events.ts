/** Which events stand in a calendar file about a time. */
import type { FileEvent } from './ics-writing.ts';

const ofCalendar = ({ calendarId, accountId = '' }: FileEvent, what: string): string => `${calendarId}\0${accountId}\0${what}`;

export class FileEvents {
  private readonly chosen = new Map<string, FileEvent>();
  /** By their ids and by their UIDs. */
  private readonly series = new Set<string>();
  /** Changed dates of series, at a time that was not asked for. */
  private readonly elsewhere: FileEvent[] = [];

  constructor(
    private readonly fromMs: number,
    private readonly toMs: number,
  ) {}

  /** A series is taken as it is, with its rule, when it has begun by the end of the time. */
  add(event: FileEvent): void {
    const startMs = Date.parse(event.startIso);
    const isListed = (event.rdates?.length ?? 0) > 0;
    const isSeries = isListed || event.rrule !== undefined || event.ruleLines !== undefined;
    if (isListed || (startMs <= this.toMs && (isSeries || Date.parse(event.endIso) >= this.fromMs))) this.take(event, isSeries);
    else if (event.recurrenceId) this.elsewhere.push(event);
  }

  /** All of them, each once: two calendars can have the same meeting. */
  all(): FileEvent[] {
    for (const event of this.elsewhere) {
      const mark = event.id.lastIndexOf('@');
      if (
        this.series.has(ofCalendar(event, mark > 0 ? event.id.slice(0, mark) : event.id))
        || (event.remoteUid !== undefined && this.series.has(ofCalendar(event, `UID ${event.remoteUid}`)))
      ) this.take(event, false);
    }
    return [...this.chosen.values()];
  }

  private take(event: FileEvent, isSeries: boolean): void {
    const { id, remoteUid, recurrenceId, startIso, endIso, title } = event;
    const key = remoteUid === undefined ? id : [remoteUid, recurrenceId, startIso, endIso, title].join('\0');
    if (!this.chosen.has(key)) this.chosen.set(key, event);
    if (!isSeries) return;
    this.series.add(ofCalendar(event, id));
    if (remoteUid !== undefined) this.series.add(ofCalendar(event, `UID ${remoteUid}`));
  }
}
