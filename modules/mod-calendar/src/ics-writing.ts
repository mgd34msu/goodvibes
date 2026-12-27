/** Writes events as a calendar file (RFC 5545). */
import { inSlices } from './ics-parts.ts';
import type { CalendarEventRecord } from './index.ts';
import { clockAsUtcMs, clockToMs, isValidIanaTimeZone, utcToZonedWallClock } from './timezone.ts';
import { timeZoneLines } from './zone-rules.ts';

/** Ends a rule that was stored only in part, because it is too long or can't be read. */
export const CUT_RULE = '…';

export interface FileEvent extends CalendarEventRecord {
  /** How a series repeats, as its calendar gives it for such a file. */
  readonly ruleLines?: readonly string[] | undefined;
}

/**
 * Fold an RFC 5545 content line at 75 UTF-8 octets without splitting multi-byte codepoints.
 */
export function foldIcsLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const out: string[] = [];
  let current = '';
  let currentBytes = 0;
  let maxBytes = 75;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      out.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
      maxBytes = 75;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) out.push(current);
  return out.join('\r\n');
}

const stripCtl = (s: string): string => s.replace(/[\r\n\0]+/g, '');
const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
const fmtUtc = (iso: string): string => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
const fmtDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
const fmtZoned = (iso: string, tz: string): string => {
  const p = utcToZonedWallClock(Date.parse(iso), tz);
  const pad = (n: number, digits = 2): string => String(n).padStart(digits, '0');
  return `${pad(p.year, 4)}${pad(p.month)}${pad(p.day)}T${pad(p.hour)}${pad(p.minute)}${pad(p.second)}`;
};

/** The zone whose clock the times of an event are written on. Otherwise they are written in UTC. */
function zoneOf({ allDay, timeZone, startIso, endIso, rrule, ruleLines, rdates }: FileEvent): string | undefined {
  const zone = timeZone?.trim();
  if (allDay || !zone || /^(?:etc\/)?utc$/i.test(zone) || !isValidIanaTimeZone(zone)) return undefined;
  if (rrule || ruleLines || rdates) return zone;
  // In the night when a clock is set back, a time on it can be either of two.
  const isClear = [startIso, endIso].map((iso) => Date.parse(iso)).every((ms) => clockToMs(clockAsUtcMs(ms, zone), zone) === Math.floor(ms / 1000) * 1000);
  return isClear ? zone : undefined;
}

class IcsFile {
  /** Of the event that is being written. */
  private readonly lines: string[] = [];
  private readonly stamp = `DTSTAMP:${fmtUtc(new Date().toISOString())}`;
  /** The zones that are named, each with the first time in it. */
  private readonly zones = new Map<string, number>();
  private readonly series: ReadonlyMap<string, FileEvent>;

  constructor(private readonly events: readonly FileEvent[]) {
    this.series = new Map(events.filter((e) => !e.recurrenceId).map((e) => [e.id, e]));
  }

  private fold(line: string): void {
    this.lines.push(foldIcsLine(line));
  }

  private names(zone: string, iso: string): void {
    this.zones.set(zone, Math.min(this.zones.get(zone) ?? Number.POSITIVE_INFINITY, Date.parse(iso)));
  }

  /** `;TZID=…:` with the times on that clock, or the times in UTC. */
  private at(isos: readonly string[], zone: string | undefined): string {
    if (!zone) return `:${isos.map(fmtUtc).join(',')}`;
    for (const iso of isos) this.names(zone, iso);
    return `;TZID=${zone}:${isos.map((iso) => fmtZoned(iso, zone)).join(',')}`;
  }

