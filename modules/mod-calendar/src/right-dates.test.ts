import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { CalendarStore, createCalendarModule, parseIcsEvents } from './index.ts';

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

  test('an all-day event is on its own date in every time zone, and still is after an export and import', async () => {
    const store = new CalendarStore(new Database(':memory:'));
    await store.importIcs(icsOf(['UID:a', 'SUMMARY:Holiday', 'DTSTART;VALUE=DATE:20270103', 'DTEND;VALUE=DATE:20270104']), 'imported', true);
    const { ics: exported } = await store.exportIcs('2027-01-01T00:00:00Z', '2027-02-01T00:00:00Z');
    const again = new CalendarStore(new Database(':memory:'));
    await again.importIcs(exported, 'imported', true);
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
    await store.importIcs(icsOf(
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

  test('the agent moves the event, the date or the series it names, and adds no second one', async () => {
    const db = new Database(':memory:');
    const tools = new Map<string, (input: unknown) => Promise<{ readonly output: string }>>();
    const mod = createCalendarModule(db, { getTimeZone: () => 'America/New_York' });
    await mod.setup({
      registerRpc: () => {},
      registerTool: (spec) => {
        tools.set(spec.name, async (input) => spec.execute(spec.inputSchema.parse(input), { sessionId: 's' } as Parameters<typeof spec.execute>[1]) as Promise<{ readonly output: string }>);
      },
      publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
    });
    const store = new CalendarStore(db);
    store.upsert({ title: 'Dentist', startIso: '2027-02-01T20:00:00Z', endIso: '2027-02-01T21:00:00Z', notes: 'gate password: tulip-seven' });
    // Mondays at 9 in New York, from winter time into summer time; the last one is the moment the rule ends.
    store.upsert({
      title: 'Standup', startIso: '2027-03-01T14:00:00Z', endIso: '2027-03-01T14:30:00Z', timeZone: 'America/New_York',
      rrule: 'FREQ=WEEKLY;UNTIL=20270329T130000Z', exdates: ['2027-03-22T13:00:00Z'],
    });
    const read = async (): Promise<string> => (await tools.get('calendar_range')!({ fromIso: '2027-01-01T00:00:00Z', toIso: '2027-12-01T00:00:00Z' })).output;
    const change = tools.get('calendar_upsert')!;
    const idOn = async (date: string): Promise<string> => /\[id (.+)\]/.exec((await read()).split('\n').find((line) => line.startsWith(`- ${date}`))!)![1]!;
    const starts = async (title: string): Promise<string[]> => (await read()).split('\n').filter((line) => line.startsWith('- ') && line.includes(title)).map((line) => line.slice(7, 18));

    await change({ id: await idOn('2027-02-01'), title: 'Dentist', startIso: '2027-02-02T10:00:00-05:00', endIso: '2027-02-02T11:00:00-05:00' });
    expect(await starts('Dentist')).toEqual(['02-02T10:00']);
    expect(store.range('2027-02-01T00:00:00Z', '2027-02-04T00:00:00Z').map((ev) => ev.notes)).toEqual(['gate password: tulip-seven']);

    await change({ id: await idOn('2027-03-08'), title: 'Standup', startIso: '2027-03-09T13:00:00-05:00', endIso: '2027-03-09T13:30:00-05:00' });
    await change({ id: await idOn('2027-03-15'), title: 'Standup', location: 'Room 2' });
    expect(await starts('Standup')).toEqual(['03-01T09:00', '03-09T13:00', '03-15T09:00', '03-29T09:00']);

    const series = /^Series (\S+): /m.exec(await read())![1]!;
    await change({ id: series, title: 'Sync', startIso: '2027-03-01T10:00:00-05:00', endIso: '2027-03-01T10:30:00-05:00' });
    expect(await starts('Standup')).toEqual([]);
    expect(await starts('Sync')).toEqual(['03-01T10:00', '03-09T13:00', '03-15T10:00', '03-29T10:00']);
    expect(await read()).toContain('Sync (Room 2)');

    // Kept at Google: a change here would be lost at the next sync, and a second event would be wrong.
    store.accounts.registerAccount({ id: 'g', label: 'Work', provider: 'google-oauth', emailOrUser: 'me@example.test' });
    store.upsert({ id: 'gcal_1', accountId: 'g', title: 'Board', startIso: '2027-05-03T14:00:00Z', endIso: '2027-05-03T15:00:00Z' });
    expect(await read()).toContain('Board [in "Work"]');
    await expect(change({ id: 'gcal_1', title: 'Board', startIso: '2027-05-04T14:00:00Z', endIso: '2027-05-04T15:00:00Z' })).rejects.toThrow(/kept in "Work"/);
    expect(await starts('Board')).toEqual(['05-03T10:00']);
    await mod.dispose?.();
  });

  test('a series changed from any of its dates moves as a whole by what this date moved, and one date moves alone', () => {
    const store = new CalendarStore(new Database(':memory:'), { getTimeZone: () => 'America/New_York' });
    // Mondays and Wednesdays at 9 in New York, from winter time into summer time.
    store.upsert({
      id: 's', title: 'Standup', startIso: '2027-03-08T14:00:00Z', endIso: '2027-03-08T14:30:00Z', timeZone: 'America/New_York', location: 'Room 1',
      rrule: 'FREQ=WEEKLY;BYDAY=MO,WE;COUNT=5', exdates: ['2027-03-17T13:00:00Z'],
    });
    const shown = () => store.range('2027-03-01T00:00:00Z', '2027-04-01T00:00:00Z').map((ev) => ({ ...ev, when: ev.startIso.slice(5, 16) }));
    const time = (iso: string) => ({ ms: Date.parse(iso), isDate: false });
    const date = (iso: string) => ({ ms: Date.parse(`${iso}T00:00:00Z`), isDate: true });
    expect(shown().map((ev) => ev.when)).toEqual(['03-08T14:00', '03-10T14:00', '03-15T13:00', '03-22T13:00']);

    store.changeShownEvent(shown()[1]!.id, 'date', { title: 'Standup, moved', start: time('2027-03-11T14:00:00Z'), end: time('2027-03-11T14:30:00Z') });
    store.changeShownEvent(shown()[2]!.id, 'series', { start: time('2027-03-16T14:00:00Z'), end: time('2027-03-16T15:00:00Z') });
    expect(shown().map((ev) => ev.when)).toEqual(['03-09T15:00', '03-11T14:00', '03-16T14:00', '03-23T14:00']);
    expect(shown().map((ev) => ev.title)).toEqual(['Standup', 'Standup, moved', 'Standup', 'Standup']);
    expect(shown().every((ev) => ev.location === 'Room 1')).toBe(true);

    // To whole days and back to a time.
    store.changeShownEvent(shown()[3]!.id, 'series', { start: date('2027-03-24'), end: date('2027-03-24') });
    expect(shown().map((ev) => `${ev.when} ${ev.allDay ?? false}`)).toEqual(['03-10T00:00 true', '03-11T14:00 false', '03-17T00:00 true', '03-24T00:00 true']);
    store.changeShownEvent(shown()[2]!.id, 'series', { start: time('2027-03-17T12:00:00Z'), end: time('2027-03-17T13:00:00Z') });
    expect(shown().map((ev) => ev.when)).toEqual(['03-10T13:00', '03-11T14:00', '03-17T12:00', '03-24T12:00']);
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
    }) as typeof fetch;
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
        return { sync: () => store.syncSubscription(id), remove: () => store.removeSubscription(id) };
      },
    };
    for (const [name, connectTo] of Object.entries(connect)) {
      const db = new Database(':memory:');
      const store = new CalendarStore(db, { secretStore, fetchImpl });
      store.upsert({ title: 'Own', calendarId: 'primary', startIso: inDays(3).toISOString(), endIso: inDays(4).toISOString() });
      await store.importIcs(icsFile('File'), 'imported', true);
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
      expect(await account.remove()).toBe(true);
      expect([name, ...titles()]).toEqual([name, 'File', 'Own']);
    }
  });

  test('a month long ago is read once when it is looked at, and a sync of the time around today removes nothing of it', async () => {
    const secrets = new Map<string, string>();
    const asked: string[] = [];
    const old = { id: 'old', summary: 'Old', start: { dateTime: '2015-03-05T09:00:00Z' }, end: { dateTime: '2015-03-05T10:00:00Z' } };
    const store = new CalendarStore(new Database(':memory:'), {
      secretStore: { get: (key) => secrets.get(key), set: (key, value) => { secrets.set(key, value); }, delete: (key) => secrets.delete(key) },
      fetchImpl: Object.assign(async (url: unknown) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname.endsWith('/calendarList')) return Response.json({ items: [{ id: 'me@example.test', summary: 'Me', primary: true }] });
        asked.push(pathname);
        const [from, to] = [searchParams.get('timeMin'), searchParams.get('timeMax')];
        return Response.json({ items: from !== null && from < old.end.dateTime && (to === null || to > old.start.dateTime) ? [old] : [] });
      }, { preconnect: fetch.preconnect }),
    });
    const { id } = store.accounts.registerAccount({ label: 'Mine', provider: 'google-oauth', emailOrUser: 'me@example.test', credentials: { accessToken: 'stand-in' } });
    await store.syncAccount('google-oauth', id);
    const march = ['2015-03-01T00:00:00.000Z', '2015-03-31T23:59:59.999Z'] as const;
    const titles = (): string[] => store.range(...march).map((ev) => ev.title);
    expect([await store.isTimeMissing(CalendarStore.stretchOf(...march)), ...titles()]).toEqual([true]);
    expect(await store.readTime(CalendarStore.stretchOf(...march), 500)).toEqual([]);
    expect(titles()).toEqual(['Old']);
    asked.length = 0;
    expect(await store.isTimeMissing(CalendarStore.stretchOf(...march))).toBe(false);
    expect(asked).toEqual([]);
    await store.syncAccount('google-oauth', id);
    expect(titles()).toEqual(['Old']);
  });

  test('a large feed is stored to its last event and loses what is gone, and one that is too large changes nothing', async () => {
    let answer = (): Response => new Response('');
    const feedOf = (from: number, to: number): Response =>
      new Response(icsOf(...Array.from({ length: to - from }, (_, i) => [`UID:${from + i}`, `SUMMARY:${from + i}`, 'DTSTART:20270301T120000Z'])));
    const secrets = new Map<string, string>();
    const db = new Database(':memory:');
    const store = new CalendarStore(db, {
      secretStore: { get: (key) => secrets.get(key), set: (key, value) => { secrets.set(key, value); }, delete: (key) => secrets.delete(key) },
      fetchImpl: Object.assign(async () => answer(), { preconnect: fetch.preconnect }),
    });
    const stored = (): unknown => db.query('SELECT COUNT(*) AS events, MIN(CAST(title AS INTEGER)) AS first, MAX(CAST(title AS INTEGER)) AS last FROM mod_calendar_events').get();
    const { id } = store.accounts.addSubscription({ label: 'Work', url: 'https://feed.example.test/a.ics' });
    answer = () => feedOf(0, 2_300);
    await store.syncSubscription(id);
    expect(stored()).toEqual({ events: 2_300, first: 0, last: 2_299 });
    answer = () => feedOf(200, 2_300);
    await store.syncSubscription(id);
    expect(stored()).toEqual({ events: 2_100, first: 200, last: 2_299 });
    answer = () => new Response('BEGIN:VCALENDAR', { headers: { 'content-length': String(40 * 1024 * 1024) } });
    await expect(store.syncSubscription(id)).rejects.toThrow('"Work" was not read: it is 40 MB, and a calendar can be up to 32 MB. Nothing was changed.');
    expect(stored()).toEqual({ events: 2_100, first: 200, last: 2_299 });
  });
});
