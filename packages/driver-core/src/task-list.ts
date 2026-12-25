import type { DriverTurnCallbacks } from './index.ts';

interface TaskListItem {
  readonly text: string;
  readonly status: 'pending' | 'in_progress' | 'done';
}

const STATUS: Readonly<Record<string, TaskListItem['status']>> = {
  completed: 'done',
  in_progress: 'in_progress',
  inProgress: 'in_progress',
};

/** A program's own list of steps, whatever it calls their text; steps it gave up are left out. */
export function readTaskList(entries: unknown): readonly TaskListItem[] | undefined {
  if (!Array.isArray(entries)) return undefined;
  return entries.flatMap((entry): TaskListItem[] => {
    if (entry === null || typeof entry !== 'object') return [];
    const item = entry as Readonly<Record<string, unknown>>;
    const text = [item['content'], item['text'], item['step'], item['subject']]
      .find((v): v is string => typeof v === 'string' && v.trim() !== '');
    if (!text || item['status'] === 'cancelled') return [];
    return [{ text: text.replace(/\s+/g, ' ').trim(), status: STATUS[String(item['status'])] ?? 'pending' }];
  });
}

/** Shows a program's list as GoodVibes shows its own plan. One `callId` is one list, however often it changes. */
export function showTaskList(
  callbacks: DriverTurnCallbacks,
  callId: string,
  items: readonly TaskListItem[],
): void {
  if (items.length === 0) return;
  const now = Date.now();
  const mark = { done: 'x', in_progress: '~', pending: ' ' } as const;
  callbacks.onToolCall({ callId, toolName: 'todo', label: 'Updating the plan', status: 'done', startedAt: now, finishedAt: now });
  void callbacks.onToolResult(
    callId,
    'done',
    `${items.filter((item) => item.status === 'done').length} of ${items.length} done`,
    undefined,
    { kind: 'text', text: items.map((item, i) => `[${mark[item.status]}] ${i + 1}: ${item.text}`).join('\n') },
  );
}
