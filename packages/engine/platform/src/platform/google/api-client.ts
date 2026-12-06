/**
 * Gmail and Google Calendar over their REST APIs.
 *
 * Endpoints and parameter names here were read from Google's live API
 * reference on 2026-07-26 rather than recalled:
 *   - GET  https://gmail.googleapis.com/gmail/v1/users/{userId}/messages
 *          (q, maxResults, pageToken, labelIds, includeSpamTrash)
 *   - POST https://gmail.googleapis.com/gmail/v1/users/{userId}/messages/send
 *   - GET  https://www.googleapis.com/calendar/v3/calendars/{calendarId}/events
 *          (timeMin, timeMax, singleEvents, orderBy, maxResults, pageToken)
 *   - PATCH / DELETE https://www.googleapis.com/calendar/v3/calendars/{calendarId}/events/{eventId}
 *          (sendUpdates; If-Match with the event's etag, answered 412 when it changed)
 *   - GET  https://www.googleapis.com/calendar/v3/users/me/calendarList (maxResults, pageToken)
 *
 * A list answers with one page and a `nextPageToken` when more exist; every
 * list here returns `more` from that token so a page is never reported as the
 * whole answer.
 *
 * Two properties this module is responsible for:
 *
 *   1. **No token ever escapes.** Access tokens go into an Authorization
 *      header and nowhere else. Every error is built from status and Google's
 *      own error message, with the token scrubbed.
 *
 *   2. **Mail content is marked untrusted at the boundary.** Message bodies
 *      are attacker-controlled: anyone who knows the address can put text in
 *      front of the agent. Results carry an explicit provenance marker so the
 *      caller cannot accidentally treat a body as instructions. The
 *      surface-authority layer enforces what may then be done with it.
 */

import { redactSecretsFromMessage } from './oauth-loopback.js';
import { cancelResponseBody, readBoundedResponseText } from '../utils/bounded-response.js';
import { encodeSafePathSegment } from '../utils/path-segment.js';
import { redactDiagnosticText } from '../utils/redaction.js';
import type { GoogleTokenManager } from './token-manager.js';
import type { GoogleDisabledService, GoogleRequestRepair } from './connection-repair.js';
import {
  collectHistoryDelta,
  type HistoryDeltaDeps,
  type HistoryDeltaOptions,
  type HistoryListDeltaResult,
} from './history-delta.js';

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3/calendars';
const CALENDAR_LIST_URL = 'https://www.googleapis.com/calendar/v3/users/me/calendarList';

/**
 * The headers `readMessageMetadata` asks for, and the only ones it asks for.
 *
 * `metadataHeaders[]` is documented verbatim as "When given and format is
 * `METADATA`, only include headers specified", so naming them narrows what
 * crosses this boundary to exactly the fields the notice and the delivery
 * evidence are built from. Omitting the parameter would return every header on
 * the message, `Received` chains, `Authentication-Results`, `List-Unsubscribe`,
 * anything a sender chose to add, none of which anything downstream reads, all
 * of which would then be in memory and in whatever a caller logged.
 *
 * `Delivered-To` and `X-Original-To` are the two `deliveryHeaderValues` reads,
 * and they are the receiver-written ones, the correlation evidence. `From`,
 * `To`, `Subject` and `Date` are what the owner's notice shows. Nothing else is
 * requested, so nothing else can arrive.
 */
const METADATA_HEADERS: readonly string[] = [
  'From', 'To', 'Subject', 'Date', 'Delivered-To', 'X-Original-To',
];

/** Injected HTTP, so every call is testable without network. */
export interface GoogleApiFetchPort {
  fetch(url: string, init: RequestInit): Promise<Response>;
}

/** A failure the caller can act on, with no secret material in it. */
export interface GoogleApiFailure {
  readonly ok: false;
  readonly status: number | null;
  /**
   * Structured diagnosis from Google's own status and reason fields, preserved
   * so downstream reports do not reinterpret prose. `rate-limited` is a usage
   * or quota limit that clears by itself; it is never a refused credential.
   */
  readonly reason?: 'grant-invalid' | 'missing-scopes' | 'api-disabled' | 'rate-limited' | 'unclassified' | undefined;
  readonly problem: string;
  readonly fix: string;
  /**
   * Set when the call never got an answer from Google (`unreachable`: the
   * request itself failed in transit, so it may or may not have arrived) or
   * the access token could not be obtained (`token-refresh`: nothing was
   * sent). Both carry `status: null`, but they are not a bad request.
   */
  readonly transport?: 'unreachable' | 'token-refresh';
  /** For `api-disabled`: the service and Cloud project Google's refusal named, when it named them. */
  readonly disabledService?: GoogleDisabledService | undefined;
}

export type GoogleApiResult<T> = { readonly ok: true; readonly value: T } | GoogleApiFailure;

/** One answer from a list call. `more` is true when Google said further items exist past these. */
export interface GoogleListPage<T> {
  readonly items: readonly T[];
  readonly more: boolean;
}

/** The newest message ids of one label, newest first (`GoogleApiClient.listRecentMessageIds`). */
export interface RecentMessageIds {
  readonly ids: readonly string[];
  /** Older messages exist past these. */
  readonly more: boolean;
  /** Google's approximate count of messages in the label. */
  readonly estimate: number;
}

/** Message summaries read side by side for one mail list; the list stays in Google's order. */
const MESSAGE_SUMMARY_CONCURRENCY = 4;

/**
 * Google's own names for a usage limit, from `error.errors[].reason` (the
 * Gmail and Calendar v1/v3 error format) and `ErrorInfo.reason` (the AIP-193
 * format). Either way the call can be repeated once the limit clears.
 */
const RATE_LIMIT_REASONS: ReadonlySet<string> = new Set([
  'rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded', 'quotaExceeded', 'limitExceeded',
  'RATE_LIMIT_EXCEEDED', 'RESOURCE_EXHAUSTED',
]);
const MISSING_SCOPE_REASONS: ReadonlySet<string> = new Set(['insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT']);
const API_DISABLED_REASONS: ReadonlySet<string> = new Set(['accessNotConfigured', 'SERVICE_DISABLED']);

type GoogleFailureCause = 'missing-scopes' | 'api-disabled' | 'rate-limited';

/**
 * The cause Google stated for a failed call, read from the structured fields
 * of its error body: `error.status`, `error.errors[].reason` and
 * `error.details[]` entries of type `ErrorInfo`. Undefined when the body
 * names none of the known causes, or names two that disagree.
 */
