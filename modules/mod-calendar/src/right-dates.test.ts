import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { CalendarStore, parseIcsEvents } from './index.ts';

function icsOf(...events: string[][]): string {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flatMap((lines) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');
}

describe('calendar dates', () => {
  test('a file\'s times are read in the zone it names, by a Windows name, by its own rules, or on the local clock', () => {
    const officeRules = [
      'BEGIN:VTIMEZONE', 'TZID:Head office',
      'BEGIN:STANDARD', 'DTSTART:16010101T030000', 'RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'END:STANDARD',
      'BEGIN:DAYLIGHT', 'DTSTART:16010101T020000', 'RRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'END:DAYLIGHT',
      'END:VTIMEZONE',
    ].join('\r\n');
    const ics = icsOf(
      ['UID:a', 'SUMMARY:Outlook winter', 'DTSTART;TZID=Eastern Standard Time:20270312T090000'],
      ['UID:b', 'SUMMARY:Outlook summer', 'DTSTART;TZID=Eastern Standard Time:20270315T090000'],
      ['UID:c', 'SUMMARY:Rules winter', 'DTSTART;TZID=Head office:20270326T090000'],
      ['UID:d', 'SUMMARY:Rules summer', 'DTSTART;TZID=Head office:20270329T090000'],
      ['UID:e', 'SUMMARY:No zone', 'DTSTART:20270104T090000'],
    ).replace('VERSION:2.0', `VERSION:2.0\r\n${officeRules}`);
    const starts = parseIcsEvents(ics, 'imported', undefined, 'Asia/Tokyo').map((ev) => new Date(ev.startIso).toISOString());
    expect(starts).toEqual([
      '2027-03-12T14:00:00.000Z',
      '2027-03-15T13:00:00.000Z',
      '2027-03-26T08:00:00.000Z',
      '2027-03-29T07:00:00.000Z',
      '2027-01-04T00:00:00.000Z',
    ]);
  });

  test('an all-day event is on its own date in every time zone, and still is after an export and import', () => {
    const store = new CalendarStore(new Database(':memory:'));
    store.importIcs(icsOf(['UID:a', 'SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20270103', 'DTEND;VALUE=DATE:20270104']), 'imported', true);
    const exported = store.exportIcs('2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z');
    const again = new CalendarStore(new Database(':memory:'));
    again.importIcs(exported, 'imported', true);
    // Midnight to midnight on January 2, 3 and 4 in each zone.
    for (const [zone, offset] of [['America/Los_Angeles', '-08:00'], ['Europe/Berlin', '+01:00'], ['Pacific/Auckland', '+13:00']] as const) {
      for (const calendar of [store, again]) {
        const shown = [2, 3, 4].map((day) =>
          calendar.range(`2027-01-0${day}T00:00:00${offset}`, `2027-01-0${day + 1}T00:00:00${offset}`, undefined, 500, undefined, zone)
            .map((ev) => ev.title));
        expect(shown).toEqual([[], ['Holiday'], []]);
      }
    }
  });

  test('deleting one date of a series leaves its other dates, and deleting the series leaves nothing of it', async () => {
    const store = new CalendarStore(new Database(':memory:'));
    store.importIcs(icsOf(
      ['UID:w', 'SUMMARY:Weekly', 'RRULE:FREQ=WEEKLY;COUNT=4', 'DTSTART;TZID=America/New_York:20270301T110000'],
      ['UID:w', 'RECURRENCE-ID;TZID=America/New_York:20270315T110000', 'SUMMARY:Weekly, moved', 'DTSTART;TZID=America/New_York:20270316T130000'],
      ['UID:x', 'SUMMARY:Another', 'DTSTART:20270301T120000Z'],
    ), 'imported', true);
    const dates = (): string[] => store.range('2027-02-01T00:00:00Z', '2027-05-01T00:00:00Z')
      .filter((ev) => ev.title !== 'Another').map((ev) => ev.startIso.slice(5, 10));
    const idOn = (date: string): string => store.range('2027-02-01T00:00:00Z', '2027-05-01T00:00:00Z')
      .find((ev) => ev.title !== 'Another' && ev.startIso.slice(5, 10) === date)!.id;
    expect(dates()).toEqual(['03-01', '03-08', '03-16', '03-22']);
    expect(await store.deleteWithSync(idOn('03-08'), 'date')).toBe(true);
    expect(dates()).toEqual(['03-01', '03-16', '03-22']);
    expect(await store.deleteWithSync(idOn('03-01'), 'date')).toBe(true);
    expect(dates()).toEqual(['03-16', '03-22']);
    expect(await store.deleteWithSync(idOn('03-22'), 'series')).toBe(true);
    expect(dates()).toEqual([]);
    expect(store.range('2027-02-01T00:00:00Z', '2027-05-01T00:00:00Z').map((ev) => ev.title)).toEqual(['Another']);
  });
});
