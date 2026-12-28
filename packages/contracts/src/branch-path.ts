/** The way through a chat with branches to one of its messages. */
import type { MessageRecord } from './core-records.ts';

/** Which message comes right before each. `placed` are the messages of all branches in the order they were stored. */
export function messagesBefore(
  placed: readonly { readonly message: Pick<MessageRecord, 'id'>; readonly parentId?: string | undefined; readonly branchId?: string | undefined }[],
): ReadonlyMap<string, string> {
  const ids = new Set(placed.map(({ message }) => message.id));
  const before = new Map<string, string>();
  let last: string | undefined;
  for (const { message: { id }, parentId, branchId } of placed) {
    // A chat from before there were branches is one row of messages that don't name the one before.
    const parent = parentId ?? (branchId ? undefined : last);
    if (parent !== undefined && ids.has(parent)) before.set(id, parent);
    if (!branchId) last = id;
  }
  return before;
}

/** The IDs from the first message to this one. */
export function pathTo(end: string, before: ReadonlyMap<string, string>): string[] {
  const path = new Set<string>();
  for (let id: string | undefined = end; id !== undefined && !path.has(id); id = before.get(id)) path.add(id);
  return [...path].reverse();
}
