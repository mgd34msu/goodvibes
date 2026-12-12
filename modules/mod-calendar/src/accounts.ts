import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafePublicHttpUrlResolved, readBoundedJsonStrict, readBoundedTextStrict } from '@goodvibes/sandbox';
import type { RsvpStatus } from './caldav.ts';

export type CalendarAccountProvider = 'google-oauth' | 'msgraph-oauth' | 'caldav';

export interface CalendarSecretStorePort {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): boolean;
}

export interface CalendarAccountRecord {
  readonly id: string;
  readonly label: string;
  readonly provider: CalendarAccountProvider;
  readonly emailOrUser: string;
  readonly caldavUrl?: string | undefined;
  readonly tokenEndpoint?: string | undefined;
  readonly tenantId?: string | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CalendarAccountCredentials {
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  readonly accessToken?: string | undefined;
  readonly refreshToken?: string | undefined;
  readonly clientId?: string | undefined;
  readonly clientSecret?: string | undefined;
  readonly expiresAt?: number | undefined;
}

export interface CalendarSubscriptionRecord {
  readonly id: string;
  readonly label: string;
  readonly maskedUrl: string;
  readonly calendarId: string;
  readonly etag?: string | undefined;
  readonly lastSyncedAt?: number | undefined;
}

function maskSubscriptionUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.username = '';
    u.password = '';
    u.search = u.search ? '?[REDACTED]' : '';
    u.hash = '';
    return u.toString();
  } catch {
    return '[INVALID_URL]';
  }
}

