import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { onlySaysWhere, PageTrail, partHasLineBreak, partsNotRead, type KeyPlaces, type OutsideKey } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  isRestrictedHost,
  openSafePublic,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  requestUntilSilent,
  resolveSafePublicDestination,
  runStatements,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { assertSafeAttendeeEmail, assertSafeCaldavBaseUrl, type RsvpStatus } from './caldav.ts';
import type { ListedCalendar } from './account-calendars.ts';
import { GraphFileReader, readGraphEvent, readGraphTime, type GraphEventPayload, type GraphSeriesPayload, type MicrosoftGraphEvent } from './graph-events.ts';
import { inSlices, MAX_CALENDAR_BYTES, NO_TITLE, tooLargeError } from './ics-parts.ts';
import type { FileEvent } from './ics-writing.ts';
import { hasTable } from './migrations.ts';
import { completeWithSeries, EVER, KEPT_AHEAD_MS, KEPT_BACK_MS, withoutDayAtEnds, type Stretch } from './stretches.ts';
import { asSyncError, CALENDAR_IS_GONE, CalendarSyncError, movedAway, notReadThere, partlySynced, refusedChange, refusedSync, whyRequestFailed } from './sync-errors.ts';
import { FIRST_CALENDAR } from './sync-marks.ts';

/** A large feed takes its time. It is given up when it sends nothing for a while. */
const FEED_SILENCE_MS = 30_000;
/** How far the size of a feed that is too large is counted. */
const FEED_COUNTED_BYTES = 4 * MAX_CALENDAR_BYTES;

export type CalendarAccountProvider = 'google-oauth' | 'msgraph-oauth' | 'caldav';

export interface CalendarSecretStorePort extends KeyPlaces {
  get(key: string): string | undefined;
  getAsync?(key: string): Promise<string | undefined>;
  /** Also of one whose value can't be read from where it is kept. */
  has?(key: string): boolean;
  set(key: string, value: string, isFor?: string): void;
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

export interface MicrosoftGraphListing {
  readonly events: readonly MicrosoftGraphEvent[];
  /** The ids of all events Microsoft listed, also of those that cannot be shown. */
  readonly listedIds: ReadonlySet<string>;
  /** The ids of the series themselves; their dates are events of their own. */
  readonly seriesIds: ReadonlySet<string>;
  /** The time in which every event and every date of a series was listed. Missing when that list broke off. */
  readonly completeBetween?: Stretch | undefined;
  /** Whether every single event and every series was listed, of any time. */
  readonly completeOtherwise: boolean;
  /** The times in which nothing is missing. In the others there can be more dates of a series. */
  readonly completeAt: readonly Stretch[];
}

const SIGN_IN_AT = { 'google-oauth': 'Google', 'msgraph-oauth': 'Microsoft' } as const;
/** What keeps a calendar of Google or Microsoft signed in. */
export const CONNECT_WITH_TOKENS = 'Sign in again with a refresh token and its client ID: they keep it signed in.';

/** Sends a request in the name of an account. */
export type SignedRequest = (url: string, init: {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}) => Promise<Response>;

/** The answer to the question what has changed in a calendar since it was read. `mark` is for the next time. */
export interface SyncNews {
  readonly isNew: boolean;
  readonly mark: string | null;
}

/** A calendar as Microsoft Graph gives it. */
interface GraphCalendarPayload {
  readonly id?: string;
  readonly name?: string;
  readonly isDefaultCalendar?: boolean;
  readonly owner?: { readonly name?: string; readonly address?: string };
}

/** What the person can do when a sign-in does not allow the list of calendars. */
export const NEEDS_CALENDAR_RIGHT = {
  'google-oauth': 'Sign in again with a refresh token that has the right https://www.googleapis.com/auth/calendar.',
  'msgraph-oauth': 'Sign in again with a refresh token that has the right Calendars.ReadWrite.',
} as const;

interface GraphPage<T = GraphEventPayload> {
  readonly value?: T[];
  readonly '@odata.nextLink'?: string;
  /** On the last page: where to ask later for what has changed since. */
  readonly '@odata.deltaLink'?: string;
}

interface GraphMark {
  readonly link: string;
  /** The link knows the events of a fixed stretch of time. From then on that lies too far back. */
  readonly until: number;
}

const GRAPH_CHANGES_MS = 30 * 86_400_000;
/** Events that are asked for changes come with their whole texts, so there are fewer of them on a page. */
const GRAPH_CHANGES_PAGE_SIZE = 50;
const MAX_GRAPH_CHANGES_PAGES = 400;

function readGraphMark(mark: string | null): GraphMark | undefined {
  try {
    const { link, until } = JSON.parse(mark ?? '{}') as Partial<GraphMark>;
    return typeof link === 'string' && typeof until === 'number' ? { link, until } : undefined;
  } catch {
    return undefined;
  }
}

/** Such an address is followed with the account's token, so it has to be Microsoft's own. */
function graphAddress(raw: string): string {
  const parsed = assertSafePublicHttpsUrl(raw);
  if (parsed.origin !== 'https://graph.microsoft.com' || !parsed.pathname.startsWith('/v1.0/')) {
    throw new Error('Microsoft names an address outside Microsoft Graph for more of the calendar, so it was not read.');
  }
  return parsed.toString();
}

const GRAPH_PAGE_SIZE = 250;
const GRAPH_CALENDARS_PAGE_SIZE = 100;

/** The path of a calendar of the mailbox that is signed in to. Its main one has one that needs no id. */
function graphCalendarPath(calendarId: string): string {
  if (calendarId === FIRST_CALENDAR['msgraph-oauth']) return '/v1.0/me/calendar';
  const path = `/v1.0/me/calendars/${encodeURIComponent(assertSafeCalendarPathSegment(calendarId, 'Microsoft Graph calendarId'))}`;
  return new URL(assertExactPathname(`https://graph.microsoft.com${path}`, path, 'Microsoft Graph calendarId')).pathname;
}

const GRAPH_EVENT_FIELDS = '$select=id,type,seriesMasterId,subject,start,end,isAllDay,isCancelled,location,body,organizer,attendees';
/** The times in UTC, and what was written for an event as text. */
const GRAPH_EVENTS_PREFERRED = 'outlook.timezone="UTC", outlook.body-content-type="text"';
/** What a calendar file needs besides. */
const GRAPH_FILE_FIELDS = 'iCalUId,recurrence,originalStart,originalStartTimeZone';
/** One less than Outlook answers at a time, so that something else can be asked meanwhile. */
const GRAPH_SERIES_AT_ONCE = 3;

/** Where a calendar gives each date of a series as an event of its own. */
function graphViewUrl(calendarId: string, { fromMs, toMs }: Stretch): string {
  return `https://graph.microsoft.com${graphCalendarPath(calendarId)}/calendarView?startDateTime=${new Date(fromMs).toISOString()}&endDateTime=${new Date(toMs).toISOString()}&$top=${GRAPH_PAGE_SIZE}&${GRAPH_EVENT_FIELDS}`;
}

/** What was typed as the address of a feed. Links that calendars offer often begin with webcal:// and lead to the same file. */
function feedAddress(typed: string): string {
  if (/[\r\n\0]/.test(typed.trim())) throw new Error(partHasLineBreak('address'));
  const address = typed.trim().replace(/^webcals?:\/\//i, 'https://');
  if (!URL.canParse(address)) throw new Error('That is no address of a feed. Write it like https://example.com/team.ics.');
  const { protocol, username, password, hostname } = new URL(address);
  if (protocol !== 'https:') throw new Error('A feed is read only over an encrypted connection. Use an address with https://.');
  if (username || password) throw new Error("The address of a feed can't have a user name or password in it.");
  if (isRestrictedHost(hostname)) throw new Error(`Only feeds on the internet can be followed, and ${hostname} is not there.`);
  return assertSafePublicHttpsUrl(address).toString();
}

export function maskSubscriptionUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const hadSearch = Boolean(u.search);
    u.username = '';
    u.password = '';
    u.pathname = u.pathname && u.pathname !== '/' ? '/[REDACTED]' : '';
    u.search = hadSearch ? '?[REDACTED]' : '';
    u.hash = '';
    return u.toString();
  } catch {
    return '[INVALID_URL]';
  }
}

function scrubSubscriptionErrorMessage(rawMessage: string, subscriptionUrl: string): string {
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
  const maskedUrls = rawMessage
    .replace(/(^|[\s=,;:'"(\[<])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)[^\s"'<>)\]}]+/gi, '$1[REDACTED_SECRET_REF]')
    .replace(/https?:\/\/[^\s"'<>)\]}]+/gi, (match) => {
      const trailing = match.match(/[.,;:!?]+$/)?.[0] ?? '';
      const candidate = trailing ? match.slice(0, -trailing.length) : match;
      return `${maskSubscriptionUrl(candidate)}${trailing}`;
    });
  return redactKnownValues(maskedUrls, urlSecrets);
}

