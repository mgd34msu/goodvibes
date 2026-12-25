/** A copy of Claude Code's task list, whose tools name only the task they change. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asPlainRecord, plainRecords } from './approval-guard.ts';
import { claudeTaskListDir, taskListOf } from './launch.ts';

interface ClaudeTask {
  readonly subject: string;
  readonly status: string;
}

/** By the task's id, in the order in which the tasks were created. */
export type ClaudeTasks = Map<string, ClaudeTask>;

type Fields = Readonly<Record<string, unknown>>;

const TASK_TOOLS: ReadonlySet<string> = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList']);
const TASK_FILE = /^\d+\.json$/u;
/** All that is said of a task a helper created. */
const CREATED = /^Task #(\S+) created successfully(?:: (.*))?$/mu;

export function isClaudeTaskTool(name: string): boolean {
  return TASK_TOOLS.has(name);
}

function idOf(value: unknown): string | undefined {
  return typeof value === 'number' || typeof value === 'string' ? String(value).trim() || undefined : undefined;
}

function wordOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function noteTask(tasks: ClaudeTasks, task: Fields): void {
  const id = idOf(task['id']);
  const subject = wordOf(task['subject']);
  if (id !== undefined && subject !== undefined) tasks.set(id, { subject, status: wordOf(task['status']) ?? 'pending' });
}

/** The list Claude Code has stored for a conversation. */
export function storedClaudeTasks(env: Readonly<Record<string, string>>, cwd: string, sessionId: string): ClaudeTasks {
  const tasks: ClaudeTasks = new Map();
  try {
    const dir = claudeTaskListDir(env, cwd, taskListOf(env, sessionId));
    const files = readdirSync(dir).filter((name) => TASK_FILE.test(name)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    for (const file of files) {
      const task = asPlainRecord(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (task && !asPlainRecord(task['metadata'])?.['_internal']) noteTask(tasks, task);
    }
  } catch {
    // The plan shows what could be read; Claude's next listing completes it.
  }
  return tasks;
}

function created(tasks: ClaudeTasks, call: Fields | null, result: unknown): boolean {
  const answered = asPlainRecord(asPlainRecord(result)?.['task']);
  const told = typeof result === 'string' ? CREATED.exec(result) : null;
  const id = idOf(answered?.['id']) ?? told?.[1];
  const subject = wordOf(answered?.['subject']) ?? wordOf(told?.[2]) ?? wordOf(call?.['subject']);
  if (id === undefined || subject === undefined) return false;
  tasks.set(id, { subject, status: 'pending' });
  return true;
}

function updated(tasks: ClaudeTasks, call: Fields | null, result: unknown): boolean {
  const id = idOf(call?.['taskId']);
  const before = id === undefined ? undefined : tasks.get(id);
  if (id === undefined || !before || asPlainRecord(result)?.['success'] === false) return false;
  const status = wordOf(call?.['status']) ?? before.status;
  if (status === 'deleted') return tasks.delete(id);
  // Also when the copy says so already: it may have been read from the files after this call.
  tasks.set(id, { subject: wordOf(call?.['subject']) ?? before.subject, status });
  return true;
}

function listed(tasks: ClaudeTasks, result: unknown): boolean {
  const list = asPlainRecord(result)?.['tasks'];
  if (!Array.isArray(list)) return false;
  tasks.clear();
  for (const task of plainRecords(list)) noteTask(tasks, task);
  return true;
}

/** Brings the copy up to date with a call that has succeeded; false when that says nothing about the list. */
export function noteTaskCall(tasks: ClaudeTasks, tool: string, input: unknown, result: unknown): boolean {
  const call = asPlainRecord(input);
  if (tool === 'TaskCreate') return created(tasks, call, result);
  if (tool === 'TaskUpdate') return updated(tasks, call, result);
  return tool === 'TaskList' && listed(tasks, result);
}