export class CalendarAccountRegistry {
  constructor(
    private readonly db: Database,
    private readonly secretStore?: CalendarSecretStorePort,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_calendar_accounts (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        provider TEXT NOT NULL,
        email_or_user TEXT NOT NULL,
        caldav_url TEXT,
        token_endpoint TEXT,
        tenant_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_calendar_subscriptions (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        masked_url TEXT NOT NULL,
        calendar_id TEXT NOT NULL,
        etag TEXT,
        last_synced_at INTEGER
      );
    `);
  }

  registerAccount(input: {
    readonly id?: string | undefined;
    readonly label: string;
    readonly provider: CalendarAccountProvider;
    readonly emailOrUser: string;
    readonly caldavUrl?: string | undefined;
    readonly tokenEndpoint?: string | undefined;
    readonly tenantId?: string | undefined;
    readonly credentials?: CalendarAccountCredentials | undefined;
  }): CalendarAccountRecord {
    const id = input.id?.trim() || `cacc_${randomUUID().slice(0, 10)}`;
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(id)) throw new Error('Invalid calendar account identifier');
    const now = Date.now();
    this.db.query(
      `INSERT INTO mod_calendar_accounts
       (id, label, provider, email_or_user, caldav_url, token_endpoint, tenant_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         label = excluded.label,
         provider = excluded.provider,
         email_or_user = excluded.email_or_user,
         caldav_url = excluded.caldav_url,
         token_endpoint = excluded.token_endpoint,
         tenant_id = excluded.tenant_id,
         updated_at = excluded.updated_at`,
    ).run(
      id,
      redactLocalText(input.label.trim()),
      input.provider,
      redactLocalText(input.emailOrUser.trim()),
      input.caldavUrl?.trim() ?? null,
      input.tokenEndpoint?.trim() ?? null,
      input.tenantId?.trim() ?? null,
      now,
      now,
    );
    if (input.credentials && this.secretStore) {
      this.secretStore.set(`calendar.account.${id}`, JSON.stringify(input.credentials));
    }
    return this.getAccount(id)!;
  }

  getAccount(id: string): CalendarAccountRecord | null {
    const r = this.db.query<
      {
        id: string; label: string; provider: string; email_or_user: string;
        caldav_url: string | null; token_endpoint: string | null; tenant_id: string | null;
        created_at: number; updated_at: number;
      },
      [string]
    >('SELECT * FROM mod_calendar_accounts WHERE id = ?').get(id);
    if (!r) return null;
    return {
      id: r.id,
      label: r.label,
      provider: r.provider as CalendarAccountProvider,
      emailOrUser: r.email_or_user,
      ...(r.caldav_url ? { caldavUrl: r.caldav_url } : {}),
      ...(r.token_endpoint ? { tokenEndpoint: r.token_endpoint } : {}),
      ...(r.tenant_id ? { tenantId: r.tenant_id } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listAccounts(): CalendarAccountRecord[] {
    return this.db.query<{ id: string }, []>('SELECT id FROM mod_calendar_accounts ORDER BY created_at ASC')
      .all()
      .map((r) => this.getAccount(r.id)!)
      .filter(Boolean);
  }

  removeAccount(id: string): boolean {
    this.secretStore?.delete(`calendar.account.${id}`);
    return this.db.query('DELETE FROM mod_calendar_accounts WHERE id = ?').run(id).changes > 0;
  }

  readCredentials(id: string): CalendarAccountCredentials | null {
    const raw = this.secretStore?.get(`calendar.account.${id}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as CalendarAccountCredentials;
    } catch {
      return null;
    }
  }

  async resolveFreshAccessToken(accountId: string, nowMs = Date.now()): Promise<string> {
    const acc = this.getAccount(accountId);
    if (!acc) throw new Error(`Unknown calendar account: ${accountId}`);
    const creds = this.readCredentials(accountId);
    if (!creds) throw new Error(`No credentials stored for calendar account "${accountId}"`);
    if (creds.accessToken && (!creds.expiresAt || creds.expiresAt - nowMs > 60_000)) {
      return creds.accessToken;
    }
    if (!creds.refreshToken || !creds.clientId) {
      if (creds.accessToken) return creds.accessToken;
      throw new Error(`Calendar account "${accountId}" OAuth token expired and no refresh_token/client_id is configured`);
    }
    const tokenUrl = acc.tokenEndpoint
      ?? (acc.provider === 'msgraph-oauth'
        ? `https://login.microsoftonline.com/${encodeURIComponent(acc.tenantId ?? 'common')}/oauth2/v2.0/token`
        : 'https://oauth2.googleapis.com/token');
    const validatedUrl = this.fetchImpl === fetch
      ? (await assertSafePublicHttpUrlResolved(tokenUrl)).toString()
      : tokenUrl;

    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: creds.refreshToken,
      client_id: creds.clientId,
    });
    if (creds.clientSecret) form.set('client_secret', creds.clientSecret);
    const resp = await this.fetchImpl(validatedUrl, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`Calendar OAuth refresh failed: HTTP ${resp.status}`);
    const payload = (await readBoundedJsonStrict(resp, 64 * 1024, 'calendar OAuth refresh')) as {
      access_token?: string; refresh_token?: string; expires_in?: number;
    };
    if (!payload.access_token) throw new Error('Calendar OAuth refresh returned no access_token');
    const updated: CalendarAccountCredentials = {
      ...creds,
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token ?? creds.refreshToken,
      expiresAt: nowMs + Math.max(60, payload.expires_in ?? 3600) * 1000,
    };
    this.secretStore?.set(`calendar.account.${accountId}`, JSON.stringify(updated));
    return updated.accessToken!;
  }

  /**
   * RSVP to a Google Calendar event via GET-then-PATCH so all other attendees are preserved intact.
   */
  async rsvpGoogleEvent(accountId: string, eventId: string, attendeeEmail: string, status: RsvpStatus): Promise<{ readonly ok: boolean }> {
    const token = await this.resolveFreshAccessToken(accountId);
    const mapStatus: Readonly<Record<RsvpStatus, string>> = {
      ACCEPTED: 'accepted',
      DECLINED: 'declined',
      TENTATIVE: 'tentative',
      'NEEDS-ACTION': 'needsAction',
    };
    const eventUrl = `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}`;
    const getResp = await this.fetchImpl(eventUrl, {
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!getResp.ok) {
      throw new Error(`Google Calendar pre-RSVP fetch failed (HTTP ${getResp.status}); refusing PATCH to avoid overwriting existing attendees`);
    }
    const existing = (await readBoundedJsonStrict(getResp, 256 * 1024, 'Google Calendar event')) as {
      attendees?: Array<Record<string, unknown>>;
    };
    const existingAttendees: Array<Record<string, unknown>> = Array.isArray(existing.attendees) ? [...existing.attendees] : [];
    const targetLower = attendeeEmail.trim().toLowerCase();
    const idx = existingAttendees.findIndex((a) => typeof a['email'] === 'string' && a['email'].toLowerCase() === targetLower);
    if (idx !== -1) {
      existingAttendees[idx] = { ...existingAttendees[idx], responseStatus: mapStatus[status] };
    } else {
      existingAttendees.push({ email: attendeeEmail.trim(), responseStatus: mapStatus[status] });
    }
    const resp = await this.fetchImpl(eventUrl, {
      method: 'PATCH',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ attendees: existingAttendees }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`Google Calendar RSVP failed: HTTP ${resp.status}`);
    return { ok: true };
  }

  /**
   * Subscribe to an external ICS feed (URL secret stored encrypted; only masked URL persisted in SQLite).
   */
  addSubscription(input: { readonly label: string; readonly url: string; readonly calendarId?: string | undefined }): CalendarSubscriptionRecord {
    const id = `csub_${randomUUID().slice(0, 10)}`;
    const maskedUrl = maskSubscriptionUrl(input.url);
    const calendarId = redactLocalText(input.calendarId?.trim() || `sub_${id}`);
    this.db.query(
      'INSERT INTO mod_calendar_subscriptions (id, label, masked_url, calendar_id) VALUES (?, ?, ?, ?)',
    ).run(id, redactLocalText(input.label.trim()), maskedUrl, calendarId);
    this.secretStore?.set(`calendar.account.sub_${id}`, input.url.trim());
    return { id, label: redactLocalText(input.label.trim()), maskedUrl, calendarId };
  }

  listSubscriptions(): CalendarSubscriptionRecord[] {
    return this.db.query<
      { id: string; label: string; masked_url: string; calendar_id: string; etag: string | null; last_synced_at: number | null },
      []
    >('SELECT * FROM mod_calendar_subscriptions').all().map((r) => ({
      id: r.id,
      label: r.label,
      maskedUrl: r.masked_url,
      calendarId: r.calendar_id,
      ...(r.etag ? { etag: r.etag } : {}),
      ...(r.last_synced_at !== null ? { lastSyncedAt: r.last_synced_at } : {}),
    }));
  }

  /**
   * Fetch an ICS subscription using `If-None-Match` conditional GET (returns `notModified: true` on HTTP 304).
   */
  async fetchSubscriptionIcs(subscriptionId: string): Promise<{
    readonly notModified: boolean;
    readonly icsText?: string | undefined;
    readonly etag?: string | undefined;
    readonly calendarId: string;
  }> {
    const sub = this.listSubscriptions().find((s) => s.id === subscriptionId);
    if (!sub) throw new Error(`Unknown calendar subscription: ${subscriptionId}`);
    const rawUrl = this.secretStore?.get(`calendar.account.sub_${subscriptionId}`);
    if (!rawUrl) throw new Error(`Subscription URL not available in secret store for "${subscriptionId}"`);
    const url = this.fetchImpl === fetch
      ? (await assertSafePublicHttpUrlResolved(rawUrl)).toString()
      : rawUrl;
    const resp = await this.fetchImpl(url, {
      redirect: 'error',
      headers: sub.etag ? { 'if-none-match': sub.etag } : {},
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status === 304) {
      this.db.query('UPDATE mod_calendar_subscriptions SET last_synced_at = ? WHERE id = ?').run(Date.now(), subscriptionId);
      return { notModified: true, calendarId: sub.calendarId, ...(sub.etag ? { etag: sub.etag } : {}) };
    }
    if (!resp.ok) throw new Error(`ICS subscription fetch failed: HTTP ${resp.status}`);
    const icsText = await readBoundedTextStrict(resp, 2 * 1024 * 1024, 'ICS subscription');
    const etag = resp.headers.get('etag') ?? undefined;
    this.db.query('UPDATE mod_calendar_subscriptions SET etag = ?, last_synced_at = ? WHERE id = ?')
      .run(etag ?? null, Date.now(), subscriptionId);
    return { notModified: false, icsText, calendarId: sub.calendarId, ...(etag ? { etag } : {}) };
  }
}
