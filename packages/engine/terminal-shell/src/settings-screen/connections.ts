/**
 * settings-screen/connections.ts, mail and calendar connection probe rows for
 * the terminal settings screen.
 */
import { reasonOf } from '../places/place-host.js';
import { asSentence } from '../renderer/settings-context.js';
import { connectionLabel, type ConnectionRow } from './help.js';

/** The setup steps each daemon answer implies for "Mail and calendar", in this screen's own words. */
const CONNECTION_STEPS: Readonly<Record<string, readonly string[]>> = {
  EMAIL_NOT_CONFIGURED: ['Set the mail server and your address in Channels & Mail (this screen), then store the password in Permissions and safety, Secrets.'],
  EMAIL_CREDENTIALS_MISSING: ['Store the mail password in Permissions and safety, Secrets: the daemon keeps it, so it works with this program closed.'],
  CALENDAR_NOT_CONFIGURED: ['Set the calendar address and user in Channels & Mail (this screen), then store the password in Permissions and safety, Secrets.'],
};

export const CONNECTION_METHODS = { mail: 'email.inbox.list', calendar: 'calendar.events.list' } as const;

export const CHECKING_CONNECTIONS: readonly ConnectionRow[] = (['mail', 'calendar'] as const).map((surface) => ({
  surface,
  state: 'checking' as const,
  detail: `Asking the daemon whether ${connectionLabel(surface).toLowerCase()} answers…`,
  nextActions: [],
}));

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const direct = (error as { readonly code?: unknown }).code;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const body = (error as { readonly body?: unknown }).body;
  const nested = typeof body === 'object' && body !== null ? (body as { readonly code?: unknown }).code : undefined;
  return typeof nested === 'string' && nested.length > 0 ? nested : null;
}

/** A probe's answer as a row: only an answer counts as ready. */
export function connectionRow(surface: ConnectionRow['surface'], error: unknown): ConnectionRow {
  const label = connectionLabel(surface);
  if (error === null) return { surface, state: 'ready', detail: `${label} is connected: the daemon reached the server and returned a result.`, nextActions: [] };
  const code = errorCode(error);
  const words = reasonOf(error);
  if (code !== null && code.endsWith('_CREDENTIALS_UNREADABLE')) {
    return { surface, state: 'unreadable', detail: asSentence(words), nextActions: ['Make the secret store readable on the daemon\'s computer (its key file must be the one the store was written with); nothing needs to be given again.'] };
  }
  const steps = code !== null && Object.hasOwn(CONNECTION_STEPS, code) ? CONNECTION_STEPS[code] : undefined;
  if (steps) return { surface, state: 'needs-setup', detail: asSentence(`${label} is not set up yet: ${words}`), nextActions: steps };
  if (code === 'METHOD_NOT_FOUND' || code === 'NOT_INVOKABLE') {
    return { surface, state: 'unreachable', detail: `This build's daemon does not serve ${surface} (${code}).`, nextActions: [`Update to a build whose daemon serves ${surface}.`] };
  }
  return { surface, state: 'unreachable', detail: asSentence(`${label} could not be checked: ${words}`), nextActions: ['Check that the daemon is running: System, Health.'] };
}
