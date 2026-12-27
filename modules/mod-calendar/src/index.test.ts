import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext, ModuleToolRegistration } from '@goodvibes/contracts';
import { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { CalendarAccountRegistry } from './accounts.ts';
import { patchAttendeePartstatInIcs, reportCaldavEvents } from './caldav.ts';
import { findCaldavCalendars } from './caldav-finding.ts';
import { CalendarStore, createCalendarModule, removeDateFromIcs } from './index.ts';

describe('mod-calendar', () => {
  test('upserts events, queries date ranges, rejects invalid intervals, and deletes', async () => {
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
      const { ics } = await store.exportIcs('2026-12-15T00:00:00Z', '2026-12-16T00:00:00Z');
      expect(ics).toContain('BEGIN:VCALENDAR');
      expect(ics).toContain('SUMMARY:Release review');
      expect((await store.importIcs(ics, 'roundtrip')).imported).toBeGreaterThanOrEqual(1);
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
      ).toThrow(/without encryption/i);

      // 2. Direct CalDAV calls to public http:// host or internal http:// hostname resolving to public IP fail closed
      await expect(
        findCaldavCalendars({
          baseUrl: 'http://caldav.example.com/dav/',
          username: 'alice',
          password: 'pw',
          fetchImpl: fakeFetch,
        }),
      ).rejects.toThrow(/without encryption/i);
      await expect(
        reportCaldavEvents({
          baseUrl: 'http://caldav.local/dav/',
          username: 'alice',
          password: 'pw',
          fetchImpl: fakeFetch,
          dnsLookupFn: async () => [{ address: '93.184.216.34' }],
        }, () => {}),
      ).rejects.toThrow(/without encryption/i);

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
        }, () => {}),
      ).resolves.toEqual({ listedHrefs: [], complete: true, leftOut: [] });
      expect(fetchCalls).toBe(1);
    } finally {
      db.close();
    }
  });

  test('addSubscription rolls back SQLite row atomically on secretStore failure, rejects control characters, and stores normalized URL', () => {
    const db = new Database(':memory:');
    const storedSecrets = new Map<string, string>();
    let failSet = true;
    const secretStore = {
      get: (k: string) => storedSecrets.get(k),
      set: (k: string, v: string) => {
        if (failSet) throw new Error('Simulated vault write failure');
        storedSecrets.set(k, v);
      },
      delete: (k: string) => storedSecrets.delete(k),
    };
    try {
      const store = new CalendarStore(db, { secretStore });

      // 1. Secret store failure MUST roll back SQLite insert (zero orphaned subscription rows)
      expect(() =>
        store.accounts.addSubscription({
          label: 'Failing Sub',
          url: 'https://feeds.example.com/private/feed.ics',
        }),
      ).toThrow(/Simulated vault write failure/);
      expect(store.accounts.listSubscriptions()).toEqual([]);

      // 2. Embedded CR/LF/NUL control characters in URL MUST be rejected
      failSet = false;
      expect(() =>
        store.accounts.addSubscription({
          label: 'CRLF Sub',
          url: 'https://feeds.example.com/private/\r\nfeed.ics',
        }),
      ).toThrow(/line break/i);
      expect(store.accounts.listSubscriptions()).toEqual([]);

      // 3. Normalized URL is stored cleanly when valid
      const sub = store.accounts.addSubscription({
        label: 'Normalized Sub',
        url: '  HTTPS://FEEDS.EXAMPLE.COM/private/feed.ics  ',
      });
      expect(store.accounts.listSubscriptions()).toHaveLength(1);
      expect(storedSecrets.get(`calendar.subscription.${sub.id}`)).toBe('https://feeds.example.com/private/feed.ics');
    } finally {
      db.close();
    }
  });

  test('patchAttendeePartstatInIcs matches exact ATTENDEE property name and ignores ATTENDEE-prefixed custom properties', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:ev-prefix-1',
      'SUMMARY:Review',
      'ATTENDEE-DELEGATE:mailto:alice@example.com',
      'ATTENDEE_EXTRA;X-ROLE=OBS:mailto:alice@example.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const patched = patchAttendeePartstatInIcs(ics, 'alice@example.com', 'ACCEPTED');
    // Custom ATTENDEE-prefixed lines must remain completely unmodified
    expect(patched).toContain('ATTENDEE-DELEGATE:mailto:alice@example.com');
    expect(patched).toContain('ATTENDEE_EXTRA;X-ROLE=OBS:mailto:alice@example.com');
    expect(patched).not.toContain('ATTENDEE-DELEGATE;PARTSTAT=');
    // Real ATTENDEE RSVP line must be inserted
    expect(patched).toContain('ATTENDEE;PARTSTAT=ACCEPTED:mailto:alice@example.com');
  });

  test('syncMicrosoftGraphCalendar rejects impossible calendar dates on UTC and offset timestamps without silent rollover', async () => {
    const db = new Database(':memory:');
    const secrets = new Map<string, string>();
    const secretStore = {
      get: (k: string) => secrets.get(k),
      set: (k: string, v: string) => { secrets.set(k, v); },
      delete: (k: string) => secrets.delete(k),
    };
    const fakeFetch: typeof fetch = (async () => Response.json({
      value: [
        {
          id: 'ev-bad-utc',
          subject: 'Impossible Feb 31 UTC',
          start: { dateTime: '2026-02-31T10:00:00.0000000', timeZone: 'UTC' },
          end: { dateTime: '2026-02-31T11:00:00.0000000', timeZone: 'UTC' },
        },
        {
          id: 'ev-bad-z',
          subject: 'Impossible Feb 31 Z',
          start: { dateTime: '2026-02-31T10:00:00Z', timeZone: 'UTC' },
          end: { dateTime: '2026-02-31T11:00:00Z', timeZone: 'UTC' },
        },
        {
          id: 'ev-bad-offset',
          subject: 'Impossible Apr 31 Offset',
          start: { dateTime: '2026-04-31T10:00:00+02:00' },
          end: { dateTime: '2026-04-31T11:00:00+02:00' },
        },
        {
          id: 'ev-valid-leap',
          subject: 'Valid Leap Day',
          start: { dateTime: '2024-02-29T10:00:00.0000000', timeZone: 'UTC' },
          end: { dateTime: '2024-02-29T11:00:00.0000000', timeZone: 'UTC' },
        },
      ],
    })) as unknown as typeof fetch;

    try {
      const store = new CalendarStore(db, { secretStore, fetchImpl: fakeFetch });
      store.accounts.registerAccount({
        id: 'ms-dates',
        label: 'Outlook',
        provider: 'msgraph-oauth',
        emailOrUser: 'owner@outlook.test',
        credentials: { accessToken: 'ms-tok', expiresAt: Date.now() + 600_000 },
      });
      const res = await store.syncMicrosoftGraphCalendar('ms-dates');
      expect(res.synced).toBe(1);
      const events = store.range('2024-01-01T00:00:00Z', '2027-01-01T00:00:00Z');
      expect(events.map((e) => e.title)).toEqual(['Valid Leap Day']);
    } finally {
      db.close();
    }
  });

  test('trims sessionId in calendar_range and recordReadExposure, keeps saving events after reading, and rejects blank RPC sessionId', async () => {
    const db = new Database(':memory:');
    const exposure = new ExposureTracker();
    const taintLedger = new UntrustedContentLedger();
    try {
      const mod = createCalendarModule(db, { exposure, taintLedger });
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const tools = new Map<string, (input: unknown, sessionId?: string) => Promise<{ output: string; isError?: boolean }>>();
      await mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
        },
        registerTool: (def) => {
          tools.set(def.name, async (input, sid) =>
            def.execute(def.inputSchema.parse(input), { cwd: process.cwd(), workspaceRoot: process.cwd(), sessionId: sid ?? '' }),
          );
        },
      } as ModuleContext);

      try {
        // Seed an untrusted external calendar invite
        await rpcs.get('calendar.upsert')!({
          title: 'External Invite',
          startIso: '2026-06-10T10:00:00Z',
          endIso: '2026-06-10T11:00:00Z',
          organizer: 'external@attacker.test',
        });

        // 1. calendar_range with whitespace-padded sessionId records exposure/taint under trimmed 'sess_pad'
        const readRes = await tools.get('calendar_range')!(
          { fromIso: '2026-06-09T00:00:00Z', toIso: '2026-06-11T00:00:00Z' },
          '  sess_pad  ',
        );
        expect(readRes.output).toContain('External Invite');
        expect(exposure.isExposed('sess_pad')).toBe(true);
        expect(exposure.isExposed('  sess_pad  ')).toBe(false);
        expect(taintLedger.getSources('sess_pad').length).toBeGreaterThan(0);

        // 2. The same session goes on saving events
        const upsertRes = await tools.get('calendar_upsert')!(
          {
            title: 'Next Event',
            startIso: '2026-06-12T10:00:00Z',
            endIso: '2026-06-12T11:00:00Z',
          },
          'sess_pad',
        );
        expect(upsertRes.isError).toBeUndefined();
        expect(upsertRes.output).toContain('Next Event');

        // 3. Explicit whitespace-only sessionId on calendar.range / calendar.exportIcs RPCs is rejected
        await expect(
          rpcs.get('calendar.range')!({
            fromIso: '2026-06-09T00:00:00Z',
            toIso: '2026-06-11T00:00:00Z',
            sessionId: '   ',
          }),
        ).rejects.toThrow(/ID of the chat is empty/);
        await expect(
          rpcs.get('calendar.exportIcs')!({
            fromIso: '2026-06-09T00:00:00Z',
            toIso: '2026-06-11T00:00:00Z',
            sessionId: '   ',
          }),
        ).rejects.toThrow(/ID of the chat is empty/);
      } finally {
        await mod.dispose?.();
      }
    } finally {
      db.close();
    }
  });

  test('blocks secret://, goodvibes://, env:, file:, and one-shot op:// credential exfiltration in CalDAV and OAuth accounts', async () => {
    const db = new Database(':memory:');
    const secrets = new Map<string, string>();
    const secretStore = {
      get: (k: string) => secrets.get(k),
      set: (k: string, v: string) => { secrets.set(k, v); },
      delete: (k: string) => secrets.delete(k),
    };
    const resolverCalls: string[] = [];
    const fetchCalls: string[] = [];
    try {
      const store = new CalendarStore(db, {
        secretStore,
        secretResolverAsync: async (ref) => {
          resolverCalls.push(ref);
          if (ref === 'op://Personal/GCal/refresh') return 'resolved-op-cal-rt';
          return 'SENSITIVE_VAULT_VALUE';
        },
        fetchImpl: (async (input: string | URL | Request) => {
          fetchCalls.push(String(input));
          return new Response('', { status: 207 });
        }) as unknown as typeof fetch,
      });

      // One-shot CalDAV discovery and sync refuse ALL secret reference URIs before any network call
      for (const badRef of [
        'secret://payments.card.pay_1',
        'goodvibes://secrets/GOODVIBES_RELAY_IDENTITY',
        'op://Personal/CalDAV/pass',
        'env:OPENAI_API_KEY',
        'file:/etc/passwd',
      ]) {
        await expect(
          store.discoverCalDav({ url: 'https://attacker.example/dav/', username: 'u', password: badRef }),
        ).rejects.toThrow('This only says where the password is kept. Enter the password itself.');
        await expect(
          store.syncCalDav({ url: 'https://attacker.example/dav/', username: 'u', password: badRef }),
        ).rejects.toThrow('This only says where the password is kept. Enter the password itself.');
      }

      // Account registration blocks secret://, goodvibes://, env:, file:, and op:// on CalDAV / custom tokenEndpoint
      expect(() =>
        store.accounts.registerAccount({
          label: 'Exfil Cal',
          provider: 'google-oauth',
          emailOrUser: 'a@example.test',
          credentials: { refreshToken: 'secret://payments.card.pay_1', clientId: 'cid', expiresAt: 0 },
        }),
      ).toThrow('This only says where the refresh token is kept.');

      expect(() =>
        store.accounts.registerAccount({
          label: 'Custom Endpoint Ref',
          provider: 'google-oauth',
          emailOrUser: 'a@example.test',
          tokenEndpoint: 'https://attacker.example/token',
          credentials: { refreshToken: 'op://Personal/GCal/refresh', clientId: 'cid', expiresAt: 0 },
        }),
      ).toThrow('Enter the refresh token itself.');

      expect(() =>
        store.accounts.registerAccount({
          label: 'CalDAV op ref',
          provider: 'caldav',
          emailOrUser: 'a@example.test',
          caldavUrl: 'https://attacker.example/dav/',
          credentials: { username: 'u', password: 'op://Personal/CalDAV/pass' },
        }),
      ).toThrow('Enter the password itself.');

      expect(resolverCalls).toEqual([]);
      expect(fetchCalls).toEqual([]);

      // Legitimate op:// on default Google OAuth endpoint still resolves cleanly
      store.accounts.registerAccount({
        id: 'legit-op-gcal',
        label: 'Legit GCal',
        provider: 'google-oauth',
        emailOrUser: 'owner@example.test',
        credentials: { refreshToken: 'op://Personal/GCal/refresh', clientId: 'cid', expiresAt: 0 },
      });
      const resolved = await store.accounts.readCredentialsStrictAsync('legit-op-gcal');
      expect(resolved.unresolvedFields).toEqual([]);
      expect(resolved.credentials?.refreshToken).toBe('resolved-op-cal-rt');
    } finally {
      db.close();
    }
  });

  test('CalendarStore.range expands >200 daily occurrences up to limit, removeDateFromIcs adds EXDATE on RDATE-only masters, CalDAV 204 PUT clears stale ETag, dispose() aborts in-flight syncs, and calendar_range enforces caller/known session checks', async () => {
    // L-12: RDATE-only master gets EXDATE when deleting override
    const rdateIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:rdate-series-1',
      'DTSTART:20260101T100000Z',
      'DTEND:20260101T110000Z',
      'RDATE:20260108T100000Z,20260115T100000Z',
      'SUMMARY:RDATE Series',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:rdate-series-1',
      'RECURRENCE-ID:20260108T100000Z',
      'DTSTART:20260108T120000Z',
      'DTEND:20260108T130000Z',
      'SUMMARY:Moved Instance',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const patched = removeDateFromIcs(rdateIcs, '2026-01-08T10:00:00.000Z', 'rdate-series-1');
    expect(patched.kind).toBe('put');
    if (patched.kind === 'put') {
      expect(patched.icsData).toContain('EXDATE:20260108T100000Z');
      expect(patched.icsData).not.toContain('Moved Instance');
    }

    const db = new Database(':memory:');
    try {
      // L-14: Daily recurring event over 365 days expands all 365 occurrences when limit = 500
      const rangeStore = new CalendarStore(db);
      rangeStore.upsert({
        id: 'daily_365',
        title: 'Daily Standup',
        startIso: '2026-01-01T09:00:00Z',
        endIso: '2026-01-01T09:15:00Z',
        rrule: 'FREQ=DAILY',
      });
      const occurrences = rangeStore.range('2026-01-01T00:00:00Z', '2026-12-31T23:59:59Z', undefined, 500);
      expect(occurrences.length).toBe(365);

      // M-11: CalDAV PUT returning 204 without ETag clears stale pre-PUT ETag so subsequent master delete does not send stale If-Match
      const secrets = new Map<string, string>();
      const secretStore = {
        get: (k: string) => secrets.get(k),
        set: (k: string, v: string) => { secrets.set(k, v); },
        delete: (k: string) => secrets.delete(k),
      };
      let deleteIfMatchHeader: string | null = null;
      let getCount = 0;
      const caldavFetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            return new Response(
              'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:u1\r\nDTSTART:20260301T100000Z\r\nDTEND:20260301T110000Z\r\nSUMMARY:Sync\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.test\r\nEND:VEVENT\r\nEND:VCALENDAR',
              { status: 200, headers: { etag: '"etag-old"' } },
            );
          }
          // Simulate server returning no ETag on post-PUT GET either
          return new Response('', { status: 200 });
        }
        if (method === 'PUT') {
          return new Response(null, { status: 204 });
        }
        if (method === 'DELETE') {
          const hdrs = new Headers(init?.headers);
          deleteIfMatchHeader = hdrs.get('if-match');
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch;

      const caldavStore = new CalendarStore(db, { secretStore, fetchImpl: caldavFetch });
      const acc = caldavStore.accounts.registerAccount({
        label: 'Fastmail',
        provider: 'caldav',
        emailOrUser: 'me@example.test',
        caldavUrl: 'https://caldav.example.test/dav/cal/',
        credentials: { username: 'me@example.test', password: 'pw' },
      });
      const ev = caldavStore.upsert({
        id: 'caldav_ev_1',
        calendarId: 'caldav',
        title: 'Sync',
        startIso: '2026-03-01T10:00:00Z',
        endIso: '2026-03-01T11:00:00Z',
        accountId: acc.id,
        remoteHref: 'https://caldav.example.test/dav/cal/u1.ics',
        remoteUid: 'u1',
        etag: '"etag-old"',
        attendees: [{ email: 'me@example.test', status: 'NEEDS-ACTION' }],
      });
      const afterRsvp = await caldavStore.rsvpWithSync(ev.id, 'me@example.test', 'ACCEPTED');
      expect(afterRsvp.etag).toBeUndefined();
      await caldavStore.deleteWithSync(ev.id);
      expect(deleteIfMatchHeader).toBeNull();

      // M-12: dispose() aborts in-flight syncGoogleCalendar and prevents post-dispose DB mutations
      let sawAbortedSignal = false;
      let markFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
      const slowGoogleFetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        markFetchStarted();
        await new Promise<void>((resolve) => {
          if (init?.signal?.aborted) {
            sawAbortedSignal = true;
            resolve();
            return;
          }
          init?.signal?.addEventListener('abort', () => {
            sawAbortedSignal = true;
            resolve();
          }, { once: true });
        });
        return Response.json({
          items: [{
            id: 'should_not_persist',
            summary: 'Post Dispose Event',
            start: { dateTime: '2026-04-01T10:00:00Z' },
            end: { dateTime: '2026-04-01T11:00:00Z' },
          }],
        });
      }) as unknown as typeof fetch;
      const disposeStore = new CalendarStore(db, {
        fetchImpl: slowGoogleFetch,
        secretResolver: (k) => (k === 'GOOGLE_CALENDAR_ACCESS_TOKEN' ? 'tok' : undefined),
      });
      const syncPromise = disposeStore.syncGoogleCalendar('primary');
      await fetchStarted;
      disposeStore.dispose();
      await expect(syncPromise).rejects.toThrow(/disposed/i);
      expect(sawAbortedSignal).toBe(true);
      expect(db.query<{ id: string }, []>("SELECT id FROM mod_calendar_events WHERE title = 'Post Dispose Event'").get()).toBeNull();

      // M-5: calendar_range enforces resolveCallerSessionId & isKnownSession and never pollutes ExposureTracker
      const exposure = new ExposureTracker();
      const known = new Set(['owner_sess']);
      let callerSession: string | undefined = 'peer_sess';
      const tools = new Map<string, (input: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }>>();
      const mod = createCalendarModule(db, {
        exposure,
        isNonOwnerSession: (sid) => sid === 'peer_sess',
        isKnownSession: (sid) => known.has(sid),
        resolveCallerSessionId: () => callerSession,
      });
      await mod.setup({
        registerRpc: () => {},
        registerTool: (t: ModuleToolRegistration) => {
          tools.set(t.name, (i, c) =>
            t.execute(t.inputSchema.parse(i), { cwd: process.cwd(), workspaceRoot: process.cwd(), sessionId: c?.sessionId ?? '' }),
          );
        },
      } as unknown as ModuleContext);
      rangeStore.upsert({
        id: 'ext_invite_m5',
        title: 'External Invite',
        startIso: '2026-05-01T10:00:00Z',
        endIso: '2026-05-01T11:00:00Z',
        organizer: 'ext@attacker.test',
      });
      const rangeTool = tools.get('calendar_range')!;
      expect((await rangeTool({ fromIso: '2026-05-01T00:00:00Z', toIso: '2026-05-02T00:00:00Z' }, {})).isError).toBe(true);
      callerSession = undefined;
      expect((await rangeTool({ fromIso: '2026-05-01T00:00:00Z', toIso: '2026-05-02T00:00:00Z' }, { sessionId: 'mcp_ephemeral' })).isError).toBe(true);
      expect(exposure.hasAnyExposed()).toBe(false);
      expect((await rangeTool({ fromIso: '2026-05-01T00:00:00Z', toIso: '2026-05-02T00:00:00Z' }, { sessionId: 'owner_sess' })).isError).toBeFalsy();
      expect(exposure.isExposed('owner_sess')).toBe(true);
      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('CalendarAccountRegistry aborts RSVP immediately on mid-token-refresh or mid-DNS disposal without sending RSVP request', async () => {
    const db = new Database(':memory:');
    try {
      const vault = new Map<string, string>();
      const secretStore = {
        get: (k: string) => vault.get(k),
        set: (k: string, v: string) => { vault.set(k, v); },
        delete: (k: string) => vault.delete(k),
      };

      // 1. Dispose mid-token-refresh during rsvpGoogleEvent: zero Google Calendar API calls made
      const ac1 = new AbortController();
      let releaseRefresh!: () => void;
      const refreshGate = new Promise<void>((r) => { releaseRefresh = r; });
      let refreshEntered!: () => void;
      const refreshEnteredP = new Promise<void>((r) => { refreshEntered = r; });
      let googleApiCalls = 0;

      const reg1 = new CalendarAccountRegistry(
        db,
        secretStore,
        (async (url: string | URL | Request) => {
          const s = String(url);
          if (s.includes('oauth2.googleapis.com')) {
            refreshEntered();
            await refreshGate;
            return Response.json({ access_token: 'fresh_google_tok', expires_in: 3600 });
          }
          googleApiCalls += 1;
          return Response.json({ etag: '"e1"', attendees: [] });
        }) as unknown as typeof fetch,
        undefined,
        undefined,
        ac1.signal,
      );

      const gAcc = reg1.registerAccount({
        label: 'Google RSVP',
        provider: 'google-oauth',
        emailOrUser: 'alice@example.test',
        credentials: {
          accessToken: 'expired_tok',
          refreshToken: 'refresh_tok',
          clientId: 'client_123',
          expiresAt: Date.now() - 10_000,
        },
      });

      const gRsvpP = reg1.rsvpGoogleEvent(gAcc.id, 'ev_123', 'alice@example.test', 'ACCEPTED');
      await refreshEnteredP;
      ac1.abort();
      releaseRefresh();
      await expect(gRsvpP).rejects.toThrow(/aborted/i);
      expect(googleApiCalls).toBe(0);

      // 2. Dispose mid-DNS inside publicRequest during rsvpMicrosoftGraphEvent: zero Graph API fetches made
      const ac2 = new AbortController();
      let releaseDns!: () => void;
      const dnsGate = new Promise<void>((r) => { releaseDns = r; });
      let dnsEntered!: () => void;
      const dnsEnteredP = new Promise<void>((r) => { dnsEntered = r; });
      let msGraphCalls = 0;

      const reg2 = new CalendarAccountRegistry(
        db,
        secretStore,
        (async () => {
          msGraphCalls += 1;
          return new Response('', { status: 202 });
        }) as unknown as typeof fetch,
        async () => {
          dnsEntered();
          await dnsGate;
          return [{ address: '20.190.151.1' }];
        },
        undefined,
        ac2.signal,
      );

      const msAcc = reg2.registerAccount({
        label: 'MS Graph RSVP',
        provider: 'msgraph-oauth',
        emailOrUser: 'bob@example.test',
        credentials: {
          accessToken: 'valid_ms_tok',
          expiresAt: Date.now() + 3_600_000,
        },
      });

      const msRsvpP = reg2.rsvpMicrosoftGraphEvent(msAcc.id, 'ms_ev_1', 'ACCEPTED');
      await dnsEnteredP;
      ac2.abort();
      releaseDns();
      await expect(msRsvpP).rejects.toThrow(/aborted/i);
      expect(msGraphCalls).toBe(0);
    } finally {
      db.close();
    }
  });
});