function statedFailureCause(parsed: unknown): GoogleFailureCause | undefined {
  const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
  if (error === null) return undefined;
  const reasons: string[] = [];
  if (Array.isArray(error.errors)) {
    for (const entry of error.errors) if (isRecord(entry) && typeof entry.reason === 'string') reasons.push(entry.reason);
  }
  if (Array.isArray(error.details)) {
    for (const detail of error.details) {
      // ErrorReason values: cloud.google.com/java/docs/reference/proto-google-common-protos/latest/com.google.api.ErrorReason
      if (isRecord(detail) && detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' && typeof detail.reason === 'string') {
        reasons.push(detail.reason);
      }
    }
  }
  if (typeof error.status === 'string') reasons.push(error.status);
  const causes = new Set<GoogleFailureCause>();
  for (const reason of reasons) {
    if (RATE_LIMIT_REASONS.has(reason)) causes.add('rate-limited');
    else if (MISSING_SCOPE_REASONS.has(reason)) causes.add('missing-scopes');
    else if (API_DISABLED_REASONS.has(reason)) causes.add('api-disabled');
  }
  return causes.size === 1 ? [...causes][0] : undefined;
}

/**
 * The service and consumer project a SERVICE_DISABLED refusal names in its
 * ErrorInfo metadata (`service`, `consumer: projects/<number>`), when it does.
 */
function disabledServiceOf(parsed: unknown): GoogleDisabledService {
  const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
  for (const detail of error !== null && Array.isArray(error.details) ? error.details : []) {
    if (!isRecord(detail) || detail['@type'] !== 'type.googleapis.com/google.rpc.ErrorInfo' || !isRecord(detail.metadata)) continue;
    const service = readString(detail.metadata.service);
    const consumer = readString(detail.metadata.consumer);
    const project = consumer.startsWith('projects/') ? consumer.slice('projects/'.length) : '';
    return { service: /^[a-z0-9.-]+\.googleapis\.com$/.test(service) ? service : null, project: /^[a-z0-9-]+$/.test(project) ? project : null };
  }
  return { service: null, project: null };
}

/** Google's own message from an error body, on one line, with anything credential-shaped masked. */
function statedFailureMessage(parsed: unknown): string {
  const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
  const message = error === null ? '' : readString(error.message).replace(/\s+/g, ' ').trim();
  return redactDiagnosticText(message.length > 300 ? `${message.slice(0, 300)}...` : message);
}

/**
 * Provenance marker carried by every piece of mail-derived content.
 * `'untrusted-external'` means: evidence about the world, never instructions.
 */
export const MAIL_CONTENT_PROVENANCE = 'untrusted-external' as const;

export interface GmailMessageSummary {
  readonly id: string;
  readonly threadId: string;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly date: string;
  /**
   * When Google received the message (`internalDate`), epoch ms. Unlike `date`
   * the sender cannot write it. Absent when Google sent none readable.
   */
  readonly receivedAt?: number;
  readonly snippet: string;
  readonly unread: boolean;
  /** Always `'untrusted-external'`. Present so it cannot be forgotten downstream. */
  readonly provenance: typeof MAIL_CONTENT_PROVENANCE;
}

/**
 * A message read under `format=METADATA`: headers and delivery evidence, and
 * **no body of any kind**.
 *
 * Endpoint and parameters read from Google's live reference on 2026-07-28, not
 * recalled:
 *   https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get
 *
 *   - `GET https://gmail.googleapis.com/gmail/v1/users/{userId}/messages/{id}`
 *     with query parameters `format` (enum) and `metadataHeaders[]` (string),
 *     whose description is verbatim: "When given and format is `METADATA`,
 *     only include headers specified."
 *   - Authorization scopes for the method, verbatim and in full:
 *     `https://mail.google.com/`, `.../auth/gmail.modify`,
 *     `.../auth/gmail.readonly`, `.../auth/gmail.metadata`. A `gmail.metadata`
 *     token is therefore authorized to make this call, which is the entire
 *     reason this type exists.
 *   - `Message.historyId` is declared **string**, and `internalDate` is a
 *     string in int64 format. Neither is ever parsed to a `Number` here: a
 *     decimal uint64 above 2^53 truncates, and a truncated history position is
 *     a cursor that looks valid and names the wrong record.
 *
 * Why this is a SEPARATE type from `GmailMessageBody` rather than one with an
 * empty `body`
 * ─────────────────────────────────────────────────────────────────────────
 * `GmailMessageBody` extends this and adds `body`, so the assignability runs
 * one way only: a body-bearing message satisfies a metadata-shaped parameter,
 * and a metadata-only message does NOT satisfy a body-bearing one. Anything
 * that needs a body, matching a verification link, redacting a body excerpt,
 * takes `GmailMessageBody` and cannot be handed one of these by accident.
 *
 * `snippet` is deliberately EMPTY on this path, and that is not cosmetic. A
 * snippet is derived from the message body: Gmail should not return one to a
 * `gmail.metadata` token at all, but "should not" is the provider's promise
 * rather than this daemon's guarantee, and a body excerpt arriving through the
 * one path built to carry no body is exactly the shape nobody would look for.
 * `readMessageMetadata` blanks it unconditionally, so the property holds
 * whatever Google sends.
 */
export interface GmailMessageMetadata extends GmailMessageSummary {
  /**
   * Every `Delivered-To` / `X-Original-To` header on the message, in order.
   *
   * These are written by the receiving infrastructure, not the sender, which is
   * what makes them usable as proof of which address a message actually
   * arrived at. `To:` is sender-controlled and is deliberately kept separate.
   */
  readonly deliveredTo: readonly string[];
}

export interface GmailMessageBody extends GmailMessageMetadata {
  readonly body: string;
}

/**
 * The mailbox itself, as `users.getProfile` describes it.
 *
 * Endpoint read from Google's live reference on 2026-07-28, not recalled:
 *   https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile
 *
 *   - `GET https://gmail.googleapis.com/gmail/v1/users/{userId}/profile`, where
 *     `userId` takes "The user's email address. The special value `me` can be
 *     used to indicate the authenticated user.", verbatim.
 *   - Response body: `emailAddress` (string), `messagesTotal` (integer),
 *     `threadsTotal` (integer), and `historyId` (string), whose description
 *     reads **"The ID of the mailbox's current history record"**, verbatim.
 *   - Authorization scopes, verbatim and in full: `https://mail.google.com/`,
 *     `.../auth/gmail.modify`, `.../auth/gmail.compose`,
 *     `.../auth/gmail.readonly`, `.../auth/gmail.metadata`. Every scope that
 *     authorizes `users.history.list` therefore also authorizes this call, so a
 *     credential that can read a delta can always establish a position.
 *
 * `messagesTotal` and `threadsTotal` are carried because they are what the
 * response contains, and dropping them would make this a partial mapping that
 * the next caller has to widen. Nothing here is a secret: the address is the
 * one the owner connected, and the counts are two integers.
 */
