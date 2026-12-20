import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { discoverCaldavCalendars, reportCaldavEvents } from './caldav.ts';
import { CalendarStore } from './index.ts';

describe('mod-calendar', () => {
  test('upserts events, queries date ranges, rejects invalid intervals, and deletes', () => {
    const db = new Database(':memory:');
    try {
      const store = new CalendarStore(db);
      const ev = store.upsert({ title: 'Release review', startIso: '2026-12-15T14:00:00Z', endIso: '2026-12-15T15:00:00Z' });
      expect(() => store.upsert({ title: 'Bad', startIso: '2026-12-15T16:00:00Z', endIso: '2026-12-15T15:00:00Z' })).toThrow();
      expect(store.range('2026-12-15T00:00:00Z', '2026-12-16T00:00:00Z').map((e) => e.id)).toEqual([ev.id]);
      // RRULE recurrence expansion + ICS export/import roundtrip
      store.upsert({ title: 'Daily Standup', startIso: '2026-12-15T09:00:00Z', endIso: '2026-12-15T09:15:00Z', rrule: 'FREQ=DAILY;COUNT=3' });
      const recur = store.range('2026-12-15T00:00:00Z', '2026-12-18T00:00:00Z');
      expect(recur.filter((e) => e.title === 'Daily Standup').length).toBe(3);
      const ics = store.exportIcs('2026-12-15T00:00:00Z', '2026-12-16T00:00:00Z');
      expect(ics).toContain('BEGIN:VCALENDAR');
      expect(ics).toContain('SUMMARY:Release review');
      expect(store.importIcs(ics, 'roundtrip').imported).toBeGreaterThanOrEqual(1);
      expect(store.delete(ev.id)).toBe(true);
    } finally {
      db.close();
    }
  });

  test('refuses cleartext http:// CalDAV Basic Auth and secret ICS subscriptions to public internet hosts', async () => {
    const db = new Database(':memory:');
    const secretMap = new Map<string, string>();
    const secretStore = {
      get: (k: string) => secretMap.get(k),
      set: (k: string, v: string) => { secretMap.set(k, v); },
      delete: (k: string) => secretMap.delete(k),
    };
    let fetchCalls = 0;
    const fakeFetch: typeof fetch = (async () => {
      fetchCalls += 1;
      return new Response('<d:multistatus xmlns:d="DAV:"></d:multistatus>', { status: 207 });
    }) as unknown as typeof fetch;

    try {
      const store = new CalendarStore(db, { secretStore, fetchImpl: fakeFetch });

      // 1. Public http:// CalDAV account registration fails closed
      expect(() =>
        store.accounts.registerAccount({
          label: 'Public HTTP CalDAV',
          provider: 'caldav',
          emailOrUser: 'alice@example.test',
          caldavUrl: 'http://caldav.example.com/dav/',
          credentials: { username: 'alice', password: 'pw' },
        }),
      ).toThrow(/cleartext http:\/\//i);

      // 2. Direct CalDAV calls to public http:// host or internal http:// hostname resolving to public IP fail closed
      await expect(
        discoverCaldavCalendars({
          baseUrl: 'http://caldav.example.com/dav/',
          username: 'alice',
          password: 'pw',
          fetchImpl: fakeFetch,
        }),
      ).rejects.toThrow(/cleartext http:\/\//i);
      await expect(
        reportCaldavEvents({
          baseUrl: 'http://caldav.local/dav/',
          username: 'alice',
          password: 'pw',
          fetchImpl: fakeFetch,
          dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        }),
      ).rejects.toThrow(/cleartext http:\/\//i);

      // 3. Secret ICS subscription rejects cleartext http:// on both addSubscription and fetchSubscriptionIcs
      expect(() =>
        store.accounts.addSubscription({
          label: 'Cleartext Feed',
          url: 'http://feeds.example.com/private/secret-tok/basic.ics',
        }),
      ).toThrow(/https/i);
      const validSub = store.accounts.addSubscription({
        label: 'HTTPS Feed',
        url: 'https://feeds.example.com/private/secret-tok/basic.ics',
      });
      // Tampering stored secret to cleartext http:// must still be refused by fetchSubscriptionIcs
      secretStore.set(`calendar.subscription.${validSub.id}`, 'http://feeds.example.com/private/secret-tok/basic.ics');
      await expect(store.accounts.fetchSubscriptionIcs(validSub.id)).rejects.toThrow(/https/i);
      expect(fetchCalls).toBe(0);

      // 4. Positive control: private LAN/loopback http:// CalDAV resolves cleanly
      await expect(
        reportCaldavEvents({
          baseUrl: 'http://192.168.1.50:5232/dav/',
          username: 'alice',
          password: 'pw',
          fetchImpl: fakeFetch,
          dnsLookupFn: async () => [{ address: '192.168.1.50' }],
        }),
      ).resolves.toEqual([]);
      expect(fetchCalls).toBe(1);
    } finally {
      db.close();
    }
  });
});