/** Stands before the version of a feed whose server gives none: a digest of its text, and the time the server names for it. */
const OWN_FEED_VERSION = 'text:';

const headerText = (raw: string | null | undefined): string => raw?.replace(/[\r\n\0]+/g, '').trim() ?? '';

function feedVersion(resp: Response, pieces: readonly string[]): string {
  const etag = headerText(resp.headers.get('etag'));
  if (etag) return etag;
  const digest = createHash('sha256');
  for (const piece of pieces) digest.update(piece);
  return `${OWN_FEED_VERSION}${digest.digest('hex')} ${headerText(resp.headers.get('last-modified'))}`.trimEnd();
}

/** Asks the server for the feed only when it is another than the one with this version. */
function ifFeedChanged(version: string | undefined): Record<string, string> {
  const known = headerText(version);
  if (!known) return {};
  // Apache names a compressed answer "…-gzip", but knows only the version without that when it is asked again.
  const plain = known.replace(/-gzip"$/, '"');
  if (!known.startsWith(OWN_FEED_VERSION)) return { 'if-none-match': plain === known ? known : `${known}, ${plain}` };
  const time = known.slice(known.indexOf(' ') + 1);
  return known.includes(' ') ? { 'if-modified-since': time } : {};
}

const SAFE_CALENDAR_TENANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * H-17: Validate Microsoft OAuth tenantId path segments before constructing URLs.
 */
export function assertSafeCalendarTenantId(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('..')
    || !SAFE_CALENDAR_TENANT_ID_RE.test(trimmed)
  ) {
    throw new Error('Invalid Microsoft OAuth tenantId: must be a safe path segment (no ".", "..", slashes, or control chars)');
  }
  return trimmed;
}

/**
 * H-17: Validate REST path segments (`calendarId`, `eventId`, remote IDs) before interpolating into
 * Google Calendar / Microsoft Graph URLs so `.` and `..` (which survive `encodeURIComponent()`!)
 * or slashes/control chars can never traverse to parent collections (e.g. `DELETE /calendars/<id>`).
 */
export function isSafeCalendarPathSegment(raw: string): boolean {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.length > 512
    || /[/\\?\x00-\x1f\x7f\s]/.test(trimmed)
    || /%(?:2[ef]|5c)/i.test(trimmed)
  ) {
    return false;
  }
  try {
    const decoded = decodeURIComponent(trimmed);
    if (decoded === '.' || decoded === '..' || /[/\\\x00-\x1f\x7f]/.test(decoded)) {
      return false;
    }
  } catch {
    // Allow literal '%' only if it doesn't encode traversal/separators; otherwise reject malformed traversal encodings
    if (trimmed.includes('%')) return false;
  }
  return true;
}

export function assertSafeCalendarPathSegment(raw: string, label: string): string {
  if (!isSafeCalendarPathSegment(raw)) {
    throw new Error(`Invalid ${label}: disallowed path-traversal segment, slash, or control characters`);
  }
  return raw.trim();
}

/**
 * Where the sign-in of an account is sent. It is stored with it, for the account itself is stored elsewhere: when the
 * service ends between the two, the new password stands there with the former server, and is not sent to that one.
 */
function destinationOf({ provider, caldavUrl, tokenEndpoint, tenantId }: CalendarAccountRecord): string {
  return JSON.stringify([provider, normalizeUrlOrigin(caldavUrl), tokenEndpoint, tenantId?.trim()]);
}