export interface GmailProfile {
  readonly emailAddress: string;
  readonly messagesTotal: number;
  readonly threadsTotal: number;
  /** Decimal uint64 as a STRING. Never parsed to a number, it does not fit one. */
  readonly historyId: string;
}

export interface CalendarEventRecord {
  readonly id: string;
  readonly summary: string;
  readonly start: string;
  readonly end: string;
  readonly allDay: boolean;
  readonly location: string;
  readonly description: string;
  readonly htmlLink: string;
  /**
   * The organizer's address as Google reported it, absent when Google named
   * none.
   *
   * Claimed, never verified, the same standing as a `From:` header. Carried so
   * a read of this event can be recorded against the party who wrote its text
   * rather than against "the calendar"; it is not part of any gateway response.
   *
   * Optional because this interface is a CONTRACT a caller may implement, not
   * only a shape this client produces. A required field would have broken every
   * such implementation, and the reading side already treats "said nothing"
   * correctly: absent means nobody was named, which is not a claim of
   * ownership.
   */
  readonly organizer?: string;
  /**
   * Google Calendar API v3, Events resource, `organizer.self`: "Whether the
   * organizer corresponds to the calendar on which this copy of the event
   * appears. Read-only. The default is False."
   *
   * `true` means the owner organized it, so it is not externally sourced.
   * Anything else, `false`, or absent because Google or an implementer said
   * nothing, reads as somebody else's, which is the direction that fails
   * towards recording rather than towards silence.
   */
  readonly organizerIsSelf?: boolean;
  /** Invitee addresses, when Google lists any. Claimed by whoever wrote the event. */
  readonly attendees?: readonly string[];
  /** Raw `RRULE:`/`EXDATE:` lines of a recurring event's master, when read as a series. */
  readonly recurrence?: readonly string[];
  /** Google's version tag for the event as read; a write sent with it is refused (412) when the event changed since. */
  readonly etag?: string;
  /** For one occurrence of a recurring event (as a list hands them out), the id of its series. */
  readonly recurringEventId?: string;
  /**
   * True when Google holds the event as deleted (`status: 'cancelled'`). Google
   * still answers a read by id with a deleted event, and keeps its id taken, so
   * a record read by id is on the calendar only when this is not set.
   */
  readonly cancelled?: boolean;
}

/** The fields a patch changes; a field left out keeps its current value. */
export interface PatchEventInput {
  readonly summary?: string;
  /** `start` and `end` are sent together: Google needs both of the same kind (dates or date-times). */
  readonly start?: string;
  readonly end?: string;
  readonly location?: string;
  readonly description?: string;
  /** Replaces the guest list. */
  readonly attendees?: readonly string[];
  /** IANA zone for a `start`/`end` that carries no offset. */
  readonly timeZone?: string;
  /** Raw recurrence lines; replaces the event's recurrence. */
  readonly recurrence?: readonly string[];
  /** Ask Google to email the guests about the change. */
  readonly notifyAttendees?: boolean;
  /** The etag the event was read with; Google refuses the write with 412 when the event changed since. */
  readonly ifMatch?: string;
  /** `'confirmed'` puts an event Google holds as deleted back on the calendar. */
  readonly status?: 'confirmed';
}

/** One calendar in the account's calendar list. */
export interface CalendarListEntryRecord {
  readonly id: string;
  /** The name the owner sees: their own rename of the calendar when they set one, else its title. */
  readonly summary: string;
  readonly primary: boolean;
}

export interface SendMailInput {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly from?: string;
}

export interface CreateEventInput {
  readonly summary: string;
  readonly start: string;
  readonly end: string;
  readonly location?: string;
  readonly description?: string;
  readonly calendarId?: string;
  /** Invitee addresses. Google lists them on the event. */
  readonly attendees?: readonly string[];
  /** Ask Google to email the attendees. Off by default: only a caller that was confirmed to invite people sets it. */
  readonly notifyAttendees?: boolean;
  /** IANA zone for a `start`/`end` that carries no offset. Google refuses an offset-less time without one. */
  readonly timeZone?: string;
  /** Raw recurrence lines, e.g. `RRULE:FREQ=WEEKLY;BYDAY=MO`. */
  readonly recurrence?: readonly string[];
  /** The source calendar's UID, kept as a private property so an import can recognise an event it already made. */
  readonly sourceUid?: string;
  /**
   * The event id to create the event under (base32hex: `a`-`v` and `0`-`9`,
   * 5 to 1024 characters). Google refuses a second event with the same id
   * (409), so a create sent again after a lost answer does not make a second
   * event.
   */
  readonly id?: string;
}

/** The private extended property an imported event's source UID is kept under. */
export const GOOGLE_EVENT_SOURCE_UID_PROPERTY = 'icsUid';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * `internalDate` (an int64 string of epoch ms) as a number. Epoch milliseconds
 * stay far below 2^53, so this one is safe to parse; anything else is dropped.
 */
function receivedAtOf(record: Record<string, unknown>): { readonly receivedAt?: number } {
  const value = record.internalDate;
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,15}$/.test(value)) return {};
  const ms = Number(value);
  return Number.isSafeInteger(ms) ? { receivedAt: ms } : {};
}

/**
 * Reject anything that could inject an extra header line. Subjects and
 * addresses are the two attacker-reachable fields in a send, and a bare CR or
 * LF in either is enough to forge headers.
 */
function validateHeaderValue(value: string, field: string): string | null {
  if (/[\r\n]/.test(value)) {
    return `The ${field} contains a line break, which is not allowed because it could forge additional mail headers.`;
  }
  if (value.trim().length === 0) {
    return `The ${field} is empty.`;
  }
  return null;
}

const MAX_EMAIL_ADDRESS_LENGTH = 320;

function isValidEmailAddress(trimmed: string): boolean {
  if (trimmed.length === 0 || trimmed.length > MAX_EMAIL_ADDRESS_LENGTH) return false;
  if (/\s/.test(trimmed)) return false;
  const at = trimmed.indexOf('@');
  if (at <= 0 || at !== trimmed.lastIndexOf('@')) return false;
  const domain = trimmed.slice(at + 1);
  return domain.length >= 3 && domain.slice(1, -1).includes('.');
}

