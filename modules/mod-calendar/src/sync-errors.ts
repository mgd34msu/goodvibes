import { NoAnswerError, wasNeverSent } from '@goodvibes/sandbox';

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
  if (!CHANGING_METHODS.has(method) || !isUnreachable(err) || wasNeverSent(err)) return said;
  return `${said.replace(/\.$/, '')}. The change can have been made there all the same. Sync the calendar to see it.`;
}

/** What came is stored. What did not is not taken away here, for it can still be there. */
export function partlySynced(who: string): CalendarSyncError {
  return new CalendarSyncError('other', `${who} gave only a part of the events of this calendar.`);
}

/** What the status of an answer means for a sync. `whatNow` says what the person can do when it is a refusal. */
export function refusedSync(who: string, status: number, whatNow: string): CalendarSyncError {
  if (status === 401 || status === 403) return new CalendarSyncError('refused', `${who} does not accept the sign-in (HTTP ${status}). ${whatNow}`);
  if (status === 404 || status === 410) return new CalendarSyncError('refused', `${who} says that this calendar does not exist (HTTP ${status}). ${whatNow}`);
  if (status === 429) return new CalendarSyncError('other', `${who} asks to wait because of too many requests (HTTP 429).`);
  return new CalendarSyncError('other', `${who} answered with an error (HTTP ${status}).`);
}
