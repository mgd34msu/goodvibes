/** The order of a contract's tasks: which has to be done before which. */
import type { ContractTaskRecord, ContractTaskStatus } from './types.ts';
import { comesAfterAlready, notDoneBefore } from './contract-messages.ts';

/** The tasks from `from` back to `to`, each one after the next. Undefined when `from` doesn't come after `to`. */
function wayBack(tasks: ReadonlyMap<string, ContractTaskRecord>, from: string, to: string): readonly ContractTaskRecord[] | undefined {
  const cameFrom = new Map<string, string | undefined>([[from, undefined]]);
  for (const id of cameFrom.keys()) {
    if (id === to) {
      const way: ContractTaskRecord[] = [];
      for (let at: string | undefined = id; at !== undefined; at = cameFrom.get(at)) {
        const task = tasks.get(at);
        if (task) way.unshift(task);
      }
      return way;
    }
    for (const before of tasks.get(id)?.dependsOn ?? []) if (!cameFrom.has(before)) cameFrom.set(before, id);
  }
  return undefined;
}

/**
 * Throws when a change would have a task wait for itself, or be completed before one it comes after.
 * @param dependsOn what the task comes after from now on, unless that stays as it is
 */
export function assertInOrder(
  all: readonly ContractTaskRecord[],
  taskId: string,
  dependsOn: readonly string[] | undefined,
  status: ContractTaskStatus | undefined,
): void {
  const tasks = new Map(all.map((task) => [task.id, task]));
  const task = tasks.get(taskId);
  if (!task) return;
  for (const id of dependsOn ?? []) {
    // What was stored before this was looked at can be taken apart one by one.
    const way = task.dependsOn.includes(id) ? undefined : wayBack(tasks, id, taskId);
    if (way) throw new Error(comesAfterAlready(way.map(({ title }) => title)));
  }
  if (status !== 'completed' || task.status === 'completed') return;
  const open = (dependsOn ?? task.dependsOn).flatMap((id) => tasks.get(id) ?? []).filter((one) => one.status !== 'completed' && one.status !== 'skipped');
  if (open.length > 0) throw new Error(notDoneBefore(task.title, open.map(({ title }) => title)));
}
