/** What can start a workflow by itself, for the question before one is deleted. Modules that are turned off keep theirs. */
import type { Database } from 'bun:sqlite';
import type { WorkflowStarter } from '@goodvibes/mod-workflows';

const STARTERS = [
  { kind: 'schedule', table: 'mod_schedules', columns: 'name, prompt AS text' },
  { kind: 'trigger', table: 'mod_triggers', columns: "name, action_prompt || ' ' || COALESCE(grant_approved_action_json, '') AS text" },
  { kind: 'hook', table: 'mod_hooks', columns: "name, COALESCE(command, '') || ' ' || message AS text" },
] as const;

export function workflowStarters(db: Database): readonly WorkflowStarter[] {
  const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name));
  return STARTERS.filter(({ table }) => tables.has(table)).flatMap(({ kind, table, columns }) =>
    db.query<{ name: string; text: string }, []>(`SELECT ${columns} FROM ${table} ORDER BY name`).all().map((row) => ({ kind, ...row })));
}
