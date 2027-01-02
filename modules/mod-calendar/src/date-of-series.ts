/** Gives one date of a series in an iCalendar text an event of its own, so that it can be told apart from the other dates. */
import { findUnquotedColonInIcsLine, parseIcsLineHeader } from './caldav.ts';
import { createIcsTimeReader, type IcsTime } from './ics-times.ts';
import { clockAsUtcMs } from './timezone.ts';

interface IcsLine {
  /** Which line of the text it is. */
  readonly at: number;
  readonly name: string;
  readonly tzid?: string | undefined;
  /** What stands before the colon. */
  readonly header: string;
  readonly value: string;
}

/** An event with the lines that are its own, without those of its alarms. */
interface IcsEvent {
  readonly from: number;
  readonly to: number;
  readonly own: readonly IcsLine[];
}

const REPEATS: ReadonlySet<string> = new Set(['RRULE', 'RDATE', 'EXRULE', 'EXDATE']);

function eventsOf(lines: readonly string[]): IcsEvent[] {
  const events: IcsEvent[] = [];
  let from = -1;
  let depth = 0;
  let own: IcsLine[] = [];
  for (const [at, line] of lines.entries()) {
    const text = line.trim();
    if (from < 0) {
      if (!/^BEGIN:VEVENT$/i.test(text)) continue;
      from = at;
      own = [];
    } else if (/^BEGIN:/i.test(text)) {
      depth += 1;
    } else if (depth > 0) {
      if (/^END:/i.test(text)) depth -= 1;
    } else if (/^END:VEVENT$/i.test(text)) {
      events.push({ from, to: at, own });
      from = -1;
    } else {
      const colon = findUnquotedColonInIcsLine(line);
      if (colon > 0) own.push({ at, header: line.slice(0, colon), value: line.slice(colon + 1), ...parseIcsLineHeader(line.slice(0, colon)) });
    }
  }
  return events;
}

const compact = (ms: number): string => new Date(ms).toISOString().replace(/[-:]|\.\d{3}Z$/g, '');

/**
 * The text with an event of its own for the date that the series has at `dateIso`. It has all that the series has, without its
 * rule. The same text when that date has one already, and undefined when there is no such series in it.
 */
export function withDateOfItsOwn(icsData: string, dateIso: string, remoteUid?: string, localTimeZone?: string): string | undefined {
  const dateMs = Date.parse(dateIso);
  const lines = icsData.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const times = createIcsTimeReader(lines, localTimeZone);
  const lineOf = (event: IcsEvent, name: string): IcsLine | undefined => event.own.findLast((line) => line.name === name);
  const timeOf = (line: IcsLine | undefined): IcsTime | null => (line ? times.read(line.value, line.tzid) : null);
  const events = eventsOf(lines).filter((event) => {
    const uid = lineOf(event, 'UID')?.value.trim();
    return !remoteUid || !uid || uid === remoteUid;
  });
  const replaces = (event: IcsEvent): number | undefined => {
    const line = lineOf(event, 'RECURRENCE-ID');
    return line && Date.parse(times.readRecurrenceId(line.value, line.tzid, timeOf(lineOf(event, 'DTSTART')))?.iso ?? '');
  };
  if (events.some((event) => replaces(event) === dateMs)) return icsData;
  const series = events.find((event) => replaces(event) === undefined && event.own.some(({ name }) => name === 'RRULE' || name === 'RDATE'));
  const start = series && lineOf(series, 'DTSTART');
  const first = timeOf(start);
  if (!series || !start || !first) return undefined;

  /** A moment in the form another one has: a date, a time on the clock of its zone, or in UTC where that clock shows it twice. */
  const written = (header: string, like: IcsLine, { iso, dateOnly, timeZone }: IcsTime): string => {
    const ms = Date.parse(iso);
    if (dateOnly) return `${header}:${compact(ms).slice(0, 8)}`;
    const onClock = compact(clockAsUtcMs(ms, timeZone ?? 'UTC'));
    return !/Z$/i.test(like.value.trim()) && Date.parse(times.read(onClock, like.tzid)?.iso ?? '') === ms
      ? `${header}:${onClock}`
      : `${header.split(';', 1)[0]!}:${compact(ms)}Z`;
  };
  const movedMs = dateMs - Date.parse(first.iso);
  const own = new Map(series.own.map((line) => [line.at, line]));
  const date = lines.slice(series.from, series.to + 1).flatMap((text, index) => {
    const line = own.get(series.from + index);
    if (!line) return [text];
    if (REPEATS.has(line.name)) return [];
    const time = line === start || line.name === 'DTEND' ? timeOf(line) : null;
    if (!time) return [text];
    const moved = written(line.header, line, { ...time, iso: new Date(Date.parse(time.iso) + movedMs).toISOString() });
    return line === start ? [written(line.header.replace(/^DTSTART/i, 'RECURRENCE-ID'), line, { ...time, iso: dateIso }), moved] : [moved];
  });
  return [...lines.slice(0, series.to + 1), ...date, ...lines.slice(series.to + 1)].join('\r\n');
}
