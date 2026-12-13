import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpUrl,
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  readBoundedTextStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { assertSafeAttendeeEmail, isSafeAttendeeEmail, type RsvpStatus } from './caldav.ts';
import { isValidCalendarDate, isValidIanaTimeZone, zonedWallClockToUtcMs } from './timezone.ts';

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

export function maskSubscriptionUrl(rawUrl: string, extraSecrets?: readonly string[]): string {
  try {
    const u = new URL(rawUrl);
    const hadSearch = Boolean(u.search);
    u.username = '';
    u.password = '';
    u.pathname = u.pathname && u.pathname !== '/' ? '/[REDACTED]' : '';
    u.search = hadSearch ? '?[REDACTED]' : '';
    u.hash = '';
    return redactLocalText(u.toString(), extraSecrets);
  } catch {
    return '[INVALID_URL]';
  }
}

function scrubSubscriptionErrorMessage(rawMessage: string, subscriptionUrl: string, extra?: readonly string[]): string {
  const urlSecrets: string[] = [];
  const trimmedUrl = subscriptionUrl.trim();
  if (trimmedUrl.length >= 4) urlSecrets.push(trimmedUrl);
  try {
    const parsed = new URL(trimmedUrl);
    if (parsed.pathname && parsed.pathname !== '/') {
      const trimmedPath = parsed.pathname.replace(/^\/+/, '');
      if (trimmedPath.length >= 4) urlSecrets.push(trimmedPath);
      for (const seg of trimmedPath.split('/')) {
        if (seg.length >= 4) urlSecrets.push(seg);
      }
    }
    for (const [, val] of parsed.searchParams) {
      if (val.length >= 4) urlSecrets.push(val);
    }
    if (parsed.search.length > 1) {
      for (const part of parsed.search.slice(1).split('&')) {
        const eqIdx = part.indexOf('=');
        const rawVal = eqIdx === -1 ? part : part.slice(eqIdx + 1);
        if (rawVal.length >= 4) urlSecrets.push(rawVal);
      }
    }
    if (parsed.password && parsed.password.length >= 4) urlSecrets.push(parsed.password);
  } catch {
    // Best-effort token extraction
  }
  const maskedUrls = rawMessage.replace(/https?:\/\/[^\s"'<>)\]}]+/gi, (match) => {
    const trailing = match.match(/[.,;:!?]+$/)?.[0] ?? '';
    const candidate = trailing ? match.slice(0, -trailing.length) : match;
    return `${maskSubscriptionUrl(candidate, extra)}${trailing}`;
  });
  return redactLocalText(maskedUrls, [...urlSecrets, ...(extra ?? [])]);
}

function normalizeUrlOrigin(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw.trim().toLowerCase() || null;
  }
}

export class CalendarAccountRegistry {
  private readonly inflightRefresh = new Map<string, Promise<string>>();
  private readonly accountGen = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly secretStore?: CalendarSecretStorePort,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly dnsLookupFn?: DnsLookupFn,
    private readonly getExtraSecrets?: (() => readonly string[]) | undefined,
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
    if (input.credentials && !this.secretStore) {
      throw new Error('Encrypted secret store is not configured; refusing to drop calendar account credentials.');
    }
    const trimmedCaldavUrl = input.caldavUrl?.trim();
    const validatedCaldavUrl = trimmedCaldavUrl
      ? assertSafeServiceBaseUrl(trimmedCaldavUrl, 'CalDAV URL', { preserveTrailingSlash: true })
      : null;
    const trimmedTokenEndpoint = input.tokenEndpoint?.trim();
    const validatedTokenEndpoint = trimmedTokenEndpoint
      ? assertSafePublicHttpsUrl(trimmedTokenEndpoint).toString()
      : null;
    const normalizedTenantId = input.tenantId?.trim() || null;

