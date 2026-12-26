import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { createCalendarModule } from './index.ts';

function makeRpcHarness() {
  const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
  const ctx: ModuleContext = {
    registerRpc(reg) {
      handlers.set(reg.method, async (raw: unknown) => {
        const parsed = reg.inputSchema.parse(raw);
        return reg.handler(parsed);
      });
    },
    publishEvent(event, sessionId): EventEnvelope {
      return {
        seq: 1,
        eventId: 'ev_calendar_test',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
  };
  return {
    ctx,
    async call(method: string, raw?: unknown): Promise<unknown> {
      const fn = handlers.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return fn(raw);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeFakeFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response): typeof fetch {
  return Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return handler(url, init);
    },
    { preconnect: () => {} },
  );
}

describe('mod-calendar RPC coverage', () => {
  test('calendar.accounts.register, calendar.accounts.remove, calendar.syncGoogle, and calendar.syncMicrosoftGraph manage accounts and sync events', async () => {
    const db = new Database(':memory:');
    const secretMap = new Map<string, string>();
    const secretStore = {
      get: (k: string) => secretMap.get(k),
      set: (k: string, v: string) => { secretMap.set(k, v); },
      delete: (k: string) => secretMap.delete(k),
    };
    const fakeFetch = makeFakeFetch(async (url) => {
      if (url.startsWith('https://www.googleapis.com/calendar/v3/calendars/')) {
        return Response.json({
          items: [
            {
              id: 'gcal_ev_1',
              summary: 'Google Synced Standup',
              start: { dateTime: '2099-12-21T10:00:00Z' },
              end: { dateTime: '2099-12-21T10:30:00Z' },
            },
          ],
        });
      }
      if (url.startsWith('https://www.googleapis.com/calendar/v3/users/me/calendarList')) {
        return Response.json({ items: [{ id: 'owner@example.test', summary: 'Owner', primary: true, selected: true }, { id: 'team', summary: 'Team', selected: true }] });
      }
      if (url.startsWith('https://graph.microsoft.com/v1.0/me/calendar/events')) {
        return Response.json({
          value: [
            {
              id: 'ms_ev_1',
              subject: 'Graph Synced Review',
              start: { dateTime: '2026-12-21T14:00:00.0000000', timeZone: 'UTC' },
              end: { dateTime: '2026-12-21T15:00:00.0000000', timeZone: 'UTC' },
            },
          ],
        });
      }
      return new Response('unexpected url', { status: 404 });
    });

    try {
      const mod = createCalendarModule(db, { secretStore, fetchImpl: fakeFetch });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      // Register Google OAuth account
      const gAcct = await harness.call('calendar.accounts.register', {
        id: 'acct_google_1',
        label: 'Google Primary',
        provider: 'google-oauth',
        emailOrUser: 'owner@example.test',
        credentials: {
          accessToken: ['gcal', 'tok', 'unit', '001'].join('_'),
          expiresAt: Date.now() + 3_600_000,
        },
      });
      expect(isRecord(gAcct) && gAcct.id).toBe('acct_google_1');
      expect(secretMap.has('calendar.account.acct_google_1')).toBe(true);

      // Register Microsoft Graph OAuth account
      const msAcct = await harness.call('calendar.accounts.register', {
        id: 'acct_ms_1',
        label: 'MS Graph',
        provider: 'msgraph-oauth',
        emailOrUser: 'owner@contoso.test',
        credentials: {
          accessToken: ['msgraph', 'tok', 'unit', '002'].join('_'),
          expiresAt: Date.now() + 3_600_000,
        },
      });
      expect(isRecord(msAcct) && msAcct.id).toBe('acct_ms_1');

      // Sync Google and MS Graph via RPC
      expect(await harness.call('calendar.syncGoogle', { calendarId: 'primary', accountId: 'acct_google_1' })).toEqual({ synced: 1 });
      expect(await harness.call('calendar.syncMicrosoftGraph', { accountId: 'acct_ms_1', calendarId: 'msgraph', limit: 25 })).toEqual({ synced: 1 });

      // Without the id of a calendar, every one that the account shows is synced. Switched off, only its own events go
      expect(await harness.call('calendar.syncGoogle', { accountId: 'acct_google_1' })).toEqual({ synced: 2 });
      const eventsIn = (calendarId: string): number =>
        db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM mod_calendar_events WHERE account_id = 'acct_google_1' AND calendar_id = ?").get(calendarId)?.n ?? 0;
      expect([eventsIn('primary'), eventsIn('team')]).toEqual([1, 1]);
      expect(await harness.call('calendar.accounts.setCalendar', { id: 'acct_google_1', calendarId: 'team', isOn: false })).toEqual({ isOn: false });
      expect(await harness.call('calendar.syncGoogle', { accountId: 'acct_google_1' })).toEqual({ synced: 1 });
      expect([eventsIn('primary'), eventsIn('team')]).toEqual([1, 0]);
      await expect(harness.call('calendar.accounts.setCalendar', { id: 'acct_google_1', calendarId: 'other', isOn: true })).rejects.toThrow(/does not have this calendar/);

      // Provider mismatch and unknown account fail closed
      await expect(harness.call('calendar.syncGoogle', { accountId: 'acct_ms_1' })).rejects.toThrow(/not a Google OAuth account/i);
      await expect(harness.call('calendar.syncMicrosoftGraph', { accountId: 'acct_google_1' })).rejects.toThrow(/not a Microsoft Graph account/i);
      await expect(harness.call('calendar.syncGoogle', { accountId: 'missing' })).rejects.toThrow(/not connected/);
      await expect(harness.call('calendar.syncMicrosoftGraph', { accountId: 'missing' })).rejects.toThrow(/not connected/);

      // Remove deletes metadata & secret store entries
      expect(await harness.call('calendar.accounts.remove', { id: 'acct_google_1' })).toEqual({ removed: true });
      expect(secretMap.has('calendar.account.acct_google_1')).toBe(false);
      expect(await harness.call('calendar.accounts.remove', { id: 'acct_google_1' })).toEqual({ removed: false });
      expect(await harness.call('calendar.accounts.remove', { id: 'acct_ms_1' })).toEqual({ removed: true });

      const listed = await harness.call('calendar.accounts.list', {});
      expect(listed).toEqual({ accounts: [], withoutAccount: [] });

      // Schema validation rejects invalid provider and empty remove id
      await expect(
        harness.call('calendar.accounts.register', {
          label: 'Bad',
          provider: 'imap',
          emailOrUser: 'a@b.test',
        }),
      ).rejects.toThrow();
      await expect(harness.call('calendar.accounts.remove', { id: '' })).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('calendar.subscriptions.sync imports ICS feed on 200 and skips import on 304 Not Modified', async () => {
    const db = new Database(':memory:');
    const secretMap = new Map<string, string>();
    const secretStore = {
      get: (k: string) => secretMap.get(k),
      set: (k: string, v: string) => { secretMap.set(k, v); },
      delete: (k: string) => secretMap.delete(k),
    };
    const seenIfNoneMatch: Array<string | null> = [];
    let callCount = 0;
    const sampleIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:sub-ev-1',
      'DTSTART:20261222T120000Z',
      'DTEND:20261222T130000Z',
      'SUMMARY:Subscribed Planning',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const fakeFetch = makeFakeFetch(async (_url, init) => {
      callCount += 1;
      const headers = new Headers(init?.headers);
      seenIfNoneMatch.push(headers.get('if-none-match'));
      if (callCount === 1) {
        return new Response(sampleIcs, {
          status: 200,
          headers: { etag: '"etag-v1"', 'content-type': 'text/calendar' },
        });
      }
      return new Response(null, { status: 304 });
    });

    try {
      const mod = createCalendarModule(db, { secretStore, fetchImpl: fakeFetch });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      const sub = await harness.call('calendar.subscriptions.add', {
        label: 'Team Feed',
        url: 'https://feeds.example.test/team.ics',
        calendarId: 'team',
      });
      if (!isRecord(sub) || typeof sub.id !== 'string') {
        throw new Error('Unexpected subscription add response');
      }

      const first = await harness.call('calendar.subscriptions.sync', { subscriptionId: sub.id });
      expect(first).toEqual({ notModified: false, imported: 1 });

      const second = await harness.call('calendar.subscriptions.sync', { subscriptionId: sub.id });
      expect(second).toEqual({ notModified: true, imported: 0 });
      expect(seenIfNoneMatch).toEqual([null, '"etag-v1"']);

      await expect(harness.call('calendar.subscriptions.sync', { subscriptionId: 'missing_sub' })).rejects.toThrow(/not followed/);
      await expect(harness.call('calendar.subscriptions.sync', { subscriptionId: '' })).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
