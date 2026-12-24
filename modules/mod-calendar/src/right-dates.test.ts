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

  test('a whole sync removes what its source no longer has, one that broke off removes nothing, and your own events always stay', async () => {
    const inDays = (n: number): Date => new Date(Date.now() + n * 86_400_000);
    let source: readonly string[] = ['Kept', 'Deleted'];
    let brokenOff = false;
    const icsFile = (title: string): string => icsOf([`UID:${title}`, `SUMMARY:${title}`, `DTSTART:${inDays(3).toISOString().replace(/[-:]|\.\d{3}/g, '')}`]);
    const fetchImpl = (async (input: string | URL | Request) => {
      const { host, pathname } = new URL(String(input));
      const listed = brokenOff ? source.slice(0, 1) : source;
      const start = inDays(3).toISOString();
      const end = inDays(4).toISOString();
      if (host === 'www.googleapis.com') {
        if (String(input).includes('pageToken')) return new Response('', { status: 503 });
        return Response.json({
          items: listed.map((id) => ({ id, summary: id, start: { dateTime: start }, end: { dateTime: end } })),
          ...(brokenOff ? { nextPageToken: 'more' } : {}),
        });
      }
      if (host === 'graph.microsoft.com') {
        if (String(input).includes('skip')) return new Response('', { status: 503 });
        const value = listed.map((id) => ({ id, type: 'singleInstance', subject: id, start: { dateTime: start }, end: { dateTime: end } }));
        return Response.json({ value, ...(brokenOff ? { '@odata.nextLink': `https://graph.microsoft.com${pathname}?$skip=1` } : {}) });
      }
      if (host === 'feed.example.test') {
        const feed = icsOf(...listed.map((title) => [`UID:${title}`, `SUMMARY:${title}`, 'DTSTART:20270301T120000Z']));
        return new Response(brokenOff ? feed.slice(0, feed.lastIndexOf('END:VEVENT')) : feed);
      }
      const responses = listed.map((title) => `<d:response><d:href>/cal/${title}.ics</d:href><d:propstat><d:prop><c:calendar-data>${icsFile(title)}</c:calendar-data></d:prop></d:propstat></d:response>`);
      if (brokenOff) responses.push('<d:response><d:href>/cal/</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>');
      return new Response(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses.join('')}</d:multistatus>`, { status: 207 });
    }) as unknown as typeof fetch;
    const secrets = new Map<string, string>();
    const secretStore = {
      get: (key: string) => secrets.get(key),
      set: (key: string, value: string) => { secrets.set(key, value); },
      delete: (key: string) => secrets.delete(key),
    };
    const connect = {
      google: (store: CalendarStore) => {
        store.accounts.registerAccount({ id: 'g', label: 'G', provider: 'google-oauth', emailOrUser: 'me@example.test', credentials: { accessToken: 'unit' } });
        return { sync: () => store.syncGoogleCalendar('primary', 'g'), remove: () => store.accounts.removeAccount('g') };
      },
      outlook: (store: CalendarStore) => {
        store.accounts.registerAccount({ id: 'm', label: 'M', provider: 'msgraph-oauth', emailOrUser: 'me@example.test', credentials: { accessToken: 'unit' } });
        return { sync: () => store.syncMicrosoftGraphCalendar('m'), remove: () => store.accounts.removeAccount('m') };
      },
      caldav: (store: CalendarStore) => {
        store.accounts.registerAccount({ id: 'c', label: 'C', provider: 'caldav', emailOrUser: 'me', caldavUrl: 'https://dav.example.test/cal/', credentials: { username: 'me', password: 'unit' } });
        return { sync: () => store.syncCalDav({ accountId: 'c' }), remove: () => store.accounts.removeAccount('c') };
      },
      feed: (store: CalendarStore) => {
        const { id } = store.accounts.addSubscription({ label: 'F', url: 'https://feed.example.test/a.ics' });
        return { sync: () => store.syncSubscription(id), remove: () => store.accounts.removeSubscription(id) };
      },
    };
    for (const [name, connectTo] of Object.entries(connect)) {
      const db = new Database(':memory:');
      const store = new CalendarStore(db, { secretStore, fetchImpl });
      store.upsert({ title: 'Own', calendarId: 'primary', startIso: inDays(3).toISOString(), endIso: inDays(4).toISOString() });
      store.importIcs(icsFile('File'), 'imported', true);
      const titles = (): string[] => db.query<{ title: string }, []>('SELECT title FROM mod_calendar_events ORDER BY title').all().map((row) => row.title);
      const account = connectTo(store);
      source = ['Kept', 'Deleted'];
      await account.sync();
      expect([name, ...titles()]).toEqual([name, 'Deleted', 'File', 'Kept', 'Own']);
      brokenOff = true;
      await account.sync().catch(() => undefined);
      expect([name, ...titles()]).toEqual([name, 'Deleted', 'File', 'Kept', 'Own']);
      brokenOff = false;
      source = ['Kept'];
      await account.sync();
      expect([name, ...titles()]).toEqual([name, 'File', 'Kept', 'Own']);
      expect(account.remove()).toBe(true);
      expect([name, ...titles()]).toEqual([name, 'File', 'Own']);
    }
  });
});