    const existing = this.getAccount(id);
    if (existing && input.credentials === undefined) {
      const changed: string[] = [];
      if (existing.provider !== input.provider) changed.push('provider');
      if (normalizeUrlOrigin(existing.caldavUrl) !== normalizeUrlOrigin(validatedCaldavUrl)) changed.push('caldavUrl');
      if ((existing.tokenEndpoint ?? null) !== validatedTokenEndpoint) changed.push('tokenEndpoint');
      if ((existing.tenantId?.trim() || null) !== normalizedTenantId) changed.push('tenantId');
      if (changed.length > 0) {
        throw new Error(
          `Refused updating calendar account "${id}": changing credential-bearing destination (${changed.join(', ')}) requires explicitly re-supplying credentials.`,
        );
      }
    }

    const now = Date.now();
    const extra = this.getExtraSecrets?.();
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
      redactLocalText(input.label.trim(), extra),
      input.provider,
      redactLocalText(input.emailOrUser.trim(), extra),
      validatedCaldavUrl,
      validatedTokenEndpoint,
      normalizedTenantId,
      now,
      now,
    );
    if (input.credentials) {
      this.secretStore!.set(`calendar.account.${id}`, JSON.stringify(input.credentials));
    }
    this.accountGen.set(id, (this.accountGen.get(id) ?? 0) + 1);
    this.inflightRefresh.delete(id);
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
    this.accountGen.set(id, (this.accountGen.get(id) ?? 0) + 1);
    this.inflightRefresh.delete(id);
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
    const existing = this.inflightRefresh.get(accountId);
    if (existing) return existing;
    const task = this.resolveFreshAccessTokenInner(accountId, nowMs).finally(() => {
      if (this.inflightRefresh.get(accountId) === task) {
        this.inflightRefresh.delete(accountId);
      }
    });
    this.inflightRefresh.set(accountId, task);
    return task;
  }

  private async publicRequest(
    rawUrl: string,
    init: {
      readonly method?: string | undefined;
      readonly headers?: Record<string, string> | undefined;
      readonly body?: string | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly requireHttps?: boolean | undefined;
    },
  ): Promise<Response> {
    const parsed = init.requireHttps ? assertSafePublicHttpsUrl(rawUrl) : assertSafePublicHttpUrl(rawUrl);
    const shouldResolve = this.fetchImpl === fetch || this.dnsLookupFn !== undefined;
    const dest = shouldResolve
      ? await resolveSafePublicDestination(parsed.toString(), this.dnsLookupFn, { requireHttps: init.requireHttps })
      : { url: parsed, addresses: [] as readonly string[] };
    if (this.fetchImpl === fetch && dest.addresses.length > 0) {
      const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
        ...(init.method ? { method: init.method } : {}),
        ...(init.headers ? { headers: init.headers } : {}),
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Unexpected redirect rejected (HTTP ${resp.status})`);
      }
      return resp;
    }
    return this.fetchImpl(dest.url.toString(), {
      ...(init.method ? { method: init.method } : {}),
      redirect: 'error',
      ...(init.headers ? { headers: init.headers } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
  }

  private async resolveFreshAccessTokenInner(accountId: string, nowMs: number): Promise<string> {
    const gen = this.accountGen.get(accountId) ?? 0;
    const acc = this.getAccount(accountId);
    if (!acc) throw new Error(`Unknown calendar account: ${accountId}`);
    const creds = this.readCredentials(accountId);
    if (!creds) throw new Error(`No credentials stored for calendar account "${accountId}"`);
    if (creds.accessToken && (creds.expiresAt === undefined || creds.expiresAt - nowMs > 60_000)) {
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

    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: creds.refreshToken,
      client_id: creds.clientId,
    });
    if (creds.clientSecret) form.set('client_secret', creds.clientSecret);
    const resp = await this.publicRequest(tokenUrl, {
      method: 'POST',
      requireHttps: true,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`Calendar OAuth refresh failed: HTTP ${resp.status}`);
    const payload = (await readBoundedJsonStrict(resp, 64 * 1024, 'calendar OAuth refresh')) as {
      access_token?: string; refresh_token?: string; expires_in?: number;
    };
    if (!payload.access_token) throw new Error('Calendar OAuth refresh returned no access_token');
    if ((this.accountGen.get(accountId) ?? 0) !== gen || !this.getAccount(accountId)) {
      throw new Error(`Account "${accountId}" was removed or rotated during OAuth token refresh`);
    }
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
  async rsvpGoogleEvent(
    accountId: string,
    eventId: string,
    attendeeEmail: string,
    status: RsvpStatus,
    calendarId = 'primary',
  ): Promise<{ readonly ok: boolean }> {
    const safeEmail = assertSafeAttendeeEmail(attendeeEmail);
    const token = await this.resolveFreshAccessToken(accountId);
    const mapStatus: Readonly<Record<RsvpStatus, string>> = {
      ACCEPTED: 'accepted',
      DECLINED: 'declined',
      TENTATIVE: 'tentative',
      'NEEDS-ACTION': 'needsAction',
    };
    const cal = encodeURIComponent(calendarId.trim() || 'primary');
    const eventUrl = `https://www.googleapis.com/calendar/v3/calendars/${cal}/events/${encodeURIComponent(eventId)}`;
    const getResp = await this.publicRequest(eventUrl, {
      requireHttps: true,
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
    const targetLower = safeEmail.toLowerCase();
    const idx = existingAttendees.findIndex((a) => typeof a['email'] === 'string' && a['email'].toLowerCase() === targetLower);
    if (idx !== -1) {
      existingAttendees[idx] = { ...existingAttendees[idx], responseStatus: mapStatus[status] };
    } else {
      existingAttendees.push({ email: safeEmail, responseStatus: mapStatus[status] });
    }
    const resp = await this.publicRequest(eventUrl, {
      method: 'PATCH',
      requireHttps: true,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ attendees: existingAttendees }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`Google Calendar RSVP failed: HTTP ${resp.status}`);
    return { ok: true };
  }

  async deleteGoogleEvent(accountId: string, eventId: string, calendarId = 'primary'): Promise<{ readonly deleted: boolean }> {
    const token = await this.resolveFreshAccessToken(accountId);
    const cal = encodeURIComponent(calendarId.trim() || 'primary');
    const resp = await this.publicRequest(`https://www.googleapis.com/calendar/v3/calendars/${cal}/events/${encodeURIComponent(eventId)}`, {
      method: 'DELETE',
      requireHttps: true,
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    await resp.body?.cancel().catch(() => {});
    if (!resp.ok && resp.status !== 404) throw new Error(`Google Calendar delete failed: HTTP ${resp.status}`);
    return { deleted: resp.status !== 404 };
  }

  /** Fetch Microsoft Graph calendar events (`/v1.0/me/events`). */
  async fetchMicrosoftGraphEvents(accountId: string, limit = 50): Promise<Array<{
    readonly id: string;
    readonly title: string;
    readonly startIso: string;
    readonly endIso: string;
    readonly timeZone?: string | undefined;
    readonly location?: string | undefined;
    readonly notes?: string | undefined;
    readonly organizer?: string | undefined;
    readonly attendees?: ReadonlyArray<{ readonly email: string; readonly name?: string | undefined; readonly status: RsvpStatus }> | undefined;
    readonly etag?: string | undefined;
  }>> {
    const token = await this.resolveFreshAccessToken(accountId);
    const resp = await this.publicRequest(
      `https://graph.microsoft.com/v1.0/me/events?$top=${Math.min(100, Math.max(1, limit))}&$select=id,subject,start,end,location,bodyPreview,organizer,attendees`,
      {
        requireHttps: true,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          prefer: 'outlook.timezone="UTC"',
        },
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!resp.ok) throw new Error(`Microsoft Graph calendar sync failed: HTTP ${resp.status}`);
    const data = (await readBoundedJsonStrict(resp, 1024 * 1024, 'Microsoft Graph calendar')) as {
      value?: Array<{
        id?: string;
        '@odata.etag'?: string;
        subject?: string;
        start?: { dateTime?: string; timeZone?: string };
        end?: { dateTime?: string; timeZone?: string };
        location?: { displayName?: string };
        bodyPreview?: string;
        organizer?: { emailAddress?: { address?: string } };
        attendees?: Array<{ emailAddress?: { address?: string; name?: string }; status?: { response?: string } }>;
      }>;
    };
    const mapMsStatus = (s?: string): RsvpStatus => {
      const low = (s ?? '').toLowerCase();
      if (low === 'accepted' || low === 'organizer') return 'ACCEPTED';
      if (low === 'declined') return 'DECLINED';
      if (low === 'tentativelyaccepted' || low === 'tentative') return 'TENTATIVE';
      return 'NEEDS-ACTION';
    };
    const normalizeGraphDt = (dt?: string, timeZone?: string): string => {
      if (!dt) return '';
      const trimmed = dt.trim();
      if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed)) {
        const ms = Date.parse(trimmed);
        return Number.isNaN(ms) ? '' : new Date(ms).toISOString();
      }
      const tz = timeZone?.trim();
      if (tz && tz.toUpperCase() !== 'UTC' && tz.toUpperCase() !== 'ETC/UTC' && isValidIanaTimeZone(tz)) {
        const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/.exec(trimmed);
        if (m) {
          const year = Number.parseInt(m[1]!, 10);
          const month = Number.parseInt(m[2]!, 10);
          const day = Number.parseInt(m[3]!, 10);
          const hour = Number.parseInt(m[4]!, 10);
          const minute = Number.parseInt(m[5]!, 10);
          const second = Number.parseInt(m[6] ?? '0', 10);
          if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return '';
          const utcMs = zonedWallClockToUtcMs({ year, month, day, hour, minute, second }, tz);
          return Number.isFinite(utcMs) ? new Date(utcMs).toISOString() : '';
        }
      }
      const ms = Date.parse(`${trimmed}Z`);
      return Number.isNaN(ms) ? '' : new Date(ms).toISOString();
    };
    const out: Array<{
      id: string; title: string; startIso: string; endIso: string;
      timeZone?: string | undefined; location?: string | undefined; notes?: string | undefined;
      organizer?: string | undefined;
      attendees?: ReadonlyArray<{ readonly email: string; readonly name?: string | undefined; readonly status: RsvpStatus }> | undefined;
      etag?: string | undefined;
    }> = [];
    for (const ev of data.value ?? []) {
      const startIso = normalizeGraphDt(ev.start?.dateTime, ev.start?.timeZone);
      const endIso = normalizeGraphDt(ev.end?.dateTime, ev.end?.timeZone);
      if (!ev.id || !ev.subject?.trim() || !startIso || !endIso || Date.parse(endIso) < Date.parse(startIso)) continue;
      const attendees = (ev.attendees ?? [])
        .filter((a) => typeof a.emailAddress?.address === 'string' && isSafeAttendeeEmail(a.emailAddress.address))
        .map((a) => ({
          email: a.emailAddress!.address!.trim(),
          ...(a.emailAddress?.name ? { name: a.emailAddress.name } : {}),
          status: mapMsStatus(a.status?.response),
        }));
      out.push({
        id: ev.id,
        title: ev.subject,
        startIso,
        endIso,
        ...(ev.start?.timeZone ? { timeZone: ev.start.timeZone } : {}),
        ...(ev.location?.displayName ? { location: ev.location.displayName } : {}),
        ...(ev.bodyPreview ? { notes: ev.bodyPreview } : {}),
        ...(ev.organizer?.emailAddress?.address ? { organizer: ev.organizer.emailAddress.address } : {}),
        ...(attendees.length > 0 ? { attendees } : {}),
        ...(ev['@odata.etag'] ? { etag: ev['@odata.etag'] } : {}),
      });
    }
    return out;
  }

  /** RSVP to a Microsoft Graph calendar event (`/accept`, `/decline`, `/tentativelyAccept`). */
  async rsvpMicrosoftGraphEvent(accountId: string, eventId: string, status: RsvpStatus): Promise<{ readonly ok: boolean }> {
    if (status === 'NEEDS-ACTION') {
      throw new Error('Microsoft Graph calendar RSVP does not support NEEDS-ACTION (use ACCEPTED, DECLINED, or TENTATIVE).');
    }
    const token = await this.resolveFreshAccessToken(accountId);
    const action = status === 'ACCEPTED' ? 'accept' : status === 'DECLINED' ? 'decline' : 'tentativelyAccept';
    const resp = await this.publicRequest(
      `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(eventId)}/${action}`,
      {
        method: 'POST',
        requireHttps: true,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sendResponse: true }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    await resp.body?.cancel().catch(() => {});
    if (!resp.ok) throw new Error(`Microsoft Graph RSVP failed: HTTP ${resp.status}`);
    return { ok: true };
  }

  /** Delete a Microsoft Graph calendar event. */
  async deleteMicrosoftGraphEvent(accountId: string, eventId: string): Promise<{ readonly deleted: boolean }> {
    const token = await this.resolveFreshAccessToken(accountId);
    const resp = await this.publicRequest(
      `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(eventId)}`,
      {
        method: 'DELETE',
        requireHttps: true,
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      },
    );
    await resp.body?.cancel().catch(() => {});
    if (!resp.ok && resp.status !== 404) throw new Error(`Microsoft Graph delete failed: HTTP ${resp.status}`);
    return { deleted: resp.status !== 404 };
  }

  /**
   * Subscribe to an external ICS feed (URL secret stored encrypted; only masked URL persisted in SQLite).
   */
  addSubscription(input: { readonly label: string; readonly url: string; readonly calendarId?: string | undefined }): CalendarSubscriptionRecord {
    if (!this.secretStore) {
      throw new Error('Encrypted secret store is not configured; refusing to drop calendar subscription URL.');
    }
    assertSafePublicHttpUrl(input.url);
    const id = `csub_${randomUUID().slice(0, 10)}`;
    const extra = this.getExtraSecrets?.();
    const maskedUrl = maskSubscriptionUrl(input.url, extra);
    const calendarId = redactLocalText(input.calendarId?.trim() || `sub_${id}`, extra);
    const label = redactLocalText(input.label.trim(), extra);
    this.db.query(
      'INSERT INTO mod_calendar_subscriptions (id, label, masked_url, calendar_id) VALUES (?, ?, ?, ?)',
    ).run(id, label, maskedUrl, calendarId);
    this.secretStore.set(`calendar.subscription.${id}`, input.url.trim());
    return { id, label, maskedUrl, calendarId };
  }

  removeSubscription(id: string): boolean {
    const res = this.db.query('DELETE FROM mod_calendar_subscriptions WHERE id = ?').run(id);
    if (res.changes > 0) {
      this.secretStore?.delete(`calendar.subscription.${id}`);
    }
    return res.changes > 0;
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
    const rawUrl = this.secretStore?.get(`calendar.subscription.${subscriptionId}`)
      ?? this.secretStore?.get(`calendar.account.sub_${subscriptionId}`);
    if (!rawUrl) throw new Error(`Subscription URL not available in secret store for "${subscriptionId}"`);
    let resp: Response;
    try {
      resp = await this.publicRequest(rawUrl, {
        headers: sub.etag ? { 'if-none-match': sub.etag } : {},
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubSubscriptionErrorMessage(msg, rawUrl, this.getExtraSecrets?.()));
    }
    if (resp.status === 304) {
      this.db.query('UPDATE mod_calendar_subscriptions SET last_synced_at = ? WHERE id = ?').run(Date.now(), subscriptionId);
      return { notModified: true, calendarId: sub.calendarId, ...(sub.etag ? { etag: sub.etag } : {}) };
    }
    if (!resp.ok) throw new Error(`ICS subscription fetch failed: HTTP ${resp.status}`);
    let icsText: string;
    try {
      icsText = await readBoundedTextStrict(resp, 2 * 1024 * 1024, 'ICS subscription');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(scrubSubscriptionErrorMessage(msg, rawUrl, this.getExtraSecrets?.()));
    }
    const etag = resp.headers.get('etag') ?? undefined;
    this.db.query('UPDATE mod_calendar_subscriptions SET etag = ?, last_synced_at = ? WHERE id = ?')
      .run(etag ?? null, Date.now(), subscriptionId);
    return { notModified: false, icsText, calendarId: sub.calendarId, ...(etag ? { etag } : {}) };
  }
}
