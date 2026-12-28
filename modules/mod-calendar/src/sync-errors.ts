import { firstChars, readableErrorBody } from '@goodvibes/contracts';
import { NoAnswerError, readBoundedTextStream, RedirectLoopError, wasNeverSent } from '@goodvibes/sandbox';

/** Why the events of another calendar did not come, in words for the person. */
export class CalendarSyncError extends Error {
  constructor(
    /** `refused`: only the person can change that. `unreachable`: it can work again at any moment. */
    readonly kind: 'refused' | 'unreachable' | 'other',
    message: string,
  ) {
    super(message);
  }
}

/** A sync ended because its calendar is not wanted here any more. Nothing is wrong with it. */
export class NotWantedError extends Error {}

function isUnreachable(err: unknown): boolean {
  // `fetch` tells every trouble with the connection as a TypeError.
  return err instanceof NoAnswerError || err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError');
}

/** `message` stands for that of the error where it can hold something that must not be shown. */
export function asSyncError(err: unknown, message = err instanceof Error ? err.message : String(err)): CalendarSyncError {
  if (err instanceof CalendarSyncError) return new CalendarSyncError(err.kind, message);
  return new CalendarSyncError(isUnreachable(err) ? 'unreachable' : 'other', message);
}

const CHANGING_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** What an error of a request says. A change whose answer never came can have been made all the same. */
export function whyRequestFailed(err: unknown, method = 'GET'): string {
  const said = err instanceof Error ? err.message : String(err);
  return CHANGING_METHODS.has(method) && isUnreachable(err) && !wasNeverSent(err) ? withDoubt(said) : said;
}

const withDoubt = (said: string): string =>
  `${said.replace(/\.$/, '')}. The change can have been made there all the same. Sync the calendar to see it.`;

export const SWITCHED_OFF = 'The calendar was switched off in GoodVibes meanwhile, or GoodVibes stopped.';

/** What came is stored. What did not is not taken away here, for it can still be there. */
export function partlySynced(who: string): CalendarSyncError {
  return new CalendarSyncError('other', `${who} gave only a part of the events of this calendar.`);
}

/** What the person can do about a calendar of an account that is not there. A new sign-in would not bring it back. */
export const CALENDAR_IS_GONE = 'It was deleted there, or is not shared with this account any more. Turn it off in the list of its calendars.';

/**
 * What the status of an answer means for a sync. `whatNow` says what the person can do when it is a refusal, and
 * `whenGone` when the calendar does not exist.
 */
export function refusedSync(who: string, status: number, whatNow: string, whenGone = whatNow): CalendarSyncError {
  if (status === 401 || status === 403) return new CalendarSyncError('refused', `${who} does not accept the sign-in (HTTP ${status}). ${whatNow}`);
  if (status === 404 || status === 410) return new CalendarSyncError('refused', `${who} says that this calendar does not exist (HTTP ${status}). ${whenGone}`);
  return answeredWithError(who, status);
}

function answeredWithError(who: string, status: number): CalendarSyncError {
  if (status === 429) return new CalendarSyncError('other', `${who} asks to wait because of too many requests (HTTP 429).`);
  return new CalendarSyncError('other', `${who} answered with an error (HTTP ${status}).`);
}

const MAX_ERROR_BYTES = 64 * 1024;
export const MAX_ADDRESS_CHARS = 300;

/** Why one event was not changed there. `isRead`: it was only asked for, to be changed next. */
export async function refusedChange(who: string, resp: Response, isRead = false): Promise<CalendarSyncError> {
  const { status } = resp;
  const { text } = await readBoundedTextStream(resp, MAX_ERROR_BYTES).catch(() => ({ text: '' }));
  const reason = readableErrorBody(text)?.replace(/\s+/g, ' ');
  if (status === 401) return refusedSync(who, status, 'Sign in to this calendar again.');
  if (status === 404 || status === 410) return new CalendarSyncError('other', `${who} does not have this event any more (HTTP ${status}). Sync the calendar.`);
  if (status === 412) return new CalendarSyncError('other', 'The event was changed there meanwhile, so nothing was done (HTTP 412). Sync the calendar and try again.');
  if (status === 429 || (status >= 500 && isRead)) return answeredWithError(who, status);
  if (status >= 500) return new CalendarSyncError('other', withDoubt(answeredWithError(who, status).message));
  return new CalendarSyncError('refused', `${who} ${isRead ? 'did not give this event' : 'refused the change'} (HTTP ${status})${reason ? `: ${reason}` : '.'}`);
}

/** Why the address that the server of a feed sends to was not read. It can be a secret like the first one, so no more than its host is said. */
export function notReadThere(err: unknown): CalendarSyncError {
  const who = 'The server of this feed sends to another address';
  if (err instanceof NoAnswerError) return new CalendarSyncError('unreachable', `${who}, and that one can't be read now. ${err.message}`);
  const why = err instanceof RedirectLoopError
    ? 'and from there it never gets to a calendar.'
    : 'which is not read: from the internet a feed can only lead to another address there, over an encrypted connection.';
  return new CalendarSyncError('refused', `${who}, ${why} Look for the new address where you got this one.`);
}

/** An answer that sends to another address is not followed: the sign-in would go there too. With `from` it says to which one. */
export function movedAway(who: string, resp: Response, whatNow: string, from?: URL): CalendarSyncError {
  const location = resp.headers.get('location');
  const to = from && location && URL.canParse(location, from.href) ? new URL(location, from.href) : undefined;
  return new CalendarSyncError('refused', `${who} sends to another address (HTTP ${resp.status})${to ? `: ${firstChars(to.origin + to.pathname, MAX_ADDRESS_CHARS)}` : ''}. ${whatNow}`);
}
