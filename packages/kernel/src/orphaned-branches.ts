import type { Database } from 'bun:sqlite';

/**
 * A branch of a deleted conversation that is still there and stands on its own since then. The log knows
 * where it came from. The one `title` was named after comes first, then the oldest.
 */
export function branchLeftOf(db: Database, deletedId: string, projectId: string, title: string): string | undefined {
  return db.query<{ id: string }, [string, string, string]>(`
    SELECT s.id FROM sessions s
    WHERE s.project_id = ?2 AND s.parent_session_id IS NULL AND s.is_agent IS NULL AND (
      SELECT json_extract(e.payload_json, '$.session.parentSessionId') FROM events e
      WHERE e.session_id = s.id AND e.type IN ('session.created', 'session.updated') ORDER BY e.seq LIMIT 1
    ) = ?1
    ORDER BY instr(?3, s.title) = 1 DESC, s.created_at, s.rowid LIMIT 1
  `).get(deletedId, projectId, title)?.id;
}

/**
 * Branches were made below conversations that had been deleted, and no list of branches showed them.
 * Each goes to the branch it was made from, or else to the oldest one with the same lost parent.
 */
export function rejoinLostBranches(db: Database): void {
  const setParent = db.query<unknown, [string | null, string]>('UPDATE sessions SET parent_session_id = ? WHERE id = ?');
  const lost = db.query<{ id: string; parent_id: string; project_id: string; title: string; is_agent: number | null }, []>(`
    SELECT s.id, s.parent_session_id AS parent_id, s.project_id, s.title, s.is_agent FROM sessions s
    WHERE s.parent_session_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = s.parent_session_id)
    ORDER BY s.created_at, s.rowid
  `).all();
  const oldest = new Map<string, string>();
  for (const { id, parent_id: parentId, project_id: projectId, title, is_agent: isAgent } of lost) {
    const parent = isAgent ? undefined : branchLeftOf(db, parentId, projectId, title) ?? oldest.get(parentId);
    setParent.run(parent ?? null, id);
    if (!parent && !isAgent) oldest.set(parentId, id);
  }
}
