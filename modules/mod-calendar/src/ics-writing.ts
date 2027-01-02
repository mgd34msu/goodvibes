/** Writes events as a calendar file (RFC 5545). */
import { PiecedText } from '@goodvibes/contracts/large-json';
import { CHARS_JOINED, inSlices, type Slice } from './ics-parts.ts';
import type { CalendarEventRecord } from './index.ts';
import { clockAsUtcMs, clockToMs, isValidIanaTimeZone, utcToZonedWallClock } from './timezone.ts';
import { timeZoneLines } from './zone-rules.ts';

/** Ends a rule that was stored only in part, because it is too long or can't be read. */
export const CUT_RULE = '…';
/** In a file, what follows the id of an event that was made here. */
export const OWN_UID_END = '@goodvibes.local';

export interface FileEvent extends CalendarEventRecord {
  /** How a series repeats, as its calendar gives it for such a file. */
  readonly ruleLines?: readonly string[] | undefined;
}

const isWithinCharacter = (byte: number | undefined): boolean => byte !== undefined && (byte & 0xc0) === 0x80;

/**
 * Fold an RFC 5545 content line at 75 UTF-8 octets without splitting multi-byte codepoints.
 */
export function foldIcsLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const bytes = Buffer.from(line, 'utf8');
  const out: string[] = [];
  // Every further line begins with a space, which counts too
  for (let from = 0, room = 75; from < bytes.length; room = 74) {
    let to = Math.min(from + room, bytes.length);
    while (isWithinCharacter(bytes[to])) to -= 1;
    out.push(bytes.toString('utf8', from, to));
    from = to;
  }
  return out.join('\r\n ');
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

/** Whether a text can't be cut here, which is between the two halves of a character or of a line break. */
const isInOne = (text: string, at: number): boolean =>
  /^(?:[\ud800-\udbff][\udc00-\udfff]|\r\n)$/.test(text.slice(at - 1, at + 1));

/** A line of any length as `foldIcsLine` folds it, written a part at a time. */
function* longLine(name: string, text: string): Generator<string, void, undefined> {
  let left = `${name}:`;
  for (let from = 0; from < text.length;) {
    let to = Math.min(from + CHARS_JOINED, text.length);
    if (isInOne(text, to)) to += 1;
    const folded = foldIcsLine(left + esc(text.slice(from, to)));
    // The last row goes on with the next part. The space it begins with stays
    const lastRow = folded.lastIndexOf('\r\n') + 2;
    yield folded.slice(0, lastRow);
    left = folded.slice(lastRow);
    from = to;
  }
  yield left;
}

class IcsFile {
  private readonly file = new PiecedText();
  /** What has been written since the last piece of the file. */
  private held = '';
  private readonly stamp = `DTSTAMP:${fmtUtc(new Date().toISOString())}`;
  /** The zones that are named, each with the first time in it. */
  private readonly zones = new Map<string, number>();
  private readonly series: ReadonlyMap<string, FileEvent>;

  constructor(private readonly events: readonly FileEvent[]) {
    this.series = new Map(events.filter((e) => !e.recurrenceId).map((e) => [e.id, e]));
  }

  private put(line: string): void {
    this.held += `${line}\r\n`;
  }

  private fold(line: string): void {
    this.put(foldIcsLine(line));
  }

  private *text(name: string, text: string): Generator<void, void, undefined> {
    if (text.length <= CHARS_JOINED) {
      this.fold(`${name}:${esc(text)}`);
      return;
    }
    for (const part of longLine(name, text)) {
      this.held += part;
      this.givePiece();
      yield;
    }
    this.put('');
  }

  private givePiece(): void {
    if (this.held.length < CHARS_JOINED) return;
    this.file.add(this.held);
    this.held = '';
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

  private *add(e: FileEvent): Generator<void, void, undefined> {
    this.put('BEGIN:VEVENT');
    this.put(this.stamp);
    const baseIdForUid = !e.remoteUid && e.recurrenceId && e.id.includes('@')
      ? e.id.slice(0, e.id.lastIndexOf('@'))
      : e.id;
    const icsUid = e.remoteUid?.trim()
      ? stripCtl(e.remoteUid.trim())
      : `${stripCtl(baseIdForUid)}${OWN_UID_END}`;
    this.fold(`UID:${icsUid}`);
    if (e.recurrenceId) {
      // The date it replaces is one of its series, which may be all day when this event is not, and the other way round.
      const series = this.series.get(e.id.slice(0, e.id.lastIndexOf('@'))) ?? e;
      if (series.allDay) this.put(`RECURRENCE-ID;VALUE=DATE:${fmtDate(Date.parse(e.recurrenceId))}`);
      else this.fold(`RECURRENCE-ID${this.at([e.recurrenceId], zoneOf(series))}`);
    }
    const zone = zoneOf(e);
    if (e.allDay) {
      this.put(`DTSTART;VALUE=DATE:${fmtDate(Date.parse(e.startIso))}`);
      this.put(`DTEND;VALUE=DATE:${fmtDate(Date.parse(e.endIso) + 1000)}`);
    } else {
      this.fold(`DTSTART${this.at([e.startIso], zone)}`);
      this.fold(`DTEND${this.at([e.endIso], zone)}`);
    }
    yield* this.text('SUMMARY', e.title);
    if (e.cancelled) this.put('STATUS:CANCELLED');
    if (e.location) yield* this.text('LOCATION', e.location);
    if (e.notes) yield* this.text('DESCRIPTION', e.notes);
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
    this.put('END:VEVENT');
  }

  /** Writes a little each time it is asked for more. */
  *write(): Generator<void, PiecedText, undefined> {
    for (const event of this.events) {
      yield* this.add(event);
      this.givePiece();
      yield;
    }
    this.put('END:VCALENDAR');
    this.file.add(this.held);
    // Which zones there are is known only now
    const head = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//GoodVibes//v4 Calendar//EN'];
    for (const [zone, fromMs] of this.zones) {
      head.push(...timeZoneLines(zone, fromMs));
      yield;
    }
    this.file.addBefore([...head, ''].join('\r\n'));
    return this.file;
  }
}

/** Serialize calendar events into an RFC 5545 iCalendar (`.ics`) document with 75-octet UTF-8 line folding. */
export function exportEventsToIcs(events: readonly FileEvent[]): string {
  const writing = new IcsFile(events).write();
  for (;;) {
    const { done, value } = writing.next();
    if (done) return value.toString();
  }
}

/** The same for a calendar of any size, some milliseconds at a time. A long file is handed on in pieces: putting it together would hold up everything else. */
export async function writeIcs(events: readonly FileEvent[], slice: Slice): Promise<string | PiecedText> {
  const writing = new IcsFile(events).write();
  let file = new PiecedText();
  await inSlices(() => {
    const { done, value } = writing.next();
    if (done) file = value;
    return !done;
  }, slice);
  return file.isLong ? file : file.toString();
}
