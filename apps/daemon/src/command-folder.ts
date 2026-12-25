import { PermissionModeSchema } from '@goodvibes/contracts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { PolicyGate } from '@goodvibes/policy';
import { sessionFolder } from '@goodvibes/sandbox';

interface Sessions {
  readonly engine: Pick<SessionEngine, 'getSessionOverrides'>;
  readonly sink: Pick<EventSink, 'getSetting'>;
  readonly policy: Pick<PolicyGate, 'clampPermissionMode'>;
}

/** Whether a session may only read: at Off, and when somebody other than the user writes in it. */
export function isReadOnlySession({ engine, sink, policy }: Sessions, sessionId?: string): boolean {
  const overrides = sessionId ? engine.getSessionOverrides(sessionId) : undefined;
  if (overrides?.turnInputParty?.party === 'other') return true;
  const mode = PermissionModeSchema.safeParse(overrides?.permissionMode ?? sink.getSetting<unknown>('permissions.mode', 'jev-decides'));
  return !mode.success || policy.clampPermissionMode(mode.data) === 'plan';
}

/**
 * What the commands the user set up or types get as `/tmp`, see `sessionFolder`. Those that belong to no session have one
 * folder together until the next start. Undefined where nothing may be written.
 */
export function commandFolder(sessions: Sessions & { readonly dataDir: string }, sessionId?: string): string | undefined {
  return isReadOnlySession(sessions, sessionId) ? undefined : sessionFolder(sessionId ?? 'no-session', sessions.dataDir);
}
