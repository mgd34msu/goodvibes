import { computerTimeZone } from '@goodvibes/contracts';
import { isValidIanaTimeZone, parseIcsZonedDateTime, sameClockAgain, utcToZonedWallClock } from './timezone.ts';
import { COMMON_TIME_ZONES, resolveTimeZoneName } from './zone-names.ts';

const DAY_MS = 86_400_000;
const WEEKDAYS: Readonly<Record<string, number>> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/** A date or time out of an iCalendar file. `timeZone` is the IANA zone it was given in, when that is known. */
export interface IcsTime {
  readonly iso: string;
  readonly timeZone?: string | undefined;
  readonly dateOnly?: boolean | undefined;
}

export interface IcsTimeReader {
  /** Read a DTSTART or DTEND. A time without a zone is on the clock of the calendar, or on that of `floatingZone`. */
  read(raw: string, tzid?: string, floatingZone?: string): IcsTime | null;
  /** Read an EXDATE or RDATE: next to an all-day start only its date counts, else it is in the start's zone unless it names one. */
  readListedDate(raw: string, tzid: string | undefined, start: IcsTime | null): IcsTime | null;
  /** Read a RECURRENCE-ID. The date it replaces may have been a time although the event is all-day now, and the other way round. */
  readRecurrenceId(raw: string, tzid: string | undefined, start: IcsTime | null): IcsTime | null;
  /**
   * The times older versions took a RECURRENCE-ID for: 4.3.0 read it as UTC, 4.4.0 did not know the zone of the calendar and
   * could take a time the clock shows twice for the second one.
   */
  formerRecurrenceIds(raw: string, tzid: string | undefined, start: IcsTime | null): readonly string[];
}

/** One STANDARD or DAYLIGHT part of a VTIMEZONE. Its times are on the clock that was in use before the change. */
interface ZoneChange {
  startWallMs: number;
  offsetFromMs: number;
  offsetToMs: number;
  rule: ReadonlyMap<string, string> | undefined;
  extraWallMs: number[];
}

interface ZoneBlock {
  location: string | undefined;
  readonly changes: ZoneChange[];
}

function parseWallMs(raw: string): number {
  const parsed = parseIcsZonedDateTime(raw.trim().replace(/Z$/i, ''));
  return parsed ? Date.parse(parsed.iso) : Number.NaN;
}

function parseOffsetMs(raw: string): number {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(raw.trim());
  if (!m) return Number.NaN;
  const ms = (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0)) * 1000;
  return m[1] === '-' ? -ms : ms;
}

/** Read the VTIMEZONE parts of a file, by lower-case TZID. */
function readZoneBlocks(unfoldedLines: readonly string[]): Map<string, ZoneBlock> {
  const zones = new Map<string, ZoneBlock>();
  let block: ZoneBlock | undefined;
  let tzid = '';
  let change: ZoneChange | undefined;
  for (const rawLine of unfoldedLines) {
    const line = rawLine.trim();
    if (/^BEGIN:VTIMEZONE$/i.test(line)) {
      block = { location: undefined, changes: [] };
      tzid = '';
      continue;
    }
    if (!block) continue;
    if (/^END:VTIMEZONE$/i.test(line)) {
      if (tzid) zones.set(tzid.toLowerCase(), block);
      block = undefined;
      continue;
    }
    if (/^BEGIN:(?:STANDARD|DAYLIGHT)$/i.test(line)) {
      change = { startWallMs: Number.NaN, offsetFromMs: Number.NaN, offsetToMs: Number.NaN, rule: undefined, extraWallMs: [] };
      continue;
    }
    if (/^END:(?:STANDARD|DAYLIGHT)$/i.test(line)) {
      if (change && Number.isFinite(change.startWallMs) && Number.isFinite(change.offsetToMs)) {
        if (!Number.isFinite(change.offsetFromMs)) change.offsetFromMs = change.offsetToMs;
        block.changes.push(change);
      }
      change = undefined;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).split(';', 1)[0]!.toUpperCase();
    const value = line.slice(colon + 1).trim();
    if (!change) {
      if (name === 'TZID') tzid = value;
      else if (name === 'X-LIC-LOCATION') block.location = value;
      continue;
    }
    if (name === 'DTSTART') change.startWallMs = parseWallMs(value);
    else if (name === 'TZOFFSETFROM') change.offsetFromMs = parseOffsetMs(value);
    else if (name === 'TZOFFSETTO') change.offsetToMs = parseOffsetMs(value);
    else if (name === 'RDATE') {
      for (const item of value.split(',')) {
        const ms = parseWallMs(item);
        if (Number.isFinite(ms)) change.extraWallMs.push(ms);
      }
    } else if (name === 'RRULE') {
      change.rule = new Map(value.toUpperCase().split(';').map((part) => {
        const eq = part.indexOf('=');
        return [part.slice(0, eq).trim(), part.slice(eq + 1).trim()] as const;
      }));
    }
  }
  return zones;
}

