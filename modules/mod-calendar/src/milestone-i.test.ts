import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import {
  CalendarStore,
  discoverCaldavCalendars,
  expandRruleOccurrences,
  exportEventsToIcs,
  foldIcsLine,
  parseIcsEvents,
  patchAttendeePartstatInIcs,
  putCaldavEvent,
  utcToZonedWallClock,
  type CalendarSecretStorePort,
} from './index.ts';

function memorySecrets(): CalendarSecretStorePort & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (k) => map.get(k),
    set: (k, v) => { map.set(k, v); },
    delete: (k) => map.delete(k),
  };
}

describe('mod-calendar Milestone I parity', () => {
  test('DST-aware TZID RRULE expansion keeps 09:00 America/New_York across spring-forward and honors EXDATE/RDATE', () => {
    // 2026-03-08 is US DST spring-forward day (EST UTC-5 -> EDT UTC-4)
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:standup-1',
      'SUMMARY:Daily Standup',
      'DTSTART;TZID=America/New_York:20260307T090000',
      'DTEND;TZID=America/New_York:20260307T093000',
      'RRULE:FREQ=DAILY;COUNT=4',
      'EXDATE;TZID=America/New_York:20260309T090000',
      'ORGANIZER:mailto:boss@example.test',
      'ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsed = parseIcsEvents(ics, 'work');
    expect(parsed.length).toBe(1);
    const ev = parsed[0]!;
    expect(ev.timeZone).toBe('America/New_York');
    expect(ev.startIso).toBe('2026-03-07T14:00:00.000Z'); // 09:00 EST = 14:00Z
    expect(ev.organizer).toBe('boss@example.test');
    expect(ev.attendees?.[0]?.email).toBe('alice@example.test');

    const occs = expandRruleOccurrences(
      { ...ev, id: ev.id ?? 'standup-1' },
      Date.parse('2026-03-07T00:00:00Z'),
      Date.parse('2026-03-12T00:00:00Z'),
    );
    // 4 occurrences minus 1 EXDATE (Mar 9) = 3 occurrences (Mar 7, Mar 8, Mar 10)
    expect(occs.length).toBe(3);
    // Mar 7: 09:00 EST = 14:00Z; Mar 8 & Mar 10: 09:00 EDT = 13:00Z!
    expect(occs[0]?.startIso).toBe('2026-03-07T14:00:00.000Z');
    expect(occs[1]?.startIso).toBe('2026-03-08T13:00:00.000Z');
    expect(occs[2]?.startIso).toBe('2026-03-10T13:00:00.000Z');
    // Every single occurrence has local hour === 9 in America/New_York
    for (const o of occs) {
      expect(utcToZonedWallClock(Date.parse(o.startIso), 'America/New_York').hour).toBe(9);
    }

    // 75-octet UTF-8 folding never splits multi-byte chars
    const longLine = `SUMMARY:${'🎉'.repeat(30)}`;
    const folded = foldIcsLine(longLine);
    expect(folded.split('\r\n').every((l) => Buffer.byteLength(l, 'utf8') <= 75)).toBe(true);
    expect(folded.replace(/\r\n /g, '')).toBe(longLine);
  });

  test('CalDAV discovery, REPORT sync, PUT with If-Match, and attendee PARTSTAT patching work cleanly', async () => {
    const db = new Database(':memory:');
    let sawPutIfMatch = '';
    const fakeFetch: typeof fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PROPFIND') {
        return new Response(
          `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
             <d:response><d:href>/cal/work/</d:href><d:propstat><d:prop><d:displayname>Work</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype></d:prop></d:propstat></d:response>
           </d:multistatus>`,
          { status: 207 },
        );
      }
      if (method === 'REPORT') {
        return new Response(
          `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
             <d:response><d:href>/cal/work/ev1.ics</d:href><d:propstat><d:prop><d:getetag>"etag-1"</d:getetag><c:calendar-data>BEGIN:VCALENDAR
BEGIN:VEVENT
UID:ev1
SUMMARY:Design Sync
DTSTART:20260401T150000Z
DTEND:20260401T160000Z
ORGANIZER:mailto:lead@acme.test
ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@acme.test
END:VEVENT
END:VCALENDAR</c:calendar-data></d:prop></d:propstat></d:response>
           </d:multistatus>`,
          { status: 207 },
        );
      }
      if (method === 'PUT') {
        sawPutIfMatch = (init?.headers as Record<string, string>)?.['if-match'] ?? '';
        return new Response('', { status: 204, headers: { etag: '"etag-2"' } });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const cals = await discoverCaldavCalendars({ baseUrl: 'https://dav.acme.test/u/', username: 'u', password: 'p', fetchImpl: fakeFetch });
    expect(cals).toEqual([{ href: '/cal/work/', displayName: 'Work' }]);

    const exposure = new ExposureTracker();
    const taintLedger = new UntrustedContentLedger();
    const store = new CalendarStore(db, { fetchImpl: fakeFetch, exposure, taintLedger });

    // Background sync MUST NOT taint any session yet!
    const synced = await store.syncCalDav({ url: 'https://dav.acme.test/cal/work/', username: 'u', password: 'p' });
    expect(synced.synced).toBe(1);
    expect(exposure.isExposed('sess-cal')).toBe(false);

    // Reading with sessionId taints the session on external event read
    const evs = store.range('2026-04-01T00:00:00Z', '2026-04-02T00:00:00Z', undefined, 50, 'sess-cal');
    expect(evs.length).toBe(1);
    expect(evs[0]?.etag).toBe('"etag-1"');
    expect(exposure.isExposed('sess-cal')).toBe(true);

    // Local RSVP + ICS PARTSTAT patching + PUT with If-Match
    const updated = store.rsvp(evs[0]!.id, 'me@acme.test', 'ACCEPTED');
    expect(updated.attendees?.find((a) => a.email === 'me@acme.test')?.status).toBe('ACCEPTED');
    const patchedIcs = patchAttendeePartstatInIcs(exportEventsToIcs([evs[0]!]), 'me@acme.test', 'ACCEPTED');
    expect(patchedIcs).toContain('PARTSTAT=ACCEPTED');
    const putRes = await putCaldavEvent(
      { baseUrl: 'https://dav.acme.test', username: 'u', password: 'p', fetchImpl: fakeFetch },
      'https://dav.acme.test/cal/work/ev1.ics',
      patchedIcs,
      '"etag-1"',
    );
    expect(sawPutIfMatch).toBe('"etag-1"');
    expect(putRes.etag).toBe('"etag-2"');
    db.close();
  });

  test('CalendarAccountRegistry OAuth refresh & ETag ICS subscriptions mask secrets and support HTTP 304', async () => {
    const db = new Database(':memory:');
    const secrets = memorySecrets();
    let subCalls = 0;
    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'gcal-fresh', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('calendar.example.test/feed.ics')) {
        subCalls += 1;
        const inm = (init?.headers as Record<string, string>)?.['if-none-match'];
        if (inm === '"v1"') return new Response('', { status: 304 });
        return new Response(
          'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:sub1\r\nSUMMARY:Holiday\r\nDTSTART:20260704T000000Z\r\nDTEND:20260705T000000Z\r\nEND:VEVENT\r\nEND:VCALENDAR',
          { status: 200, headers: { etag: '"v1"' } },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const store = new CalendarStore(db, { secretStore: secrets, fetchImpl: fakeFetch });
    store.accounts.registerAccount({
      id: 'g1',
      label: 'Personal Google',
      provider: 'google-oauth',
      emailOrUser: 'me@gmail.com',
      credentials: { accessToken: 'old', refreshToken: 'r1', clientId: 'c1', expiresAt: Date.now() - 1000 },
    });
    expect(await store.accounts.resolveFreshAccessToken('g1')).toBe('gcal-fresh');

    const sub = store.accounts.addSubscription({
      label: 'Team Feed',
      url: 'https://calendar.example.test/feed.ics?secret_token=supersecret',
    });
    expect(sub.maskedUrl).not.toContain('supersecret');
    expect(sub.maskedUrl).toContain('[REDACTED]');

    const r1 = await store.syncSubscription(sub.id);
    expect(r1.notModified).toBe(false);
    expect(r1.imported).toBe(1);

    const r2 = await store.syncSubscription(sub.id);
    expect(r2.notModified).toBe(true);
    expect(subCalls).toBe(2);
    db.close();
  });
});