function assertExactPathname(url: string, expectedPathname: string, label: string): string {
  const parsed = new URL(url);
  if (parsed.pathname !== expectedPathname) {
    throw new Error(`Invalid ${label}: resolved URL pathname escaped expected REST endpoint`);
  }
  return parsed.toString();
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
  /** What was begun last in each Microsoft account. */
  private readonly outlookTurns = new Map<string, Promise<void>>();

  constructor(
    private readonly db: Database,
    private readonly secretStore?: CalendarSecretStorePort,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly dnsLookupFn?: DnsLookupFn,
    private readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined,
    private readonly disposeSignal?: AbortSignal | undefined,
    private readonly on: {
      /** The list of accounts and feeds, or what one of them brought, is another now. */
      readonly changed: () => void;
      /** An account or a feed was added, or has a new sign-in. */
      readonly connected: (id: string) => void;
    } = { changed: () => {}, connected: () => {} },
    private readonly outsideKey?: ((ref: string) => OutsideKey | undefined) | undefined,
  ) {
    runStatements(this.db, `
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
    this.secretStore?.noteFor?.(Object.fromEntries(this.listAccounts().map((account) => [`calendar.account.${account.id}`, destinationOf(account)])));
  }

  registerAccount(given: {
    readonly id?: string | undefined;
    readonly label: string;
    readonly provider: CalendarAccountProvider;
    readonly emailOrUser: string;
    readonly caldavUrl?: string | undefined;
    readonly tokenEndpoint?: string | undefined;
    readonly tenantId?: string | undefined;
    readonly credentials?: CalendarAccountCredentials | undefined;
  }): CalendarAccountRecord {
    const trimmedCaldavUrl = given.caldavUrl?.trim();
    const validatedCaldavUrl = trimmedCaldavUrl
      ? assertSafeCaldavBaseUrl(trimmedCaldavUrl, { rejectPublicHttpHostname: true })
      : null;
    // Connecting a calendar again, with a new password for instance, makes no second account. What is left out stays.
    const connected = given.id?.trim() ? undefined : this.listAccounts().find((account) => account.provider === given.provider
      && account.emailOrUser.toLowerCase() === given.emailOrUser.trim().toLowerCase()
      && (account.caldavUrl ?? null) === validatedCaldavUrl);
    const input = connected === undefined ? given : {
      ...given,
      id: connected.id,
      tokenEndpoint: given.tokenEndpoint ?? connected.tokenEndpoint,
      tenantId: given.tenantId ?? connected.tenantId,
    };
    const id = input.id?.trim() || `cacc_${randomUUID().slice(0, 10)}`;
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(id)) throw new Error('Invalid calendar account identifier');
    if (input.credentials && !this.secretStore) {
      throw new Error('Encrypted secret store is not configured; refusing to drop calendar account credentials.');
    }
    const trimmedTokenEndpoint = input.tokenEndpoint?.trim();
    const validatedTokenEndpoint = trimmedTokenEndpoint
      ? assertSafePublicHttpsUrl(trimmedTokenEndpoint).toString()
      : null;
    const rawTenantId = input.tenantId?.trim();
    const normalizedTenantId = rawTenantId ? assertSafeCalendarTenantId(rawTenantId) : null;

    if (input.credentials) {
      CalendarAccountRegistry.assertSafeCredentialsInput(
        input.provider,
        input.credentials,
        validatedTokenEndpoint !== null,
      );
    }

    const existing = this.getAccount(id);
    if (existing && input.credentials === undefined) {
      const changed: string[] = [];
      if (existing.provider !== input.provider) changed.push('provider');
      if (normalizeUrlOrigin(existing.caldavUrl) !== normalizeUrlOrigin(validatedCaldavUrl)) changed.push('caldavUrl');
      if ((existing.tokenEndpoint ?? null) !== validatedTokenEndpoint) changed.push('tokenEndpoint');
      if ((existing.tenantId?.trim() || null) !== normalizedTenantId) changed.push('tenantId');
      if (changed.length > 0) {
        throw new Error(`To change ${changed.join(', ')} of "${existing.label}", enter its sign-in again.`);
      }
    }

    const now = Date.now();
    const formerKeys = this.secretStore?.get(`calendar.account.${id}`);
    const formerPlace = this.secretStore?.savedFor?.(`calendar.account.${id}`);
    let hasNewKeys = false;
    const savepoint = `sp_reg_cal_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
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
        input.label.trim(),
        input.provider,
        input.emailOrUser.trim(),
        validatedCaldavUrl,
        validatedTokenEndpoint,
        normalizedTenantId,
        now,
        now,
      );
      if (input.credentials) {
        this.storeCredentials(id, input.credentials);
        hasNewKeys = true;
      }
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch { /* ignore rollback cleanup error */ }
      try {
        // The calendar keeps its former server, so the new password must not be sent there.
        if (hasNewKeys && formerKeys !== undefined) this.secretStore!.set(`calendar.account.${id}`, formerKeys, formerPlace);
        else if (hasNewKeys) this.secretStore!.delete(`calendar.account.${id}`);
      } catch { /* what went wrong first is told */ }
      throw err;
    }
    this.accountGen.set(id, (this.accountGen.get(id) ?? 0) + 1);
    this.inflightRefresh.delete(id);
    // It can be another calendar behind the same address now.
    if (hasTable(this.db, 'mod_calendar_sync_marks')) this.db.query('UPDATE mod_calendar_sync_marks SET mark = NULL WHERE source = ?').run(id);
    this.on.connected(id);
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
    const removed = this.db.transaction(() => {
      if (hasTable(this.db, 'mod_calendar_events')) this.db.query('DELETE FROM mod_calendar_events WHERE account_id = ?').run(id);
      for (const table of ['mod_calendar_sync_marks', 'mod_calendar_calendars', 'mod_calendar_lists']) {
        if (hasTable(this.db, table)) this.db.query(`DELETE FROM ${table} WHERE source = ?`).run(id);
      }
      return this.db.query('DELETE FROM mod_calendar_accounts WHERE id = ?').run(id).changes > 0;
    })();
    this.on.changed();
    return removed;
  }

  private static readonly EXTERNAL_SECRET_REF_RE = /^(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
  private static readonly UNRESOLVED_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
  private static readonly DISALLOWED_INTERNAL_OR_LOCAL_REF_RE = /(?:^|[\s=,;:'"])(?:(?:secret|goodvibes):\/\/|(?:env|file):)/i;
  private static readonly ALLOWED_OP_REF_RE = /^op:\/\//i;
  private static readonly AUTH_PREFIXED_OP_REF_RE = /^([A-Za-z][A-Za-z0-9._-]*\s+)(op:\/\/.*)$/i;

  private static assertSafeCredentialsInput(
    provider: CalendarAccountProvider,
    credentials: CalendarAccountCredentials,
    hasCustomTokenEndpoint: boolean,
  ): void {
    const fields: ReadonlyArray<readonly [string, string | undefined]> = [
      ['username', credentials.username],
      ['password', credentials.password],
      ['accessToken', credentials.accessToken],
      ['refreshToken', credentials.refreshToken],
      ['clientId', credentials.clientId],
      ['clientSecret', credentials.clientSecret],
    ];
    for (const [name, raw] of fields) {
      if (raw === undefined) continue;
      if (/[\r\n\0]/.test(raw)) {
        throw new Error(partHasLineBreak(name));
      }
      const trimmed = raw.trim();
      if (!trimmed || !CalendarAccountRegistry.isUnresolvedSecretRef(trimmed)) continue;
      // Only 1Password is asked, and only for a sign-in at Google or Microsoft: any other server gets what is typed.
      const canBeInOnePassword = provider !== 'caldav' && !hasCustomTokenEndpoint;
      const isInOnePassword = !CalendarAccountRegistry.DISALLOWED_INTERNAL_OR_LOCAL_REF_RE.test(trimmed)
        && (CalendarAccountRegistry.ALLOWED_OP_REF_RE.test(trimmed) || CalendarAccountRegistry.AUTH_PREFIXED_OP_REF_RE.test(trimmed));
      if (!canBeInOnePassword || !isInOnePassword) throw new Error(onlySaysWhere(name, canBeInOnePassword));
    }
  }

  private static isUnresolvedSecretRef(val: string | undefined, allowHttpUrl = false): boolean {
    if (typeof val !== 'string') return false;
    const trimmed = val.trim();
    if (!trimmed) return false;
    return allowHttpUrl
      ? CalendarAccountRegistry.EXTERNAL_SECRET_REF_RE.test(trimmed)
      : CalendarAccountRegistry.UNRESOLVED_SECRET_REF_RE.test(trimmed);
  }

  private storeCredentials(id: string, credentials: CalendarAccountCredentials): void {
    const account = this.getAccount(id);
    this.secretStore?.set(`calendar.account.${id}`, JSON.stringify(credentials), account ? destinationOf(account) : undefined);
  }

  private isForAccount(id: string): boolean {
    const savedFor = this.secretStore?.savedFor?.(`calendar.account.${id}`);
    const account = savedFor === undefined ? undefined : this.getAccount(id);
    return !account || savedFor === destinationOf(account);
  }

  private readRawCredentials(id: string): CalendarAccountCredentials | null {
    const raw = this.secretStore?.get(`calendar.account.${id}`);
    if (!raw || !this.isForAccount(id)) return null;
    try {
      return JSON.parse(raw) as CalendarAccountCredentials;
    } catch {
      return null;
    }
  }

  /** What is known of the parts of a sign-in that another password manager keeps, without waiting for that one. */
  keysOutside(id: string): readonly OutsideKey[] {
    const { outsideKey } = this;
    const account = this.getAccount(id);
    // As when they are read: for any other server nothing is asked.
    if (!outsideKey || !account || account.provider === 'caldav' || account.tokenEndpoint) return [];
    return Object.values(this.readRawCredentials(id) ?? {}).flatMap((part: unknown) => {
      const kept = typeof part === 'string' ? part.trim() : '';
      const ref = CalendarAccountRegistry.ALLOWED_OP_REF_RE.test(kept) ? kept : CalendarAccountRegistry.AUTH_PREFIXED_OP_REF_RE.exec(kept)?.[2];
      return (ref === undefined ? undefined : outsideKey(ref)) ?? [];
    });
  }

  private async readRawCredentialsAsync(id: string): Promise<CalendarAccountCredentials | null> {
    const key = `calendar.account.${id}`;
    const raw = this.secretStore?.getAsync
      ? (await this.secretStore.getAsync(key)) ?? this.secretStore.get(key)
      : (this.secretStore?.get(key) ?? (this.secretResolverAsync ? await this.secretResolverAsync(key) : undefined));
    if (!raw) return null;
    if (!this.isForAccount(id)) {
      throw new CalendarSyncError('refused', 'The sign-in of this calendar was saved for another server. Connect the calendar again to enter it.');
    }
    try {
      return JSON.parse(raw) as CalendarAccountCredentials;
    } catch {
      return null;
    }
  }

  private async resolveCredentialFieldAsync(
    val: string | undefined,
    allowHttpUrl = false,
    allowExternalRefs = true,
  ): Promise<string | undefined> {
    if (typeof val !== 'string') return undefined;
    const trimmed = val.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed)) return undefined;
    // Never dereference internal vault URIs (secret://, goodvibes://) or env:/file: references.
    if (CalendarAccountRegistry.DISALLOWED_INTERNAL_OR_LOCAL_REF_RE.test(trimmed)) {
      return undefined;
    }
    if (CalendarAccountRegistry.ALLOWED_OP_REF_RE.test(trimmed)) {
      if (!allowExternalRefs || !this.secretResolverAsync) return undefined;
      const resolved = (await this.secretResolverAsync(trimmed))?.trim();
      if (!resolved || /[\r\n\0]/.test(resolved) || CalendarAccountRegistry.isUnresolvedSecretRef(resolved, allowHttpUrl)) {
        return undefined;
      }
      return resolved;
    }
    const authPrefixed = CalendarAccountRegistry.AUTH_PREFIXED_OP_REF_RE.exec(trimmed);
    if (authPrefixed) {
      if (!allowExternalRefs || !this.secretResolverAsync) return undefined;
      const resolved = (await this.secretResolverAsync(authPrefixed[2]!))?.trim();
      if (!resolved || /[\r\n\0]/.test(resolved) || CalendarAccountRegistry.isUnresolvedSecretRef(resolved, allowHttpUrl)) {
        return undefined;
      }
      return `${authPrefixed[1]!}${resolved}`;
    }
    if (CalendarAccountRegistry.isUnresolvedSecretRef(trimmed, allowHttpUrl)) return undefined;
    return trimmed;
  }

  readCredentials(id: string): CalendarAccountCredentials | null {
    const parsed = this.readRawCredentials(id);
    if (!parsed) return null;
    const cleanField = (val: string | undefined): string | undefined => {
      if (typeof val !== 'string') return undefined;
      const trimmed = val.trim();
      if (!trimmed || /[\r\n\0]/.test(trimmed) || CalendarAccountRegistry.isUnresolvedSecretRef(trimmed)) return undefined;
      return trimmed;
    };
    const username = cleanField(parsed.username);
    const password = cleanField(parsed.password);
    const accessToken = cleanField(parsed.accessToken);
    const refreshToken = cleanField(parsed.refreshToken);
    const clientId = cleanField(parsed.clientId);
    const clientSecret = cleanField(parsed.clientSecret);
    return {
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      ...(accessToken !== undefined ? { accessToken } : {}),
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      ...(clientId !== undefined ? { clientId } : {}),
      ...(clientSecret !== undefined ? { clientSecret } : {}),
      ...(typeof parsed.expiresAt === 'number' ? { expiresAt: parsed.expiresAt } : {}),
    };
  }

  async readCredentialsStrictAsync(id: string): Promise<{
    readonly credentials: CalendarAccountCredentials | null;
    readonly unresolvedFields: readonly string[];
  }> {
    const parsed = await this.readRawCredentialsAsync(id);
    if (!parsed) return { credentials: null, unresolvedFields: [] };
    const acc = this.getAccount(id);
    const allowExternalRefs = acc !== null && acc.provider !== 'caldav' && !acc.tokenEndpoint;
    const [username, password, accessToken, refreshToken, clientId, clientSecret] = await Promise.all([
      this.resolveCredentialFieldAsync(parsed.username, false, allowExternalRefs),
      this.resolveCredentialFieldAsync(parsed.password, false, allowExternalRefs),
      this.resolveCredentialFieldAsync(parsed.accessToken, false, allowExternalRefs),
      this.resolveCredentialFieldAsync(parsed.refreshToken, false, allowExternalRefs),
      this.resolveCredentialFieldAsync(parsed.clientId, false, allowExternalRefs),
      this.resolveCredentialFieldAsync(parsed.clientSecret, false, allowExternalRefs),
    ]);
    const unresolvedFields: string[] = [];
    const check = (name: string, rawVal: unknown, resolvedVal: string | undefined): void => {
      if (typeof rawVal === 'string' && rawVal.trim().length > 0 && resolvedVal === undefined) {
        unresolvedFields.push(name);
      } else if (rawVal !== undefined && typeof rawVal !== 'string') {
        unresolvedFields.push(name);
      }
    };
    check('username', parsed.username, username);
    check('password', parsed.password, password);
    check('accessToken', parsed.accessToken, accessToken);
    check('refreshToken', parsed.refreshToken, refreshToken);
    check('clientId', parsed.clientId, clientId);
    check('clientSecret', parsed.clientSecret, clientSecret);
    return {
      credentials: {
        ...(username !== undefined ? { username } : {}),
        ...(password !== undefined ? { password } : {}),
        ...(accessToken !== undefined ? { accessToken } : {}),
        ...(refreshToken !== undefined ? { refreshToken } : {}),
        ...(clientId !== undefined ? { clientId } : {}),
        ...(clientSecret !== undefined ? { clientSecret } : {}),
        ...(typeof parsed.expiresAt === 'number' ? { expiresAt: parsed.expiresAt } : {}),
      },
      unresolvedFields,
    };
  }

  async readCredentialsAsync(id: string): Promise<CalendarAccountCredentials | null> {
    const { credentials } = await this.readCredentialsStrictAsync(id);
    return credentials;
  }

  private assertAccountProvider(accountId: string, expectedProvider: CalendarAccountProvider): CalendarAccountRecord {
    const acc = this.getAccount(accountId);
    if (!acc) throw new Error('This calendar is not connected.');
    if (acc.provider !== expectedProvider) {
      throw new Error(
        `Calendar account "${accountId}" has provider "${acc.provider}", expected "${expectedProvider}"`,
      );
    }
    return acc;
  }

  /** A token as it was sent, or nothing where it can't be one. */
  private static usableToken(raw: unknown): string | undefined {
    if (typeof raw !== 'string' || /[\r\n\0]/.test(raw)) return undefined;
    const token = raw.trim();
    return token && !CalendarAccountRegistry.isUnresolvedSecretRef(token) ? token : undefined;
  }

  private assertNotDisposed(): void {
    if (this.disposeSignal?.aborted) {
      throw new Error('Calendar account registry has been disposed');
    }
  }

  async resolveFreshAccessToken(
    accountId: string,
    nowMs = Date.now(),
    expectedProvider?: 'google-oauth' | 'msgraph-oauth',
  ): Promise<string> {
    this.assertNotDisposed();
    if (expectedProvider) {
      this.assertAccountProvider(accountId, expectedProvider);
    }
    const { creds, unresolvedFields } = await this.readOAuthCredentials(accountId);
    if (unresolvedFields.includes('accessToken')) {
      throw new Error(partsNotRead('this calendar', ['accessToken'], this.keysOutside(accountId)));
    }
    const { accessToken, expiresAt } = creds;
    const canRenew = Boolean(creds.refreshToken && creds.clientId);
    // Without a known end the token can have run out already. What can't be renewed is tried in any case.
    if (accessToken && (!canRenew || (expiresAt !== undefined && expiresAt - nowMs > 60_000))) return accessToken;
    return this.renewAccessToken(accountId, accessToken, nowMs);
  }

  /** A new access token in place of `spent`. All that need one at the same time share it. */
  private renewAccessToken(accountId: string, spent: string | undefined, nowMs = Date.now()): Promise<string> {
    const underWay = this.inflightRefresh.get(accountId);
    if (underWay) return underWay;
    const task = this.renewOnce(accountId, spent, nowMs).finally(() => {
      if (this.inflightRefresh.get(accountId) === task) {
        this.inflightRefresh.delete(accountId);
      }
    });
    this.inflightRefresh.set(accountId, task);
    return task;
  }

  /**
   * Sends requests to Google or Microsoft in the name of an account. An answer of 401 says that the token is not good any
   * more and that nothing was done: the token is renewed once, and the same is asked again.
   */
  async signedIn(accountId: string, provider: 'google-oauth' | 'msgraph-oauth'): Promise<SignedRequest> {
    let token = await this.resolveFreshAccessToken(accountId, Date.now(), provider);
    this.assertNotDisposed();
    return async (url, init) => {
      const askWith = async (accessToken: string): Promise<Response | null> => {
        const resp = await this.askUntilSilent(SIGN_IN_AT[provider], url, {
          ...init, headers: { ...init.headers, authorization: `Bearer ${accessToken}` },
        }).catch((err: unknown) => {
          throw asSyncError(err, whyRequestFailed(err, init.method));
        });
        if (resp.status !== 401) return resp;
        await resp.body?.cancel().catch(() => {});
        return null;
      };
      const used = token;
      const first = await askWith(used);
      if (first) return first;
      token = await this.renewAccessToken(accountId, used);
      const second = await askWith(token);
      if (second) return second;
      throw new CalendarSyncError('refused', `${SIGN_IN_AT[provider]} does not accept the sign-in of this calendar, not even with a new access token. Sign in again.`);
    };
  }

  /** Asks Google or Microsoft, for as long as something of the answer still comes. */
  askUntilSilent(who: string, url: string, init: Parameters<SignedRequest>[1]): Promise<Response> {
    return requestUntilSilent(who, (signal) => this.publicRequest(url, { ...init, signal }), this.disposeSignal);
  }

  private async publicRequest(
    rawUrl: string,
    init: {
      readonly method?: string | undefined;
      readonly headers?: Record<string, string> | undefined;
      readonly body?: string | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<Response> {
    this.assertNotDisposed();
    const parsed = assertSafePublicHttpsUrl(rawUrl);
    const shouldResolve = this.fetchImpl === fetch || this.dnsLookupFn !== undefined;
    const dest = shouldResolve
      ? await resolveSafePublicDestination(parsed.toString(), this.dnsLookupFn, { requireHttps: true, signal: init.signal })
      : { url: parsed, addresses: [] as readonly string[] };
    this.assertNotDisposed();
    if (this.fetchImpl === fetch && dest.addresses.length > 0) {
      const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
        ...(init.method ? { method: init.method } : {}),
        ...(init.headers ? { headers: init.headers } : {}),
        ...(init.body !== undefined ? { body: init.body } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
        isPacked: true,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw movedAway('The server', resp, 'Nothing was sent there.');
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

  private async readOAuthCredentials(accountId: string): Promise<{
    readonly provider: 'google-oauth' | 'msgraph-oauth';
    readonly acc: CalendarAccountRecord;
    readonly creds: CalendarAccountCredentials;
    readonly unresolvedFields: readonly string[];
  }> {
    const gen = this.accountGen.get(accountId) ?? 0;
    const acc = this.getAccount(accountId);
    if (!acc) throw new Error('This calendar is not connected.');
    const { provider } = acc;
    if (provider !== 'google-oauth' && provider !== 'msgraph-oauth') {
      throw new Error(`Calendar account "${accountId}" is not an OAuth account (provider="${provider}")`);
    }
    const { credentials: creds, unresolvedFields } = await this.readCredentialsStrictAsync(accountId);
    this.assertNotDisposed();
    if ((this.accountGen.get(accountId) ?? 0) !== gen || !this.getAccount(accountId)) {
      throw new Error(`Account "${accountId}" was removed or rotated while reading OAuth credentials`);
    }
    if (!creds) throw new CalendarSyncError('refused', `No sign-in is stored for this calendar. ${CONNECT_WITH_TOKENS}`);
    return { provider, acc, creds, unresolvedFields };
  }

  private async renewOnce(accountId: string, spent: string | undefined, nowMs: number): Promise<string> {
    const gen = this.accountGen.get(accountId) ?? 0;
    const { provider, acc, creds, unresolvedFields } = await this.readOAuthCredentials(accountId);
    // Renewed meanwhile by another request.
    if (creds.accessToken && creds.accessToken !== spent) return creds.accessToken;
    const refreshUnresolved = unresolvedFields.filter((f) =>
      f === 'refreshToken' || f === 'clientId' || f === 'clientSecret',
    );
    if (refreshUnresolved.length > 0) throw new Error(partsNotRead('this calendar', refreshUnresolved, this.keysOutside(accountId)));
    if (!creds.refreshToken || !creds.clientId) {
      throw new CalendarSyncError('refused', `The access token of ${SIGN_IN_AT[provider]} for this calendar has run out. ${CONNECT_WITH_TOKENS}`);
    }
    let tokenUrl: string;
    if (acc.tokenEndpoint) {
      tokenUrl = acc.tokenEndpoint;
    } else if (acc.provider === 'msgraph-oauth') {
      const safeTenant = assertSafeCalendarTenantId(acc.tenantId ?? 'common');
      const encodedTenant = encodeURIComponent(safeTenant);
      tokenUrl = assertExactPathname(
        `https://login.microsoftonline.com/${encodedTenant}/oauth2/v2.0/token`,
        `/${encodedTenant}/oauth2/v2.0/token`,
        'Microsoft OAuth tenantId',
      );
    } else {
      tokenUrl = 'https://oauth2.googleapis.com/token';
    }

    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: creds.refreshToken,
      client_id: creds.clientId,
    });
    if (creds.clientSecret) form.set('client_secret', creds.clientSecret);
    const resp = await this.askUntilSilent(SIGN_IN_AT[provider], tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    this.assertNotDisposed();
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      if (resp.status === 400 || resp.status === 401) {
        throw new CalendarSyncError('refused', `${SIGN_IN_AT[provider]} does not accept the refresh token of this calendar, or its client (HTTP ${resp.status}). Sign in again with a new one.`);
      }
      throw refusedSync(SIGN_IN_AT[provider], resp.status, CONNECT_WITH_TOKENS);
    }
    const rawPayload: unknown = await readBoundedJsonStrict(resp, 64 * 1024, SIGN_IN_AT[provider]);
    this.assertNotDisposed();
    const payload = (rawPayload && typeof rawPayload === 'object' ? rawPayload : {}) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
    };
    const validatedAccessToken = CalendarAccountRegistry.usableToken(payload.access_token);
    const validatedRefreshToken = CalendarAccountRegistry.usableToken(payload.refresh_token);
    const sendsNoRefreshToken = String(payload.refresh_token ?? '').trim() === '';
    if (!validatedAccessToken || (!validatedRefreshToken && !sendsNoRefreshToken)) {
      throw new CalendarSyncError('other', `${SIGN_IN_AT[provider]} sent no token that can be used when the sign-in of this calendar was renewed.`);
    }
    const rawExpiresIn = typeof payload.expires_in === 'number'
      ? payload.expires_in
      : (typeof payload.expires_in === 'string' && /^\d+(?:\.\d+)?$/.test(payload.expires_in.trim())
        ? Number(payload.expires_in.trim())
        : 3600);
    const expiresInSec = Number.isFinite(rawExpiresIn)
      ? Math.min(86_400 * 365, Math.max(60, rawExpiresIn))
      : 3600;
    if ((this.accountGen.get(accountId) ?? 0) !== gen || !this.getAccount(accountId)) {
      throw new Error(`Account "${accountId}" was removed or rotated during OAuth token refresh`);
    }
    this.assertNotDisposed();
    const rawCreds = await this.readRawCredentialsAsync(accountId);
    this.assertNotDisposed();
    if ((this.accountGen.get(accountId) ?? 0) !== gen || !this.getAccount(accountId)) {
      throw new Error(`Account "${accountId}" was removed or rotated during OAuth token refresh`);
    }
    const preserveRef = (rawVal: string | undefined, resolvedVal: string | undefined): string | undefined =>
      rawVal && CalendarAccountRegistry.isUnresolvedSecretRef(rawVal) ? rawVal : resolvedVal;
    const nextUsername = preserveRef(rawCreds?.username, creds.username);
    const nextPassword = preserveRef(rawCreds?.password, creds.password);
    const refreshRotated = validatedRefreshToken !== undefined && validatedRefreshToken !== creds.refreshToken;
    const nextRefreshToken = refreshRotated
      ? validatedRefreshToken
      : preserveRef(rawCreds?.refreshToken, validatedRefreshToken ?? creds.refreshToken);
    const nextClientId = preserveRef(rawCreds?.clientId, creds.clientId);
    const nextClientSecret = preserveRef(rawCreds?.clientSecret, creds.clientSecret);
    const updated: CalendarAccountCredentials = {
      ...(nextUsername !== undefined ? { username: nextUsername } : {}),
      ...(nextPassword !== undefined ? { password: nextPassword } : {}),
      accessToken: validatedAccessToken,
      ...(nextRefreshToken !== undefined ? { refreshToken: nextRefreshToken } : {}),
      ...(nextClientId !== undefined ? { clientId: nextClientId } : {}),
      ...(nextClientSecret !== undefined ? { clientSecret: nextClientSecret } : {}),
      expiresAt: nowMs + expiresInSec * 1000,
    };
    this.storeCredentials(accountId, updated);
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
    this.assertNotDisposed();
    const safeEmail = assertSafeAttendeeEmail(attendeeEmail);
    const request = await this.signedIn(accountId, 'google-oauth');
    const mapStatus: Readonly<Record<RsvpStatus, string>> = {
      ACCEPTED: 'accepted',
      DECLINED: 'declined',
      TENTATIVE: 'tentative',
      'NEEDS-ACTION': 'needsAction',
    };
    const calRaw = calendarId.trim() || 'primary';
    const safeCal = assertSafeCalendarPathSegment(calRaw, 'Google Calendar calendarId');
    const safeEventId = assertSafeCalendarPathSegment(eventId, 'Google Calendar eventId');
    const cal = encodeURIComponent(safeCal);
    const encEventId = encodeURIComponent(safeEventId);
    const eventUrl = assertExactPathname(
      `https://www.googleapis.com/calendar/v3/calendars/${cal}/events/${encEventId}`,
      `/calendar/v3/calendars/${cal}/events/${encEventId}`,
      'Google Calendar event URL',
    );
    const getResp = await request(eventUrl, { headers: { accept: 'application/json' } });
    this.assertNotDisposed();
    // Without the others that are invited, the answer would take them away.
    if (!getResp.ok) throw await refusedChange('Google', getResp, true);
    const existing = (await readBoundedJsonStrict(getResp, MAX_CALENDAR_BYTES, 'Google')) as {
      etag?: string;
      attendees?: Array<Record<string, unknown>>;
    };
    this.assertNotDisposed();
    const rawEtag =
      (typeof existing.etag === 'string' ? existing.etag.trim() : '')
      || (getResp.headers.get('etag')?.trim() ?? '');
    const safeEtag = rawEtag && !/[\r\n\0]/.test(rawEtag) ? rawEtag : undefined;
    const existingAttendees: Array<Record<string, unknown>> = Array.isArray(existing.attendees) ? [...existing.attendees] : [];
    const targetLower = safeEmail.toLowerCase();
    const idx = existingAttendees.findIndex((a) => typeof a['email'] === 'string' && a['email'].toLowerCase() === targetLower);
    if (idx !== -1) {
      existingAttendees[idx] = { ...existingAttendees[idx], responseStatus: mapStatus[status] };
    } else {
      existingAttendees.push({ email: safeEmail, responseStatus: mapStatus[status] });
    }
    const resp = await request(eventUrl, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        ...(safeEtag ? { 'If-Match': safeEtag } : {}),
      },
      body: JSON.stringify({ attendees: existingAttendees }),
    });
    if (!resp.ok) throw await refusedChange('Google', resp);
    await resp.body?.cancel().catch(() => {});
    this.assertNotDisposed();
    return { ok: true };
  }

  async deleteGoogleEvent(accountId: string, eventId: string, calendarId = 'primary'): Promise<{ readonly deleted: boolean }> {
    this.assertNotDisposed();
    const request = await this.signedIn(accountId, 'google-oauth');
    const calRaw = calendarId.trim() || 'primary';
    const safeCal = assertSafeCalendarPathSegment(calRaw, 'Google Calendar calendarId');
    const safeEventId = assertSafeCalendarPathSegment(eventId, 'Google Calendar eventId');
    const cal = encodeURIComponent(safeCal);
    const encEventId = encodeURIComponent(safeEventId);
    const deleteUrl = assertExactPathname(
      `https://www.googleapis.com/calendar/v3/calendars/${cal}/events/${encEventId}`,
      `/calendar/v3/calendars/${cal}/events/${encEventId}`,
      'Google Calendar delete URL',
    );
    const resp = await request(deleteUrl, { method: 'DELETE' });
    const alreadyGone = resp.status === 404 || resp.status === 410;
    if (!resp.ok && !alreadyGone) throw await refusedChange('Google', resp);
    await resp.body?.cancel().catch(() => {});
    this.assertNotDisposed();
    return { deleted: !alreadyGone };
  }

  /** One Microsoft Graph list, page after page, all of it or up to `maxPages`. `complete` when Microsoft had no more to give. */
  private async listGraphPages<T extends { readonly id?: string } = GraphEventPayload>(
    request: SignedRequest,
    firstUrl: string,
    maxPages = Number.POSITIVE_INFINITY,
    whatNow: string = CONNECT_WITH_TOKENS,
  ): Promise<{ readonly items: readonly T[]; readonly complete: boolean }> {
    const items = new Map<string | undefined, T>();
    const trail = new PageTrail();
    let complete = false;
    let url = firstUrl;
    for (let page = 0; page < maxPages; page += 1) {
      const data = await this.readGraphPage<GraphPage<T>>(request, url, GRAPH_EVENTS_PREFERRED, whatNow);
      if (!data) throw refusedSync('Microsoft', 410, whatNow, CALENDAR_IS_GONE);
      if (!Array.isArray(data.value)) break;
      const before = items.size;
      for (const item of data.value) items.set(item.id, item);
      const next = data['@odata.nextLink'];
      complete = !next;
      if (!next) break;
      url = graphAddress(next);
      if (!trail.goesOnTo(url, items.size - before)) break;
    }
    return { items: [...items.values()], complete };
  }

  /** `null` when Microsoft does not know any more what this address asks for. */
  private async readGraphPage<T = GraphPage>(request: SignedRequest, url: string, prefer: string, whatNow: string = CONNECT_WITH_TOKENS): Promise<T | null> {
    const resp = await request(url, { headers: { accept: 'application/json', prefer } });
    this.assertNotDisposed();
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      if (resp.status === 410) return null;
      throw refusedSync('Microsoft', resp.status, whatNow, CALENDAR_IS_GONE);
    }
    const page = (await readBoundedJsonStrict(resp, MAX_CALENDAR_BYTES, 'Microsoft')) as T;
    this.assertNotDisposed();
    return page;
  }

  /**
   * Outlook answers at most four requests at a time for one mailbox. The calendars of an account are read one after the
   * other, each with two at a time.
   */
  private inTurn<T>(accountId: string, work: () => Promise<T>): Promise<T> {
    const mine = (this.outlookTurns.get(accountId) ?? Promise.resolve()).then(work);
    this.outlookTurns.set(accountId, mine.then(() => {}, () => {}));
    return mine;
  }

  /** The calendars of a Microsoft account, those that others share with it among them. */
  async listMicrosoftCalendars(accountId: string): Promise<ListedCalendar[]> {
    this.assertNotDisposed();
    const request = await this.signedIn(accountId, 'msgraph-oauth');
    const whatNow = NEEDS_CALENDAR_RIGHT['msgraph-oauth'];
    const { items, complete } = await this.listGraphPages<GraphCalendarPayload>(
      request, `https://graph.microsoft.com/v1.0/me/calendars?$top=${GRAPH_CALENDARS_PAGE_SIZE}&$select=id,name,owner,isDefaultCalendar`, undefined, whatNow,
    );
    // Not every answer says which one is the main one.
    const mainId = items.find(({ isDefaultCalendar }) => isDefaultCalendar === true)?.id
      ?? (await this.readGraphPage<GraphCalendarPayload>(request, 'https://graph.microsoft.com/v1.0/me/calendar?$select=id', 'outlook.timezone="UTC"', whatNow))?.id;
    const main = items.find(({ id }) => id !== undefined && id === mainId);
    if (!complete || !main) throw new CalendarSyncError('other', 'Microsoft did not give the whole list.');
    const nameOf = ({ name = '', owner }: GraphCalendarPayload): string => {
      const isOfAnother = owner?.address !== undefined && owner.address.toLowerCase() !== main.owner?.address?.toLowerCase();
      return isOfAnother ? `${name.trim()} (${owner.name?.trim() || owner.address})` : name.trim() || NO_TITLE;
    };
    return items.flatMap((calendar) => (typeof calendar.id === 'string' && isSafeCalendarPathSegment(calendar.id)
      ? [{
          ...(calendar === main ? { calendarId: FIRST_CALENDAR['msgraph-oauth'], ownId: calendar.id } : { calendarId: calendar.id }),
          address: '',
          name: nameOf(calendar),
          isOnAtFirst: true,
        }]
      : []));
  }

  /**
   * Whether anything in a calendar of the account has changed since `mark` was given (`calendarView/delta`). Without a mark, or
   * with one that ran out, every event is gone through once; from then on it is one request with a short answer.
   */
  microsoftGraphNews(accountId: string, mark: string | null, calendarId: string = FIRST_CALENDAR['msgraph-oauth']): Promise<SyncNews> {
    return this.inTurn(accountId, () => this.readGraphNews(accountId, mark, calendarId));
  }

  private async readGraphNews(accountId: string, mark: string | null, calendarId: string, now = Date.now()): Promise<SyncNews> {
    this.assertNotDisposed();
    const request = await this.signedIn(accountId, 'msgraph-oauth');
    const base = calendarId === FIRST_CALENDAR['msgraph-oauth'] ? '/v1.0/me' : graphCalendarPath(calendarId);
    const known = readGraphMark(mark);
    const isAsked = known !== undefined && now < known.until;
    const until = isAsked ? known.until : now + GRAPH_CHANGES_MS;
    const isoAt = (ms: number): string => encodeURIComponent(new Date(ms).toISOString());
    let url = isAsked
      ? graphAddress(known.link)
      : `https://graph.microsoft.com${base}/calendarView/delta?startDateTime=${isoAt(now - KEPT_BACK_MS)}&endDateTime=${isoAt(until + KEPT_AHEAD_MS)}`;
    let isNew = !isAsked;
    for (let count = 0; count < MAX_GRAPH_CHANGES_PAGES; count += 1) {
      const page = await this.readGraphPage(request, url, `odata.maxpagesize=${GRAPH_CHANGES_PAGE_SIZE}`);
      if (page === null && isAsked) return this.readGraphNews(accountId, null, calendarId, now);
      const next = page?.['@odata.nextLink'];
      const last = page?.['@odata.deltaLink'];
      if (!Array.isArray(page?.value) || (!next && !last)) break;
      if (page.value.length > 0) isNew = true;
      if (!next) return { isNew, mark: JSON.stringify({ link: graphAddress(last!), until } satisfies GraphMark) };
      url = graphAddress(next);
    }
    return { isNew: true, mark: null };
  }

  /**
   * The events of a Microsoft Graph calendar. In the time that is kept up to date every date of a series is an event of its own
   * (`calendarView`); single events before and after that come from its `events`. With `limit`, only that many of `events`.
   */
  fetchMicrosoftGraphEvents(accountId: string, limit?: number, calendarId: string = FIRST_CALENDAR['msgraph-oauth']): Promise<MicrosoftGraphListing> {
    return this.inTurn(accountId, () => this.readGraphEvents(accountId, limit, calendarId));
  }

  private async readGraphEvents(accountId: string, limit: number | undefined, calendarId: string): Promise<MicrosoftGraphListing> {
    this.assertNotDisposed();
    const request = await this.signedIn(accountId, 'msgraph-oauth');
    const between = { fromMs: Date.now() - KEPT_BACK_MS, toMs: Date.now() + KEPT_AHEAD_MS };
    const eventsUrl = `https://graph.microsoft.com${graphCalendarPath(calendarId)}/events?$top=${limit === undefined ? GRAPH_PAGE_SIZE : Math.min(100, Math.max(1, limit))}&${GRAPH_EVENT_FIELDS},recurrence`;
    const [view, rest] = limit === undefined
      ? await Promise.all([
          this.listGraphPages(request, graphViewUrl(calendarId, between)),
          this.listGraphPages(request, eventsUrl),
        ])
      : [{ items: [], complete: false }, await this.listGraphPages(request, eventsUrl, 1)];
    const { series, ...listed } = this.graphEvents([...view.items, ...rest.items]);
    return {
      ...listed,
      ...(view.complete ? { completeBetween: between } : {}),
      completeOtherwise: rest.complete,
      completeAt: view.complete && rest.complete ? completeWithSeries(withoutDayAtEnds(between), series) : [],
    };
  }

  /** Every event and every date of a series that a Microsoft Graph calendar has in a stretch of time. */
  fetchMicrosoftGraphStretch(accountId: string, calendarId: string, between: Stretch): Promise<Pick<MicrosoftGraphListing, 'events' | 'listedIds'>> {
    return this.inTurn(accountId, async () => {
      this.assertNotDisposed();
      const { items, complete } = await this.listGraphPages(await this.signedIn(accountId, 'msgraph-oauth'), graphViewUrl(calendarId, between));
      if (!complete) throw partlySynced('Microsoft');
      return this.graphEvents(items);
    });
  }

  /** `series` is the time from the first date to the last one that any of the series among them has. */
  private graphEvents(items: readonly GraphEventPayload[]): Pick<MicrosoftGraphListing, 'events' | 'listedIds' | 'seriesIds'> & { readonly series: Stretch | undefined } {
    const events: MicrosoftGraphEvent[] = [];
    const listedIds = new Set<string>();
    const seriesIds = new Set<string>();
    let series: Stretch | undefined;
    for (const ev of items) {
      if (typeof ev.id !== 'string' || listedIds.has(ev.id)) continue;
      if (ev.seriesMasterId) seriesIds.add(ev.seriesMasterId);
      // `events` gives a series once, with its first date. Its dates come one by one from `calendarView`.
      if (ev.type === 'seriesMaster') {
        seriesIds.add(ev.id);
        const { type, endDate = '' } = ev.recurrence?.range ?? {};
        const firstMs = readGraphTime(ev.start);
        const lastMs = type === 'endDate' ? Date.parse(endDate) : Number.NaN;
        series = {
          fromMs: Math.min(series?.fromMs ?? EVER.toMs, Number.isNaN(firstMs) ? EVER.fromMs : firstMs),
          toMs: Math.max(series?.toMs ?? EVER.fromMs, Number.isNaN(lastMs) ? EVER.toMs : lastMs),
        };
        continue;
      }
      listedIds.add(ev.id);
      const event = isSafeCalendarPathSegment(ev.id) ? readGraphEvent(ev) : undefined;
      if (!event) continue;
      events.push({ id: ev.id, ...event, ...(ev.seriesMasterId && isSafeCalendarPathSegment(ev.seriesMasterId) ? { seriesUid: ev.seriesMasterId } : {}) });
    }
    return { events, listedIds, seriesIds, series };
  }

  /**
   * All events of a Microsoft Graph calendar for a calendar file. What is different on single dates of a series Microsoft only
   * gives for one series at a time. Between the requests other work with the account gets its turn.
   */
  async wholeMicrosoftCalendar(accountId: string, calendarId: string, localZone: string, signal: AbortSignal | undefined): Promise<FileEvent[]> {
    this.assertNotDisposed();
    const signedIn = await this.signedIn(accountId, 'msgraph-oauth');
    const inTurn: SignedRequest = (url, init) => this.inTurn(accountId, () => {
      signal?.throwIfAborted();
      return signedIn(url, init);
    });
    const { items, complete } = await this.listGraphPages(
      inTurn, `https://graph.microsoft.com${graphCalendarPath(calendarId)}/events?$top=${GRAPH_PAGE_SIZE}&${GRAPH_EVENT_FIELDS},${GRAPH_FILE_FIELDS}`,
    );
    if (!complete) throw partlySynced('Microsoft');
    const reader = new GraphFileReader({ calendarId, accountId }, localZone);
    const events: FileEvent[] = [];
    const series: Array<GraphEventPayload & { readonly id: string }> = [];
    const rest = items.values();
    await inSlices(() => {
      const { value: item } = rest.next();
      const event = item && item.type !== 'seriesMaster' ? reader.event(item) : undefined;
      if (event) events.push(event);
      else if (item?.id && item.type === 'seriesMaster') series.push({ ...item, id: item.id });
      return item !== undefined;
    });
    for (let at = 0; at < series.length; at += GRAPH_SERIES_AT_ONCE) {
      const read = await this.inTurn(accountId, () => Promise.all(series.slice(at, at + GRAPH_SERIES_AT_ONCE).map(async (master) => {
        signal?.throwIfAborted();
        const changes = await this.readGraphSeries(signedIn, master.id, calendarId);
        return changes ? reader.series(master, changes) : [];
      })));
      events.push(...read.flat());
    }
    return events;
  }

  /** What is different on single dates of a series. `null` when the series was deleted meanwhile. */
  private async readGraphSeries(request: SignedRequest, seriesId: string, calendarId: string): Promise<GraphSeriesPayload | null> {
    const fields = `${GRAPH_EVENT_FIELDS},${GRAPH_FILE_FIELDS}`;
    const url = `${CalendarAccountRegistry.graphEventUrl(seriesId, calendarId)}?${fields},exceptionOccurrences,cancelledOccurrences&$expand=exceptionOccurrences`;
    const resp = await request(url, { headers: { accept: 'application/json', prefer: GRAPH_EVENTS_PREFERRED } });
    this.assertNotDisposed();
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      if (resp.status === 404) return null;
      throw refusedSync('Microsoft', resp.status, CONNECT_WITH_TOKENS);
    }
    const series = (await readBoundedJsonStrict(resp, MAX_CALENDAR_BYTES, 'Microsoft')) as GraphSeriesPayload;
    const next = series['exceptionOccurrences@odata.nextLink'];
    if (!next) return series;
    const more = await this.listGraphPages(request, graphAddress(next));
    if (!more.complete) throw partlySynced('Microsoft');
    return { ...series, exceptionOccurrences: [...(series.exceptionOccurrences ?? []), ...more.items] };
  }

  private static graphEventUrl(eventId: string, calendarId: string): string {
    const base = calendarId === FIRST_CALENDAR['msgraph-oauth'] ? '/v1.0/me' : graphCalendarPath(calendarId);
    const path = `${base}/events/${encodeURIComponent(assertSafeCalendarPathSegment(eventId, 'Microsoft Graph eventId'))}`;
    return assertExactPathname(`https://graph.microsoft.com${path}`, path, 'Microsoft Graph event URL');
  }

  /** RSVP to a Microsoft Graph calendar event (`/accept`, `/decline`, `/tentativelyAccept`). */
  async rsvpMicrosoftGraphEvent(accountId: string, eventId: string, status: RsvpStatus, calendarId: string = FIRST_CALENDAR['msgraph-oauth']): Promise<{ readonly ok: boolean }> {
    this.assertNotDisposed();
    if (status === 'NEEDS-ACTION') {
      throw new Error('Microsoft Graph calendar RSVP does not support NEEDS-ACTION (use ACCEPTED, DECLINED, or TENTATIVE).');
    }
    const eventUrl = CalendarAccountRegistry.graphEventUrl(eventId, calendarId);
    const request = await this.signedIn(accountId, 'msgraph-oauth');
    const action = status === 'ACCEPTED' ? 'accept' : status === 'DECLINED' ? 'decline' : 'tentativelyAccept';
    const resp = await request(`${eventUrl}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sendResponse: true }),
    });
    if (!resp.ok) throw await refusedChange('Microsoft', resp);
    await resp.body?.cancel().catch(() => {});
    this.assertNotDisposed();
    return { ok: true };
  }

  /** Delete a Microsoft Graph calendar event. */
  async deleteMicrosoftGraphEvent(accountId: string, eventId: string, calendarId: string = FIRST_CALENDAR['msgraph-oauth']): Promise<{ readonly deleted: boolean }> {
    this.assertNotDisposed();
    const eventUrl = CalendarAccountRegistry.graphEventUrl(eventId, calendarId);
    const request = await this.signedIn(accountId, 'msgraph-oauth');
    const resp = await request(eventUrl, { method: 'DELETE' });
    const alreadyGone = resp.status === 404 || resp.status === 410;
    if (!resp.ok && !alreadyGone) throw await refusedChange('Microsoft', resp);
    await resp.body?.cancel().catch(() => {});
    this.assertNotDisposed();
    return { deleted: !alreadyGone };
  }

  /**
   * Subscribe to an external ICS feed (URL secret stored encrypted; only masked URL persisted in SQLite).
   */
  addSubscription(input: { readonly label: string; readonly url: string; readonly calendarId?: string | undefined }): CalendarSubscriptionRecord {
    if (!this.secretStore) {
      throw new Error('Encrypted secret store is not configured; refusing to drop calendar subscription URL.');
    }
    const normalizedUrl = feedAddress(input.url);
    const id = `csub_${randomUUID().slice(0, 10)}`;
    const maskedUrl = maskSubscriptionUrl(normalizedUrl);
    const calendarId = input.calendarId?.trim() || `sub_${id}`;
    const label = input.label.trim();
    const savepoint = `sp_add_csub_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      this.db.query(
        'INSERT INTO mod_calendar_subscriptions (id, label, masked_url, calendar_id) VALUES (?, ?, ?, ?)',
      ).run(id, label, maskedUrl, calendarId);
      this.secretStore.set(`calendar.subscription.${id}`, normalizedUrl);
      this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } catch { /* ignore rollback cleanup error */ }
      throw err;
    }
    this.on.connected(id);
    return { id, label, maskedUrl, calendarId };
  }

  removeSubscription(id: string): boolean {
    const removed = this.db.transaction(() => {
      if (hasTable(this.db, 'mod_calendar_events')) this.db.query('DELETE FROM mod_calendar_events WHERE subscription_id = ?').run(id);
      this.readSharedFeedsAgain(id);
      // What was deleted counts as long as a feed fills that calendar, or Google or a CalDAV server without an account.
      if (hasTable(this.db, 'mod_calendar_deleted')) {
        this.db.query(
          `DELETE FROM mod_calendar_deleted
            WHERE calendar_id = (SELECT calendar_id FROM mod_calendar_subscriptions WHERE id = ?)
              AND calendar_id NOT IN (SELECT calendar_id FROM mod_calendar_subscriptions WHERE id <> ?)
              AND NOT EXISTS (
                SELECT 1 FROM mod_calendar_events ev
                 WHERE ev.calendar_id = mod_calendar_deleted.calendar_id AND ev.account_id IS NULL AND ev.subscription_id IS NULL
                   AND (ev.remote_href IS NOT NULL OR ev.id LIKE 'gcal\\_%' ESCAPE '\\'))`,
        ).run(id, id);
      }
      return this.db.query('DELETE FROM mod_calendar_subscriptions WHERE id = ?').run(id).changes > 0;
    })();
    if (removed) {
      this.secretStore?.delete(`calendar.subscription.${id}`);
      this.on.changed();
    }
    return removed;
  }

  /** The next sync of this feed reads all of it, whether it changed or not. */
  readFeedAgain(id: string): void {
    this.db.query('UPDATE mod_calendar_subscriptions SET etag = NULL WHERE id = ?').run(id);
  }

  /** Two feeds in one calendar can hold the same event. After one of them loses it, the other is read in full, not "not modified". */
  readSharedFeedsAgain(id: string): void {
    this.db.query(
      `UPDATE mod_calendar_subscriptions SET etag = NULL
        WHERE id <> ? AND calendar_id = (SELECT calendar_id FROM mod_calendar_subscriptions WHERE id = ?)`,
    ).run(id, id);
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
   * Fetch an ICS subscription, or only learn that it is the same as at the last sync (`notModified`).
   * Pass `options.deferCommit: true` to defer persisting its new version until after local ICS import succeeds.
   */
  async fetchSubscriptionIcs(
    subscriptionId: string,
    options?: { readonly deferCommit?: boolean | undefined },
  ): Promise<{
    readonly notModified: boolean;
    /** The text of the feed, in the pieces it arrived in. */
    readonly icsPieces?: readonly string[] | undefined;
    readonly etag?: string | undefined;
    /** The address of the feed from now on, when its server says that it has moved there for good. */
    readonly movedTo?: string | undefined;
    readonly calendarId: string;
    readonly label: string;
  }> {
    this.assertNotDisposed();
    const sub = this.listSubscriptions().find((s) => s.id === subscriptionId);
    if (!sub) throw new Error('This calendar is not followed.');
    const primaryKey = `calendar.subscription.${subscriptionId}`;
    const legacyKey = `calendar.account.sub_${subscriptionId}`;
    const readSubRaw = async (k: string): Promise<string | undefined> => {
      if (this.secretStore?.getAsync) {
        const v = await this.secretStore.getAsync(k);
        if (v) return v;
      }
      if (this.secretResolverAsync) {
        const v = await this.secretResolverAsync(k);
        if (v) return v;
      }
      return this.secretStore?.get(k);
    };
    const rawCandidate = (await readSubRaw(primaryKey)) ?? (await readSubRaw(legacyKey));
    const rawUrl = await this.resolveCredentialFieldAsync(rawCandidate, true, false);
    if (!rawUrl) throw new Error(`The address of "${sub.label}" can't be read any more. Follow this calendar again with its address.`);
    this.assertNotDisposed();
    const stalled = new AbortController();
    const patience = setTimeout(() => stalled.abort(), FEED_SILENCE_MS);
    let resp: Response;
    let movedTo: string | undefined;
    let icsPieces: readonly string[] = [];
    try {
      const signal = this.disposeSignal ? AbortSignal.any([stalled.signal, this.disposeSignal]) : stalled.signal;
      ({ response: resp, movedTo } = await this.openFeed(rawUrl, ifFeedChanged(sub.etag), signal, () => patience.refresh()));
      if (resp.ok) icsPieces = await this.readFeedText(resp, `"${sub.label}"`, () => patience.refresh());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw stalled.signal.aborted
        ? new CalendarSyncError('unreachable', 'The address of this feed stopped answering.')
        : asSyncError(err, scrubSubscriptionErrorMessage(msg, rawUrl));
    } finally {
      clearTimeout(patience);
    }
    this.assertNotDisposed();
    if (!resp.ok && resp.status !== 304) {
      await resp.body?.cancel().catch(() => {});
      throw refusedSync('The server of this feed', resp.status, 'Follow it again with its new address.');
    }
    const etag = resp.ok ? feedVersion(resp, icsPieces) : sub.etag;
    if (etag === sub.etag && etag !== undefined) {
      this.commitSubscriptionSync(subscriptionId, etag, movedTo);
      return { notModified: true, calendarId: sub.calendarId, label: sub.label, etag };
    }
    if (!options?.deferCommit) {
      this.commitSubscriptionSync(subscriptionId, etag, movedTo);
    }
    return { notModified: false, icsPieces, calendarId: sub.calendarId, label: sub.label, etag, movedTo };
  }

  /** Asks for a feed, also at the addresses its server sends to. No sign-in goes with it. `onAnswer` hears of each that answers. */
  private async openFeed(url: string, headers: Record<string, string>, signal: AbortSignal, onAnswer: () => void): ReturnType<typeof openSafePublic> {
    let isSentOn = false;
    try {
      return await openSafePublic(url, {
        headers,
        signal,
        fetchImpl: this.fetchImpl,
        dnsLookupFn: this.dnsLookupFn,
        requireHttps: true,
        isPacked: true,
        onAnswer: () => {
          isSentOn = true;
          onAnswer();
        },
      });
    } catch (err) {
      throw isSentOn && !signal.aborted ? notReadThere(err) : err;
    }
  }

  /** The text of a feed. The rest of one that is too large is only counted, so that the person can be told how large it is. */
  private async readFeedText(resp: Response, what: string, onData: () => void): Promise<string[]> {
    if (!resp.body) return [];
    const announced = Number(resp.headers.get('content-length') ?? 0);
    if (announced > MAX_CALENDAR_BYTES) {
      await resp.body.cancel().catch(() => {});
      throw tooLargeError(what, announced);
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    const pieces: string[] = [];
    let bytes = 0;
    try {
      while (bytes <= FEED_COUNTED_BYTES) {
        const { value, done } = await reader.read();
        if (done) break;
        onData();
        bytes += value.byteLength;
        if (bytes <= MAX_CALENDAR_BYTES) pieces.push(decoder.decode(value, { stream: true }));
        else pieces.length = 0;
      }
      if (bytes > FEED_COUNTED_BYTES) {
        await reader.cancel().catch(() => {});
        throw tooLargeError(what, FEED_COUNTED_BYTES, true);
      }
    } finally {
      reader.releaseLock();
    }
    if (bytes > MAX_CALENDAR_BYTES) throw tooLargeError(what, bytes);
    pieces.push(decoder.decode());
    return pieces.filter((piece) => piece !== '');
  }

  hasSubscription(id: string): boolean {
    return this.db.query<{ id: string }, [string]>('SELECT id FROM mod_calendar_subscriptions WHERE id = ?').get(id) !== null;
  }

  /** Persist a subscription's ETag and last-sync timestamp after import completes, and the address it has now with `movedTo`. */
  commitSubscriptionSync(subscriptionId: string, etag?: string, movedTo?: string): void {
    this.assertNotDisposed();
    const isFollowed = this.db.query('UPDATE mod_calendar_subscriptions SET etag = ?, last_synced_at = ? WHERE id = ?')
      .run(etag ?? null, Date.now(), subscriptionId).changes > 0;
    if (movedTo === undefined || !isFollowed) return;
    this.secretStore?.set(`calendar.subscription.${subscriptionId}`, movedTo);
    this.db.query('UPDATE mod_calendar_subscriptions SET masked_url = ? WHERE id = ?').run(maskSubscriptionUrl(movedTo), subscriptionId);
  }
}