/** The moment a yearly change falls on in one year, on the clock in use before it. */
function changeInYear(change: ZoneChange, year: number): number {
  const start = new Date(change.startWallMs);
  const month = Number(change.rule?.get('BYMONTH') ?? start.getUTCMonth() + 1);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const byMonthDay = change.rule?.get('BYMONTHDAY')?.split(',').map(Number);
  const byDay = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(change.rule?.get('BYDAY') ?? '');
  let days = Array.from({ length: daysInMonth }, (_, i) => i + 1);
  if (byMonthDay) days = days.filter((d) => byMonthDay.includes(d) || byMonthDay.includes(d - daysInMonth - 1));
  if (byDay) {
    days = days.filter((d) => new Date(Date.UTC(year, month - 1, d)).getUTCDay() === WEEKDAYS[byDay[2]!]);
    const nth = byDay[1] ? Number(byDay[1]) : 1;
    days = [days[nth > 0 ? nth - 1 : days.length + nth] ?? 0];
  } else if (!byMonthDay) {
    days = [start.getUTCDate()];
  }
  const day = days[0];
  return day ? Date.UTC(year, month - 1, day) + (change.startWallMs % DAY_MS + DAY_MS) % DAY_MS : Number.NaN;
}

/** The last time this change happened up to `wallMs`, or -Infinity when it had not happened yet. */
function lastChangeBefore(change: ZoneChange, wallMs: number): number {
  const found = [change.startWallMs, ...change.extraWallMs];
  if (change.rule?.get('FREQ') === 'YEARLY') {
    const untilRaw = change.rule.get('UNTIL');
    let untilWallMs = Number.POSITIVE_INFINITY;
    if (untilRaw) {
      const parsed = parseWallMs(untilRaw);
      if (Number.isFinite(parsed)) {
        untilWallMs = untilRaw.length === 8 ? parsed + DAY_MS - 1 : untilRaw.endsWith('Z') ? parsed + change.offsetFromMs : parsed;
      }
    }
    const lastYear = new Date(Math.min(wallMs, untilWallMs)).getUTCFullYear();
    for (const year of [lastYear, lastYear - 1]) {
      const ms = changeInYear(change, year);
      if (ms >= change.startWallMs && ms <= untilWallMs) found.push(ms);
    }
  }
  return Math.max(Number.NEGATIVE_INFINITY, ...found.filter((ms) => ms <= wallMs));
}

function offsetAt(changes: readonly ZoneChange[], wallMs: number): number {
  let latest = Number.NEGATIVE_INFINITY;
  let offset: number | undefined;
  for (const change of changes) {
    const at = lastChangeBefore(change, wallMs);
    if (at > latest) {
      latest = at;
      offset = change.offsetToMs;
    }
  }
  if (offset !== undefined) return offset;
  const first = changes.reduce((a, b) => (b.startWallMs < a.startWallMs ? b : a));
  return first.offsetFromMs;
}

/** The zone whose clock runs as these rules say, on every day of `year`. */
function matchZone(changes: readonly ZoneChange[], year: number, localTimeZone: string): string | undefined {
  const newYear = Date.UTC(year, 0, 1, 12);
  // Midwinter and midsummer first: they rule out nearly every other zone at once.
  const days = [0, 181, ...Array.from({ length: 365 }, (_, i) => i)];
  const probes = days.map((day) => {
    const wallMs = newYear + day * DAY_MS;
    return { wallMs, utcMs: wallMs - offsetAt(changes, wallMs) };
  });
  return [localTimeZone, ...COMMON_TIME_ZONES].find((zone) => probes.every(({ wallMs, utcMs }) => {
    const wall = utcToZonedWallClock(utcMs, zone);
    return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) === wallMs;
  }));
}