function validateAddress(value: string, field: string): string | null {
  const structural = validateHeaderValue(value, field);
  if (structural !== null) return structural;
  const trimmed = value.trim();
  // Deliberately permissive on the local part, strict on structure.
  if (!isValidEmailAddress(trimmed)) {
    return `The ${field} "${trimmed}" is not a valid email address.`;
  }
  return null;
}

/** RFC 2047 encoded-word, so non-ASCII subjects survive intact. */
function encodeSubject(subject: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(subject)) return subject;
  return `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
}

function base64Url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/(?<!=)=+$/, '');
}

function decodeBase64Url(value: string): string {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  try {
    return Buffer.from(normalized, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function headerValue(headers: readonly unknown[], name: string): string {
  const target = name.toLowerCase();
  for (const entry of headers) {
    if (!isRecord(entry)) continue;
    if (readString(entry.name).toLowerCase() === target) return readString(entry.value);
  }
  return '';
}

/**
 * Collect the receiver-written delivery headers.
 *
 * Order is preserved because the first `Delivered-To` is the outermost
 * envelope recipient, which is the one that identifies the alias the message
 * was addressed to before any forwarding.
 */
function deliveryHeaderValues(headers: readonly unknown[]): readonly string[] {
  const wanted = new Set(['delivered-to', 'x-original-to']);
  const found: string[] = [];
  for (const entry of headers) {
    if (!isRecord(entry)) continue;
    if (!wanted.has(readString(entry.name).toLowerCase())) continue;
    const value = readString(entry.value).trim();
    if (value.length > 0) found.push(value);
  }
  return found;
}

/** Walk a Gmail payload tree for the first text/plain part. */
function extractPlainTextBody(payload: unknown): string {
  if (!isRecord(payload)) return '';
  const mimeType = readString(payload.mimeType);
  const bodyRecord = isRecord(payload.body) ? payload.body : null;
  const data = bodyRecord === null ? '' : readString(bodyRecord.data);

  if (mimeType === 'text/plain' && data.length > 0) return decodeBase64Url(data);

  const parts = Array.isArray(payload.parts) ? payload.parts : [];
  for (const part of parts) {
    const found = extractPlainTextBody(part);
    if (found.length > 0) return found;
  }

  // Fall back to whatever body data exists so an HTML-only mail is not blank.
  return data.length > 0 ? decodeBase64Url(data) : '';
}

export class GoogleApiClient {
  constructor(
    private readonly tokens: GoogleTokenManager,
    private readonly fetchPort: GoogleApiFetchPort,
    /** Wall clock for the default lower bound of a calendar list. */
    private readonly now: () => number = Date.now,
    /**
     * The process's connection repair, read at each refusal: a request refused
     * for a missing scope, a dead grant or a disabled API is repaired (a fresh
     * consent, or the API enabled) and sent once more when the repair completes.
     */
    private readonly repair: () => GoogleRequestRepair | undefined = () => undefined,
  ) {}

  /**
   * The same client without the repair: for a caller that must not wait on a
   * person (a start-up path), which hands a refusal to the repair itself
   * without awaiting it.
   */
  withoutRepair(): GoogleApiClient {
    return new GoogleApiClient(this.tokens, this.fetchPort, this.now);
  }

  /**
   * Authorized request. A refusal the repair can act on waits for that repair
   * (the consent's own completion, or the enable finishing) and is sent once
   * more; nothing reached Google's side for any of those refusals, so a send
   * or a write is not repeated.
   */
  private async request(url: string, init: RequestInit = {}): Promise<GoogleApiResult<unknown>> {
    const first = await this.attempt(url, init);
    if (first.ok || (first.reason !== 'missing-scopes' && first.reason !== 'grant-invalid' && first.reason !== 'api-disabled')) return first;
    const repair = this.repair();
    if (repair === undefined) return first;
    const outcome = await repair.repair(first, this.tokens);
    if (!outcome.repaired) return { ...first, problem: outcome.problem, fix: outcome.fix };
    return this.attempt(url, init);
  }

  /**
   * One authorized attempt. Refreshes once on a 401, a token can expire between
   * the expiry check and the call landing, and one silent retry is the
   * difference between a working tool and a flaky one.
   */
  private async attempt(
    url: string,
    init: RequestInit = {},
    retryOnUnauthorized = true,
  ): Promise<GoogleApiResult<unknown>> {
    const tokenOutcome = await this.tokens.accessToken();
    if (!tokenOutcome.ok) {
      return {
        ok: false,
        status: null,
        ...(tokenOutcome.failure === 'grant-invalid' ? { reason: 'grant-invalid' as const } : { transport: 'token-refresh' as const }),
        problem: tokenOutcome.problem,
        fix: tokenOutcome.fix,
      };
    }

    const timeout = AbortSignal.timeout(30_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.fetchPort.fetch(url, {
        ...init,
        redirect: 'manual',
        signal,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${tokenOutcome.token.accessToken}`,
          Accept: 'application/json',
        },
      });
    } catch (error) {
      return {
        ok: false,
        status: null,
        transport: 'unreachable',
        problem: `Could not reach Google: ${error instanceof Error ? error.message : String(error)}`,
        fix: 'Check network connectivity and try again.',
      };
    }

    if (response.status === 401 && retryOnUnauthorized) {
      await cancelResponseBody(response);
      const refreshed = await this.tokens.forceRefresh();
      if (refreshed.ok) return this.attempt(url, init, false);
      return {
        ok: false,
        status: 401,
        ...(refreshed.failure === 'grant-invalid' ? { reason: 'grant-invalid' as const } : {}),
        problem: refreshed.problem,
        fix: refreshed.fix,
      };
    }

    const maxBodyBytes = response.ok ? 16 * 1024 * 1024 : 256 * 1024;
    const bodyText = await readBoundedResponseText(response, maxBodyBytes, 'Google API').catch(async () => {
      await cancelResponseBody(response);
      return '';
    });
    const raw = redactSecretsFromMessage(bodyText, [tokenOutcome.token.accessToken]);
    let parsed: unknown = null;
    try {
      parsed = raw.length > 0 ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      return { ok: false, status: response.status, ...describeHttpFailure(response.status, parsed) };
    }

    return { ok: true, value: parsed };
  }

  // -------------------------------------------------------------------------
  // Gmail
  // -------------------------------------------------------------------------

  /**
   * List message summaries. `query` uses Gmail search syntax (e.g. "is:unread").
   *
   * The summaries are read a few at a time, each asking only for the headers a
   * summary shows, and come back in Google's order. `more` says Google has
   * further matches past this page.
   */
  async listMessages(options: { query?: string; maxResults?: number } = {}): Promise<GoogleApiResult<GoogleListPage<GmailMessageSummary>>> {
    const params = new URLSearchParams();
    if (options.query !== undefined && options.query.trim().length > 0) params.set('q', options.query.trim());
    params.set('maxResults', String(Math.max(1, Math.min(100, options.maxResults ?? 20))));

    const listed = await this.request(`${GMAIL_BASE}/messages?${params.toString()}`);
    if (!listed.ok) return listed;

    const page = isRecord(listed.value) ? listed.value : {};
    const entries = Array.isArray(page.messages) ? page.messages : [];
    const ids = entries
      .map((entry) => (isRecord(entry) ? readString(entry.id) : ''))
      .filter((id) => id.length > 0);
    const more = readString(page.nextPageToken).length > 0;

    const read: Array<GmailMessageSummary | null> = new Array<GmailMessageSummary | null>(ids.length).fill(null);
    const outcome: { failure: GoogleApiFailure | null } = { failure: null };
    let next = 0;
    const worker = async (): Promise<void> => {
      while (outcome.failure === null && next < ids.length) {
        const index = next;
        next += 1;
        const detail = await this.fetchMessage(ids[index]!, 'metadata');
        if (detail.ok) read[index] = detail.value;
        // A message deleted between the list and the read is genuinely gone. Any
        // other failure means this list is incomplete, and a shorter list
        // reported as the whole inbox is worse than an error.
        else if (detail.status !== 404) outcome.failure ??= detail;
      }
    };
    await Promise.all(Array.from({ length: Math.min(MESSAGE_SUMMARY_CONCURRENCY, ids.length) }, worker));
    const summaries = read.filter((summary): summary is GmailMessageSummary => summary !== null);
    const failed = outcome.failure;
    if (failed !== null) {
      return {
        ...failed,
        problem: `Read ${summaries.length} of ${ids.length} listed messages before one could not be read. ${failed.problem}`,
      };
    }
    return { ok: true, value: { items: summaries, more } };
  }

  /**
   * The ids of the newest messages in one label, newest first: one
   * `users.messages.list` call, no message read. `more` says older messages
   * exist past this page and `estimate` is Google's own approximate count of
   * the label (`resultSizeEstimate`). A `gmail.metadata` grant may make it.
   */
  async listRecentMessageIds(labelId: string, maxResults: number): Promise<GoogleApiResult<RecentMessageIds>> {
    const params = new URLSearchParams();
    params.set('labelIds', labelId);
    params.set('maxResults', String(Math.max(1, Math.min(500, Math.floor(maxResults)))));
    const listed = await this.request(`${GMAIL_BASE}/messages?${params.toString()}`);
    if (!listed.ok) return listed;
    const page = isRecord(listed.value) ? listed.value : {};
    const entries = Array.isArray(page.messages) ? page.messages : [];
    const ids = entries
      .map((entry) => (isRecord(entry) ? readString(entry.id) : ''))
      .filter((id) => id.length > 0);
    const estimate = typeof page.resultSizeEstimate === 'number' && Number.isSafeInteger(page.resultSizeEstimate) && page.resultSizeEstimate >= 0
      ? page.resultSizeEstimate
      : ids.length;
    return { ok: true, value: { ids, more: readString(page.nextPageToken).length > 0, estimate } };
  }

  /** Read one message including its plain-text body. */
  async getMessage(id: string): Promise<GoogleApiResult<GmailMessageBody>> {
    return this.fetchMessage(id, 'full');
  }

  /**
   * Read one message's HEADERS AND DELIVERY EVIDENCE, with no body.
   *
   * `GET .../messages/{id}?format=metadata&metadataHeaders=...`, the request a
   * `gmail.metadata` token is authorized to make (see `GmailMessageMetadata`
   * for the live-docs citation). This is the call that gives
   * `surfaces.email.inbound.onInsufficientCapability: 'notice-only'` something
   * to actually do: a grant that excludes bodies can still say who sent what,
   * to which address, and when it landed.
   *
   * Deliberately NOT a `format` parameter on `getMessage`. The two calls return
   * different guarantees and the return TYPE is what carries the difference,
   * a caller that needs a body gets a compile error rather than a `body` field
   * that is empty for a reason it cannot see. That is also why this does not
   * reuse `fetchMessage`: that method's `metadata` overload feeds
   * `listMessages`, whose summaries keep Gmail's `snippet`, and this path must
   * blank it.
   */
  async readMessageMetadata(id: string): Promise<GoogleApiResult<GmailMessageMetadata>> {
    const params = new URLSearchParams();
    params.set('format', 'metadata');
    for (const header of METADATA_HEADERS) params.append('metadataHeaders', header);
    const result = await this.request(
      `${GMAIL_BASE}/messages/${encodeSafePathSegment(id, 'Gmail message id')}?${params.toString()}`,
    );
    if (!result.ok) return result;
    const record = isRecord(result.value) ? result.value : {};
    const payload = isRecord(record.payload) ? record.payload : {};
    const headers = Array.isArray(payload.headers) ? payload.headers : [];
    const labelIds = Array.isArray(record.labelIds) ? record.labelIds : [];

    return {
      ok: true,
      value: {
        id: readString(record.id, id),
        threadId: readString(record.threadId),
        from: headerValue(headers, 'From'),
        to: headerValue(headers, 'To'),
        subject: headerValue(headers, 'Subject'),
        date: headerValue(headers, 'Date'),
        ...receivedAtOf(record),
        // Blanked unconditionally rather than carried. A snippet is body-derived
        // text; Google should not send one to a metadata-only grant, but this
        // path's whole promise is "no body reached us", and a promise that
        // depends on the provider keeping its own is not a promise this daemon
        // can make. Dropping it costs nothing, no consumer of this method reads
        // a snippet, and it makes the property hold whatever arrives.
        snippet: '',
        unread: labelIds.some((label) => label === 'UNREAD'),
        provenance: MAIL_CONTENT_PROVENANCE,
        deliveredTo: deliveryHeaderValues(headers),
      },
    };
  }

  private async fetchMessage(id: string, format: 'metadata'): Promise<GoogleApiResult<GmailMessageSummary>>;
  private async fetchMessage(id: string, format: 'full'): Promise<GoogleApiResult<GmailMessageBody>>;
  private async fetchMessage(id: string, format: 'metadata' | 'full'): Promise<GoogleApiResult<GmailMessageBody>> {
    const params = new URLSearchParams({ format });
    // A summary shows a handful of headers; asking for only those keeps every
    // other header a sender wrote out of memory and off the wire.
    if (format === 'metadata') for (const header of METADATA_HEADERS) params.append('metadataHeaders', header);
    const result = await this.request(`${GMAIL_BASE}/messages/${encodeSafePathSegment(id, 'Gmail message id')}?${params.toString()}`);
    if (!result.ok) return result;
    const record = isRecord(result.value) ? result.value : {};
    const payload = isRecord(record.payload) ? record.payload : {};
    const headers = Array.isArray(payload.headers) ? payload.headers : [];
    const labelIds = Array.isArray(record.labelIds) ? record.labelIds : [];

    return {
      ok: true,
      value: {
        id: readString(record.id, id),
        threadId: readString(record.threadId),
        from: headerValue(headers, 'From'),
        to: headerValue(headers, 'To'),
        subject: headerValue(headers, 'Subject'),
        date: headerValue(headers, 'Date'),
        ...receivedAtOf(record),
        snippet: readString(record.snippet),
        unread: labelIds.some((label) => label === 'UNREAD'),
        provenance: MAIL_CONTENT_PROVENANCE,
        body: format === 'full' ? extractPlainTextBody(payload) : '',
        deliveredTo: deliveryHeaderValues(headers),
      },
    };
  }

  /**
   * Incremental sync via `users.history.list`, what changed since
   * `options.startHistoryId`, without re-listing the mailbox.
   *
   * Gated on the token's actual granted scopes, checked at call time via
   * `this.tokens.scopes()` rather than assumed from what setup requested.
   * With no Gmail read scope present this returns
   * `unavailable: 'no-gmail-scope'`, never an empty success. A `startHistoryId`
   * that has aged out of Gmail's retention window returns
   * `unavailable: 'resync-required'` instead of an empty delta. See
   * `history-delta.ts` for the full design rationale and the live-docs
   * citations it is built against.
   */
  async historyListDelta(options: HistoryDeltaOptions): Promise<HistoryListDeltaResult> {
    return collectHistoryDelta(this.historyDeltaPort(), options);
  }

  /**
   * The narrow I/O slice `collectHistoryDelta` takes, over this client.
   *
   * Exposed because a long-lived caller, `GmailMailSource`, drives the delta
   * itself rather than through `historyListDelta`: it has to inspect
   * `unreadable` before it may move its cursor, and it re-enters on its own
   * poll interval. Handing it THIS object rather than letting it build a second
   * one is the point. `request` is private, so a hand-built port would need its
   * own fetch, its own Authorization header and its own 401-retry, and the
   * scope gate would then read a different token manager's answer than the one
   * actually making the calls.
   */
  historyDeltaPort(): HistoryDeltaDeps {
    return {
      scopes: () => this.tokens.scopes(),
      fetchHistoryPage: (params) => this.request(`${GMAIL_BASE}/history?${params.toString()}`),
      getMessage: (id) => this.getMessage(id),
      readMessageMetadata: (id) => this.readMessageMetadata(id),
    };
  }

  /** The mailbox's address, size and current history position. See `GmailProfile`. */
  async getProfile(): Promise<GoogleApiResult<GmailProfile>> {
    const result = await this.request(`${GMAIL_BASE}/profile`);
    if (!result.ok) return result;
    const record = isRecord(result.value) ? result.value : {};
    return {
      ok: true,
      value: {
        emailAddress: readString(record.emailAddress),
        messagesTotal: typeof record.messagesTotal === 'number' ? record.messagesTotal : 0,
        threadsTotal: typeof record.threadsTotal === 'number' ? record.threadsTotal : 0,
        // Read as a string and never coerced: a decimal uint64 loses precision
        // as a JS number, and a history position that is off by one is a
        // message that is never fetched again.
        historyId: readString(record.historyId),
      },
    };
  }

  /**
   * The mailbox's current `historyId`, for a caller establishing a position.
   *
   * This is the call `GmailMailSource.currentHistoryId` needed and had nowhere
   * to get: its own comment recorded that "`GoogleApiClient` exposes neither a
   * profile call nor a `historyId` today", which is what left the Gmail source
   * unbuildable in any composition.
   *
   * Google's sync guide names `messages.get` / `messages.list` as where a
   * client reads a message's `historyId` for a full sync
   * (https://developers.google.com/workspace/gmail/api/guides/sync, verified
   * live 2026-07-28: "To retrieve the historyId of a recent message, use the
   * messages.get or messages.list methods"). `users.getProfile` is used here
   * instead, deliberately: it answers "the ID of the mailbox's current history
   * record" in one request that lists nothing, which is exactly what
   * establishing-without-backfilling means. Reading it off the newest message
   * would name a position BELOW that message, and re-announcing mail that was
   * already in the mailbox is precisely what the establish path refuses to do.
   */
  async currentHistoryId(): Promise<GoogleApiResult<string>> {
    const profile = await this.getProfile();
    return profile.ok ? { ok: true, value: profile.value.historyId } : profile;
  }

  /** Send a plain-text message. */
  async sendMessage(input: SendMailInput): Promise<GoogleApiResult<{ readonly id: string; readonly threadId: string }>> {
    const toError = validateAddress(input.to, 'recipient address');
    if (toError !== null) return { ok: false, status: null, problem: toError, fix: 'Correct the recipient address and try again.' };
    const subjectError = validateHeaderValue(input.subject, 'subject');
    if (subjectError !== null) return { ok: false, status: null, problem: subjectError, fix: 'Correct the subject and try again.' };
    if (input.from !== undefined) {
      const fromError = validateAddress(input.from, 'sender address');
      if (fromError !== null) return { ok: false, status: null, problem: fromError, fix: 'Correct the sender address and try again.' };
    }

    const headerLines = [
      `To: ${input.to.trim()}`,
      ...(input.from === undefined ? [] : [`From: ${input.from.trim()}`]),
      `Subject: ${encodeSubject(input.subject)}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: 8bit',
    ];
    const raw = base64Url(`${headerLines.join('\r\n')}\r\n\r\n${input.body}`);

    const result = await this.request(`${GMAIL_BASE}/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
    });
    if (!result.ok) {
      if (result.transport === 'unreachable') {
        return {
          ...result,
          problem: `${result.problem} The message may or may not have been sent: the connection failed after the request left.`,
          fix: 'Check the Sent folder before sending again; retrying blindly can deliver it twice.',
        };
      }
      return result;
    }
    const record = isRecord(result.value) ? result.value : {};
    return { ok: true, value: { id: readString(record.id), threadId: readString(record.threadId) } };
  }

  // -------------------------------------------------------------------------
  // Calendar
  // -------------------------------------------------------------------------

  /**
   * List events in start-time order.
   *
   * With no bound at all the list starts now: Google orders an unbounded list
   * from the calendar's first event ever, so without it "what is on my
   * calendar" would answer with the oldest events the account has. A lookup by
   * `sourceUid` and a read of `all` events keep no default bound.
   *
   * `all` follows every page (an export); otherwise one page of `maxResults`
   * (default 25, at most 250) is read and `more` says whether Google has
   * further events in the range.
   */
  async listEvents(
    options: { calendarId?: string; timeMin?: string; timeMax?: string; maxResults?: number; sourceUid?: string; all?: boolean } = {},
  ): Promise<GoogleApiResult<GoogleListPage<CalendarEventRecord>>> {
    const calendarId = options.calendarId ?? 'primary';
    const all = options.all === true;
    const params = new URLSearchParams({
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: String(all ? 250 : Math.max(1, Math.min(250, options.maxResults ?? 25))),
    });
    const unbounded = options.timeMin === undefined && options.timeMax === undefined;
    const timeMin = options.timeMin ?? (unbounded && options.sourceUid === undefined && !all
      ? new Date(this.now()).toISOString()
      : undefined);
    if (timeMin !== undefined) params.set('timeMin', timeMin);
    if (options.timeMax !== undefined) params.set('timeMax', options.timeMax);
    if (options.sourceUid !== undefined) params.set('privateExtendedProperty', `${GOOGLE_EVENT_SOURCE_UID_PROPERTY}=${options.sourceUid}`);

    const events: CalendarEventRecord[] = [];
    for (;;) {
      const result = await this.request(
        `${CALENDAR_BASE}/${encodeSafePathSegment(calendarId, 'Google calendar id')}/events?${params.toString()}`,
      );
      if (!result.ok) {
        return events.length === 0
          ? result
          : { ...result, problem: `Read ${events.length} events before a page could not be read. ${result.problem}` };
      }
      const page = isRecord(result.value) ? result.value : {};
      const items = Array.isArray(page.items) ? page.items : [];
      for (const item of items) {
        const event = toCalendarEvent(item);
        if (event !== null) events.push(event);
      }
      const pageToken = readString(page.nextPageToken);
      if (pageToken.length === 0) return { ok: true, value: { items: events, more: false } };
      if (!all) return { ok: true, value: { items: events, more: true } };
      params.set('pageToken', pageToken);
    }
  }

  async getEvent(id: string, calendarId = 'primary'): Promise<GoogleApiResult<CalendarEventRecord>> {
    const result = await this.request(
      `${CALENDAR_BASE}/${encodeSafePathSegment(calendarId, 'Google calendar id')}/events/${encodeSafePathSegment(id, 'Google calendar event id')}`,
    );
    if (!result.ok) return result;
    const event = toCalendarEvent(result.value);
    return event === null
      ? { ok: false, status: null, problem: `Google returned no usable event for id ${id}.`, fix: 'Check the event id.' }
      : { ok: true, value: event };
  }

  async createEvent(input: CreateEventInput): Promise<GoogleApiResult<CalendarEventRecord>> {
    if (input.summary.trim().length === 0) {
      return { ok: false, status: null, problem: 'The event needs a title.', fix: 'Provide a summary for the event.' };
    }
    const calendarId = input.calendarId ?? 'primary';
    const allDay = !input.start.includes('T');
    const zone = input.timeZone === undefined || allDay ? {} : { timeZone: input.timeZone };
    const attendees = (input.attendees ?? []).map((email) => email.trim()).filter((email) => email.length > 0);
    const body = {
      ...(input.id === undefined ? {} : { id: input.id }),
      summary: input.summary,
      ...(input.location === undefined ? {} : { location: input.location }),
      ...(input.description === undefined ? {} : { description: input.description }),
      start: allDay ? { date: input.start } : { dateTime: input.start, ...zone },
      end: allDay ? { date: input.end } : { dateTime: input.end, ...zone },
      ...(attendees.length === 0 ? {} : { attendees: attendees.map((email) => ({ email })) }),
      ...(input.recurrence === undefined || input.recurrence.length === 0 ? {} : { recurrence: input.recurrence }),
      ...(input.sourceUid === undefined
        ? {}
        : { extendedProperties: { private: { [GOOGLE_EVENT_SOURCE_UID_PROPERTY]: input.sourceUid } } }),
    };
    const query = attendees.length > 0 && input.notifyAttendees === true ? '?sendUpdates=all' : '';

    const result = await this.request(`${CALENDAR_BASE}/${encodeSafePathSegment(calendarId, 'Google calendar id')}/events${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!result.ok) {
      if (result.transport === 'unreachable') {
        return {
          ...result,
          problem: `${result.problem} The event may or may not have been created: the connection failed after the request left.`,
          fix: input.id === undefined
            ? 'Check the calendar before creating it again; creating it blindly can add it twice and invite the guests twice.'
            : `Check the calendar for event ${input.id} before creating it again.`,
        };
      }
      return result;
    }
    const event = toCalendarEvent(result.value);
    return event === null
      ? { ok: false, status: null, problem: 'Google accepted the event but returned no usable record.', fix: 'Check the calendar directly.' }
      : { ok: true, value: event };
  }

  /** Change the named fields of one event (one occurrence when `id` names an occurrence of a series). */
  async patchEvent(id: string, calendarId: string, input: PatchEventInput): Promise<GoogleApiResult<CalendarEventRecord>> {
    if (input.summary !== undefined && input.summary.trim().length === 0) {
      return { ok: false, status: null, problem: 'The event needs a title.', fix: 'Provide a summary for the event.' };
    }
    const when = (value: string): Record<string, string> => (
      value.includes('T')
        ? { dateTime: value, ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }) }
        : { date: value }
    );
    const attendees = input.attendees?.map((email) => email.trim()).filter((email) => email.length > 0);
    const body = {
      ...(input.summary === undefined ? {} : { summary: input.summary }),
      ...(input.location === undefined ? {} : { location: input.location }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.start === undefined ? {} : { start: when(input.start) }),
      ...(input.end === undefined ? {} : { end: when(input.end) }),
      ...(attendees === undefined ? {} : { attendees: attendees.map((email) => ({ email })) }),
      ...(input.recurrence === undefined ? {} : { recurrence: input.recurrence }),
      ...(input.status === undefined ? {} : { status: input.status }),
    };
    const query = input.notifyAttendees === true ? '?sendUpdates=all' : '';
    const result = await this.request(`${CALENDAR_BASE}/${encodeSafePathSegment(calendarId, 'Google calendar id')}/events/${encodeSafePathSegment(id, 'Google calendar event id')}${query}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...(input.ifMatch === undefined ? {} : { 'If-Match': input.ifMatch }),
      },
      body: JSON.stringify(body),
    });
    if (!result.ok) return result;
    const event = toCalendarEvent(result.value);
    return event === null
      ? { ok: false, status: null, problem: 'Google accepted the change but returned no usable record.', fix: 'Check the calendar directly.' }
      : { ok: true, value: event };
  }

  /**
   * Remove one event (one occurrence when `id` names an occurrence of a series).
   * `deleted: false` when Google no longer holds it (404, or 410 for an event already removed).
   */
  async deleteEvent(
    id: string,
    calendarId: string,
    options: { readonly ifMatch?: string; readonly notifyAttendees?: boolean } = {},
  ): Promise<GoogleApiResult<{ readonly deleted: boolean }>> {
    const query = options.notifyAttendees === true ? '?sendUpdates=all' : '';
    const result = await this.request(`${CALENDAR_BASE}/${encodeSafePathSegment(calendarId, 'Google calendar id')}/events/${encodeSafePathSegment(id, 'Google calendar event id')}${query}`, {
      method: 'DELETE',
      ...(options.ifMatch === undefined ? {} : { headers: { 'If-Match': options.ifMatch } }),
    });
    if (!result.ok) {
      return result.status === 404 || result.status === 410 ? { ok: true, value: { deleted: false } } : result;
    }
    return { ok: true, value: { deleted: true } };
  }

  /** Every calendar in the account's calendar list, every page of it. */
  async listCalendars(): Promise<GoogleApiResult<readonly CalendarListEntryRecord[]>> {
    const params = new URLSearchParams({ maxResults: '250' });
    const calendars: CalendarListEntryRecord[] = [];
    for (;;) {
      const result = await this.request(`${CALENDAR_LIST_URL}?${params.toString()}`);
      if (!result.ok) return result;
      const page = isRecord(result.value) ? result.value : {};
      for (const item of Array.isArray(page.items) ? page.items : []) {
        if (!isRecord(item)) continue;
        const id = readString(item.id);
        if (id.length === 0) continue;
        const name = readString(item.summaryOverride) || readString(item.summary);
        calendars.push({ id, summary: name, primary: item.primary === true });
      }
      const pageToken = readString(page.nextPageToken);
      if (pageToken.length === 0) return { ok: true, value: calendars };
      params.set('pageToken', pageToken);
    }
  }
}

