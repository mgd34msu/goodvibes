/** What a chat waits for, in words, and going on with it at once. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import type { ProgramRpcCall } from './program-models.ts';
import type { SessionSuspensionSummary } from './state-reducer.ts';

/** Any name wakes a wait that names none. */
const GO_ON = 'go-on';

/** The whole of it, as the apps say it. */
export function waitText({ reason, signalName, wakeAt }: Partial<SessionSuspensionSummary>): string {
  const what = reason?.trim().replace(/\.$/, '');
  return [
    what ? `This chat waits: ${what}.` : 'This chat waits.',
    ...(signalName ? [`It goes on with the signal "${signalName}".`] : []),
    ...(wakeAt ? [`It goes on by itself at ${new Date(wakeAt).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' })}.`] : []),
  ].join(' ');
}

/** Lets a chat go on without what it waits for, and gives what came of it. */
export async function goOnNow(call: ProgramRpcCall, sessionId: string, wait: SessionSuspensionSummary | undefined): Promise<string> {
  const { resumed } = await call('session.signal', { sessionId, signalName: wait?.signalName ?? GO_ON, payload: {} }) as { readonly resumed: boolean };
  return resumed ? 'The chat goes on.' : 'The chat has gone on already.';
}
