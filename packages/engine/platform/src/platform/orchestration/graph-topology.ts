import type { Workstream } from './types.js';

/**
 * The part of a work item the dependency walk reads. A Workstream satisfies
 * it, and so does a contract plan's unit or group list, so the plan validator
 * tests its graphs with the same cycle check the engine uses.
 */
export interface GraphNode {
  readonly id: string;
  readonly title: string;
  readonly dependsOn: readonly string[];
  readonly attemptSourceId?: string | undefined;
}

/** A dependency graph: anything with a list of nodes. */
export interface DependencyGraph<N extends GraphNode = GraphNode> {
  readonly items: readonly N[];
}

export function edgeTargets<N extends GraphNode>(workstream: DependencyGraph<N>, item: N): N[] {
  const out: N[] = [];
  for (const depId of item.dependsOn) {
    const dep = workstream.items.find((i) => i.id === depId);
    if (dep) out.push(dep);
    else for (const sibling of workstream.items.filter((i) => i.attemptSourceId === depId)) out.push(sibling);
  }
  return out;
}

/**
 * Deepest-remaining-path depth per item: the longest chain of transitive
 * DEPENDENTS below it. Claiming deepest-first keeps the critical path moving.
 */
export function remainingDepths(workstream: Workstream): Map<string, number> {
  const dependents = new Map<string, string[]>();
  for (const item of workstream.items) {
    for (const dep of edgeTargets(workstream, item)) {
      const list = dependents.get(dep.id) ?? [];
      list.push(item.id);
      dependents.set(dep.id, list);
    }
  }
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const memo = depths.get(id);
    if (memo !== undefined) return memo;
    if (visiting.has(id)) return 0; // cycle guard, cycles surface elsewhere
    visiting.add(id);
    const below = (dependents.get(id) ?? []).map((childId) => 1 + depthOf(childId));
    visiting.delete(id);
    const depth = below.length > 0 ? Math.max(...below) : 0;
    depths.set(id, depth);
    return depth;
  };
  for (const item of workstream.items) depthOf(item.id);
  return depths;
}