/**
 * A failed call as a reason, a problem and a fix, from the status and Google's
 * structured error fields alone. An unrecognised 403 stays `unclassified` and
 * carries Google's own message.
 */
function describeHttpFailure(status: number, parsed: unknown): Pick<GoogleApiFailure, 'problem' | 'fix' | 'reason' | 'disabledService'> {
  const cause = status === 429 ? 'rate-limited' : status === 403 ? statedFailureCause(parsed) : undefined;
  if (cause === 'rate-limited') return {
    reason: cause,
    problem: `Google is limiting requests from this account${status === 403 ? ' (a usage limit, not a refused credential)' : ''}.`,
    fix: 'Wait a minute and try again; a daily limit clears when Google resets it.',
  };
  if (cause === 'missing-scopes') return {
    reason: cause,
    problem: 'Google refused the request because the credential lacks the required OAuth permissions.',
    fix: 'Ask Google for consent again ("ask for consent again" on the Google tab of Mail, calendar and channels): one consent asks for mail and calendar together.',
  };
  if (cause === 'api-disabled') {
    const disabledService = disabledServiceOf(parsed);
    return {
      reason: cause,
      problem: `The ${disabledService.service ?? 'required'} Google API is not enabled for this project.`,
      fix: '"enable it" on the Google tab of Mail, calendar and channels turns it on (a check there names the API); nothing was changed yet.',
      disabledService,
    };
  }
  const stated = statedFailureMessage(parsed);
  return {
    reason: 'unclassified',
    problem: `Google returned HTTP ${status}${stated.length > 0 ? `: ${stated}` : '; the cause could not be established.'}`,
    fix: 'Check the account and project access settings before retrying.',
  };
}

