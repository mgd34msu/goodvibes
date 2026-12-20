import type { SessionRecord } from '@goodvibes/contracts';

/**
 * Walk full ancestor + descendant lineage for a session so multi-level forks (`A -> B -> C`)
 * and cousins all appear together in the branch switcher & BranchCompareDrawer.
 */
export function collectBranchLineage(
  activeSession: SessionRecord | undefined,
  allSessions: readonly SessionRecord[],
): SessionRecord[] {
  if (!activeSession) return [];
  const byId = new Map<string, SessionRecord>();
  for (const s of allSessions) byId.set(s.id, s);

  // Walk upward to root ancestor (cycle-safe)
  let root = activeSession;
  const visitedAncestors = new Set<string>([root.id]);
  while (root.parentSessionId && !visitedAncestors.has(root.parentSessionId)) {
    const parent = byId.get(root.parentSessionId);
    if (!parent) break;
    visitedAncestors.add(parent.id);
    root = parent;
  }

  // BFS downward from root to collect full family tree
  const childrenByParent = new Map<string, SessionRecord[]>();
  for (const s of allSessions) {
    if (!s.parentSessionId) continue;
    const list = childrenByParent.get(s.parentSessionId) ?? [];
    list.push(s);
    childrenByParent.set(s.parentSessionId, list);
  }

  const family: SessionRecord[] = [];
  const seen = new Set<string>();
  const queue: SessionRecord[] = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    family.push(current);
    for (const child of childrenByParent.get(current.id) ?? []) {
      if (!seen.has(child.id)) queue.push(child);
    }
  }
  return family.length > 1 ? family : [];
}