  private add(e: FileEvent): void {
    this.lines.push('BEGIN:VEVENT', this.stamp);
    const baseIdForUid = !e.remoteUid && e.recurrenceId && e.id.includes('@')
      ? e.id.slice(0, e.id.lastIndexOf('@'))
      : e.id;
    const icsUid = e.remoteUid?.trim()
      ? stripCtl(e.remoteUid.trim())
      : `${stripCtl(baseIdForUid)}@goodvibes.local`;
    this.fold(`UID:${icsUid}`);
    if (e.recurrenceId) {
      // The date it replaces is one of its series, which may be all day when this event is not, and the other way round.
      const series = this.series.get(e.id.slice(0, e.id.lastIndexOf('@'))) ?? e;
      if (series.allDay) this.lines.push(`RECURRENCE-ID;VALUE=DATE:${fmtDate(Date.parse(e.recurrenceId))}`);
      else this.fold(`RECURRENCE-ID${this.at([e.recurrenceId], zoneOf(series))}`);
    }
    const zone = zoneOf(e);
    if (e.allDay) {
      this.lines.push(`DTSTART;VALUE=DATE:${fmtDate(Date.parse(e.startIso))}`);
      this.lines.push(`DTEND;VALUE=DATE:${fmtDate(Date.parse(e.endIso) + 1000)}`);
    } else {
      this.fold(`DTSTART${this.at([e.startIso], zone)}`);
      this.fold(`DTEND${this.at([e.endIso], zone)}`);
    }
    this.fold(`SUMMARY:${esc(e.title)}`);
    if (e.cancelled) this.lines.push('STATUS:CANCELLED');
    if (e.location) this.fold(`LOCATION:${esc(e.location)}`);
    if (e.notes) this.fold(`DESCRIPTION:${esc(e.notes)}`);
    if (e.rrule && !e.rrule.endsWith(CUT_RULE)) this.fold(`RRULE:${stripCtl(e.rrule)}`);
    for (const line of e.ruleLines ?? []) {
      const named = /^[A-Z]+;(?:[^:]*;)?TZID=([^;:]+)/.exec(line)?.[1];
      if (named && isValidIanaTimeZone(named)) this.names(named, e.startIso);
      this.fold(line);
    }
    const listed = (isos: readonly string[]): string =>
      e.allDay ? `;VALUE=DATE:${isos.map((iso) => fmtDate(Date.parse(iso))).join(',')}` : this.at(isos, zone);
    if (e.exdates && e.exdates.length > 0) this.fold(`EXDATE${listed(e.exdates)}`);
    if (e.rdates && e.rdates.length > 0) this.fold(`RDATE${listed(e.rdates)}`);
    if (e.organizer) this.fold(`ORGANIZER:mailto:${stripCtl(e.organizer)}`);
    for (const att of e.attendees ?? []) {
      let cn = '';
      if (att.name) {
        const cleanName = stripCtl(att.name).replace(/"/g, "'");
        cn = /[;:,]/.test(cleanName) ? `;CN="${cleanName}"` : `;CN=${cleanName}`;
      }
      this.fold(`ATTENDEE${cn};PARTSTAT=${att.status}:mailto:${stripCtl(att.email)}`);
    }
    this.lines.push('END:VEVENT');
  }

  /** Writes a little each time it is asked for more. */
  *write(): Generator<void, string, undefined> {
    const parts: string[] = [];
    const take = (): void => { parts.push(this.lines.splice(0).join('\r\n')); };
    for (const event of this.events) {
      this.add(event);
      take();
      yield;
    }
    const head = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//GoodVibes//v4 Calendar//EN'];
    for (const [zone, fromMs] of this.zones) {
      head.push(...timeZoneLines(zone, fromMs));
      yield;
    }
    return [...head, ...parts, 'END:VCALENDAR', ''].join('\r\n');
  }
}

/** Serialize calendar events into an RFC 5545 iCalendar (`.ics`) document with 75-octet UTF-8 line folding. */
export function exportEventsToIcs(events: readonly FileEvent[]): string {
  const writing = new IcsFile(events).write();
  for (;;) {
    const { done, value } = writing.next();
    if (done) return value;
  }
}

/** The same for a calendar of any size, some milliseconds at a time. */
export async function writeIcs(events: readonly FileEvent[], slice: (run: () => void) => void): Promise<string> {
  const writing = new IcsFile(events).write();
  let text = '';
  await inSlices(() => {
    const { done, value } = writing.next();
    if (done) text = value;
    return !done;
  }, slice);
  return text;
}
