import type { Database } from 'bun:sqlite';
import {
  AutonomyLevelSchema,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  ReasoningEffortSchema,
  type SessionEvent,
  type SessionRecord,
} from '@goodvibes/contracts';

const OWN = "(SELECT value_json FROM settings WHERE key = 'session.overrides.' || sessions.id) AS overrides_json";

/** Sessions together with what was chosen for each of them alone. */
export const SELECT_SESSIONS = `SELECT *, ${OWN} FROM sessions`;

/** The levels a session has of its own. The general ones count where one is missing. */
export type OwnLevels = Pick<SessionRecord, 'autonomyLevel' | 'reasoningEffort'>;

export function ownLevelsIn(overrides: {
  readonly autonomyLevel?: unknown;
  readonly permissionMode?: unknown;
  readonly reasoningEffort?: unknown;
} | null | undefined): OwnLevels {
  const mode = PermissionModeSchema.safeParse(overrides?.permissionMode).data;
  const autonomyLevel = AutonomyLevelSchema.safeParse(overrides?.autonomyLevel).data ?? (mode && permissionModeToAutonomyLevel(mode));
  const reasoningEffort = ReasoningEffortSchema.safeParse(overrides?.reasoningEffort).data;
  return { ...(autonomyLevel ? { autonomyLevel } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) };
}

export const ownLevelsOf = (overridesJson: string | null | undefined): OwnLevels =>
  (overridesJson ? ownLevelsIn(JSON.parse(overridesJson) as Parameters<typeof ownLevelsIn>[0]) : {});

export const hasSameLevels = (a: OwnLevels, b: OwnLevels): boolean =>
  a.autonomyLevel === b.autonomyLevel && a.reasoningEffort === b.reasoningEffort;

/** An event about a session with the levels that one has now, whatever its writer had read before, or got from another machine. */
export function withOwnLevels(db: Database, event: SessionEvent): SessionEvent {
  if (event.type !== 'session.created' && event.type !== 'session.updated') return event;
  const { autonomyLevel: _level, reasoningEffort: _effort, ...session } = event.session;
  const row = db.query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?').get(`session.overrides.${session.id}`);
  return { ...event, session: { ...session, ...ownLevelsOf(row?.value_json) } };
}
