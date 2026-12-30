/** Chats that were forked from one another: which ones belong together, and what two of them say differently. */
import type { MessageRecord, SessionRecord } from '@goodvibes/contracts';
import { shownMessage, whoWrote } from '@goodvibes/contracts/message-files';
import { computeLineDiff, type LineDiffResult } from './line-diff.ts';

/**
 * Walk full ancestor + descendant lineage for a session so multi-level forks (`A -> B -> C`)
 * and cousins all appear together where one of them is chosen. Empty when a chat has no branches.
 * The assistant's agents are no branches of its chat: every look at something is one.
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
    if (!parent || (parent.assistant && root.agent)) break;
    visitedAncestors.add(parent.id);
    root = parent;
  }

  // BFS downward from root to collect full family tree
  const childrenByParent = new Map<string, SessionRecord[]>();
  for (const s of allSessions) {
    if (!s.parentSessionId || (s.agent && byId.get(s.parentSessionId)?.assistant)) continue;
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

const textOf = (messages: readonly MessageRecord[]): string => messages.map((m) => `${whoWrote(m)}: ${shownMessage(m)}`).join('\n\n');

/** All that is said in two chats, line by line. */
export const compareChats = (left: readonly MessageRecord[], right: readonly MessageRecord[]): LineDiffResult => computeLineDiff(textOf(left), textOf(right));
