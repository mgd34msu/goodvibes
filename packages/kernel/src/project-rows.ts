import type { ProjectRecord } from '@goodvibes/contracts';

export interface ProjectRow {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly default_branch: string | null;
  readonly assistant: number | null;
  readonly created_at: number;
  readonly updated_at: number;
}

/** With the folder of the assistant, which is marked. */
export const SELECT_ALL_PROJECTS = 'SELECT * FROM projects ORDER BY updated_at DESC';

export const rowToProject = (r: ProjectRow): ProjectRecord => ({
  id: r.id,
  name: r.name,
  path: r.path,
  ...(r.default_branch ? { defaultBranch: r.default_branch } : {}),
  ...(r.assistant ? { assistant: true } : {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
