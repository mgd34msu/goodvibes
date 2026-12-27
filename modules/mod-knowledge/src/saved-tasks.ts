/** Tasks that agents saved here before they could use the board. They are moved onto it once. */
import type { Database } from 'bun:sqlite';
import type { BoardColumn } from '@goodvibes/contracts/board';

export interface SavedTask {
  /** Without one it belongs to no project that is known. */
  readonly projectId?: string | undefined;
  readonly title: string;
  readonly description: string;
  readonly column: BoardColumn;
  /** It was written in a chat that is led by messages from a channel. */
  readonly isFromOutside: boolean;
}

interface TaskRow {
  readonly space_id: string;
  readonly work_plan_id: string;
  readonly task_id: string;
  readonly status: string | null;
  readonly written_by: string | null;
  readonly task_json: string;
}

/** The columns for the words that agents used. What isn't here is still to do, and the word stands in the text. */
const WORDS: ReadonlyArray<readonly [BoardColumn, readonly string[]]> = [
  ['ready', ['', 'ready', 'todo', 'to do', 'pending', 'open', 'new', 'planned', 'queued', 'not started']],
  ['in_progress', ['in progress', 'inprogress', 'doing', 'active', 'started', 'running', 'working', 'ongoing', 'wip']],
  ['review', ['review', 'in review', 'reviewing']],
  ['done', ['done', 'completed', 'complete', 'finished', 'closed']],
  ['blocked', ['blocked', 'waiting', 'on hold']],
  ['backlog', ['backlog', 'later']],
];
const COLUMN_OF: ReadonlyMap<string, BoardColumn> = new Map(WORDS.flatMap(([column, words]) => words.map((word): [string, BoardColumn] => [word, column])));
/** Nothing is to be done for these either, but they were not done. */
const DROPPED = new Set(['cancelled', 'canceled', 'archived', 'skipped']);
const TITLES = ['title', 'name', 'subject', 'summary', 'task', 'text', 'content'];
const DESCRIPTIONS = ['description', 'details', 'body', 'notes'];

function fieldsOf(json: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // What can't be read is kept as it is
  }
  return { content: json };
}

const written = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

function savedTask(row: TaskRow, isProject: (id: string) => boolean): SavedTask {
  const fields = fieldsOf(row.task_json);
  const firstText = (names: readonly string[]): string | undefined => names.find((name) => {
    const value = fields[name];
    return typeof value === 'string' && value.trim() !== '';
  });
  const titleField = firstText(TITLES);
  const descriptionField = firstText(DESCRIPTIONS);
  const ownStatus = fields['status'];
  const status = row.status ?? (typeof ownStatus === 'string' ? ownStatus : '');
  const word = status.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  const column = COLUMN_OF.get(word) ?? (DROPPED.has(word) ? 'done' : undefined);
  const inProject = row.space_id.replace(/^project:/, '');
  const projectId = isProject(inProject) ? inProject : undefined;
  const others = Object.entries(fields).filter(([name, value]) =>
    name !== titleField && name !== descriptionField && value !== null && !(name === 'status' && value === status));
  const description = [
    ...(descriptionField ? [written(fields[descriptionField])] : []),
    [
      ...(COLUMN_OF.has(word) ? [] : [`status: ${status}`]),
      ...others.map(([name, value]) => `${name}: ${written(value)}`),
      ...(projectId || row.space_id === 'default' ? [] : [`space: ${row.space_id}`]),
      `plan: ${row.work_plan_id}, task: ${row.task_id}`,
    ].join('\n'),
  ].join('\n\n');
  return {
    projectId,
    title: titleField ? written(fields[titleField]) : row.task_id,
    description,
    column: column ?? 'ready',
    isFromOutside: row.written_by !== null && row.written_by !== 'owner',
  };
}

/** Hands every saved task over, in its order, and forgets it. When `put` throws, all stay. */
export function moveSavedTasks(db: Database, isProject: (id: string) => boolean, put: (tasks: readonly SavedTask[]) => void): void {
  if (!db.query('SELECT 1 FROM mod_knowledge_work_plan_tasks LIMIT 1').get()) return;
  db.transaction(() => {
    const rows = db.query<TaskRow, []>(`
      SELECT space_id, work_plan_id, task_id, status, written_by, task_json FROM mod_knowledge_work_plan_tasks
      WHERE task_json IS NOT NULL ORDER BY space_id, work_plan_id, COALESCE(sort_order, 1e9), revision
    `).all();
    put(rows.map((row) => savedTask(row, isProject)));
    db.query('DELETE FROM mod_knowledge_work_plan_tasks').run();
    db.query('DELETE FROM mod_knowledge_work_plan_meta').run();
  })();
}