/** The line in which a calendar names the zone of all its times that have none of their own. */
export const CALENDAR_ZONE_LINE_RE = /^X-WR-TIMEZONE(?:;[^:]*)?:(.*)$/i;

function readCalendarZone(unfoldedLines: readonly string[]): string | undefined {
  for (const line of unfoldedLines) {
    const zone = resolveTimeZoneName(CALENDAR_ZONE_LINE_RE.exec(line.trim())?.[1]);
    if (zone) return zone;
  }
  return undefined;
}

/**
 * Reads the dates and times of one iCalendar file as the file means them. Times that name no zone, or one that nothing
 * explains, are on the clock of the zone the calendar names for itself, else on that of `localTimeZone`.
 */
export function createIcsTimeReader(unfoldedLines: readonly string[], localTimeZone?: string): IcsTimeReader {
  const ownerZone = localTimeZone && isValidIanaTimeZone(localTimeZone) ? localTimeZone.trim() : computerTimeZone();
  const calendarZone = readCalendarZone(unfoldedLines);
  const localZone = calendarZone ?? ownerZone;
  let zoneBlocks: Map<string, ZoneBlock> | undefined;
  const byName = new Map<string, string | null>();
  const byRules = new Map<string, string | null>();

  const zoneBlock = (tzid: string): ZoneBlock | undefined => {
    zoneBlocks ??= readZoneBlocks(unfoldedLines);
    return zoneBlocks.get(tzid.trim().toLowerCase());
  };
  const zoneByName = (tzid: string): string | undefined => {
    let zone = byName.get(tzid);
    if (zone === undefined) {
      zone = resolveTimeZoneName(tzid) ?? resolveTimeZoneName(zoneBlock(tzid)?.location) ?? null;
      byName.set(tzid, zone);
    }
    return zone ?? undefined;
  };
  const onLocalClock = (raw: string, zone: string): IcsTime | null => {
    const parsed = parseIcsZonedDateTime(raw, zone);
    // Without a zone a stored event is read as UTC, so naming it adds nothing.
    return parsed && parsed.timeZone === 'UTC' ? { iso: parsed.iso } : parsed;
  };

  const read = (rawValue: string, tzid?: string, floatingZone?: string): IcsTime | null => {
    const raw = rawValue.trim();
    const isLocalTime = /^\d{8}T\d{6}$/.test(raw);
    const named = tzid ? zoneByName(tzid) : undefined;
    if (named || !isLocalTime) return parseIcsZonedDateTime(raw, named);
    const changes = tzid ? zoneBlock(tzid)?.changes : undefined;
    if (!tzid || !changes || changes.length === 0) return onLocalClock(raw, floatingZone ?? localZone);
    const wallMs = parseWallMs(raw);
    if (!Number.isFinite(wallMs)) return null;
    const year = new Date(wallMs).getUTCFullYear();
    const key = `${year}:${tzid}`;
    let matched = byRules.get(key);
    if (matched === undefined) {
      matched = matchZone(changes, year, localZone) ?? null;
      byRules.set(key, matched);
    }
    return matched ? parseIcsZonedDateTime(raw, matched) : { iso: new Date(wallMs - offsetAt(changes, wallMs)).toISOString() };
  };

  const readRecurrenceId: IcsTimeReader['readRecurrenceId'] = (raw, tzid, start) =>
    start?.dateOnly && !tzid && !/Z$/i.test(raw.trim())
      ? read(raw.trim().slice(0, 8))
      : read(raw, tzid, start && !start.dateOnly ? start.timeZone ?? 'UTC' : undefined);

  return {
    read,
    readListedDate: (raw, tzid, start) =>
      start?.dateOnly ? read(raw.trim().slice(0, 8)) : read(raw, tzid, start ? start.timeZone ?? 'UTC' : undefined),
    readRecurrenceId,
    formerRecurrenceIds: (raw, tzid, start) => {
      const former = [parseIcsZonedDateTime(raw, tzid), calendarZone && !tzid ? parseIcsZonedDateTime(raw, ownerZone) : null];
      const now = readRecurrenceId(raw, tzid, start);
      const again = now?.timeZone ? sameClockAgain(Date.parse(now.iso), now.timeZone) : undefined;
      return [...former.flatMap((time) => (time ? [time.iso] : [])), ...(again === undefined ? [] : [new Date(again).toISOString()])];
    },
  };
}