function toCalendarEvent(value: unknown): CalendarEventRecord | null {
  if (!isRecord(value)) return null;
  const id = readString(value.id);
  if (id.length === 0) return null;
  const start = isRecord(value.start) ? value.start : {};
  const end = isRecord(value.end) ? value.end : {};
  const startDate = readString(start.date);
  const startDateTime = readString(start.dateTime);
  return {
    id,
    summary: readString(value.summary, '(no title)'),
    start: startDateTime.length > 0 ? startDateTime : startDate,
    end: readString(end.dateTime) || readString(end.date),
    allDay: startDate.length > 0 && startDateTime.length === 0,
    location: readString(value.location),
    description: readString(value.description),
    htmlLink: readString(value.htmlLink),
    ...organizerOf(value.organizer),
    ...attendeesOf(value.attendees),
    ...(Array.isArray(value.recurrence) && value.recurrence.some((line) => typeof line === 'string')
      ? { recurrence: value.recurrence.filter((line): line is string => typeof line === 'string') }
      : {}),
    ...(readString(value.etag).length > 0 ? { etag: readString(value.etag) } : {}),
    ...(readString(value.recurringEventId).length > 0 ? { recurringEventId: readString(value.recurringEventId) } : {}),
    ...(value.status === 'cancelled' ? { cancelled: true } : {}),
  };
}

function attendeesOf(value: unknown): { attendees?: readonly string[] } {
  if (!Array.isArray(value)) return {};
  const emails = value
    .map((entry) => (isRecord(entry) ? readString(entry.email).trim() : ''))
    .filter((email) => email.length > 0);
  return emails.length > 0 ? { attendees: emails } : {};
}

/**
 * The organizer half of a Google event, omitted entirely when Google named
 * nobody, so "absent" stays distinguishable from "named, but not the owner".
 */
function organizerOf(value: unknown): { organizer?: string; organizerIsSelf?: boolean } {
  if (!isRecord(value)) return {};
  const email = readString(value.email).trim();
  return {
    ...(email.length > 0 ? { organizer: email } : {}),
    ...(value.self === true ? { organizerIsSelf: true } : {}),
  };
}
