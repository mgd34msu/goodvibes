import { describe, expect, test } from 'bun:test';
import { parseIcsEvents } from './index.ts';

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
});
