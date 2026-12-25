/** What one running `claude` works on by itself: tasks it left in the background and wake-ups it has set. */
import type { SessionCronSummary } from '@anthropic-ai/claude-agent-sdk';
import { backgroundWorkLabel, type DriverBackgroundWork } from '@goodvibes/driver-core';
import { plainRecords } from './approval-guard.ts';

type Frame = Readonly<Record<string, unknown>>;

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

interface Task {
  /** With the label Claude can do something with. */
  readonly work: DriverBackgroundWork;
  readonly name: string;
}

export class ClaudeBackgroundWork {
  private readonly tasks = new Map<string, Task>();
  private wakeUps: readonly DriverBackgroundWork[] = [];
  /** Only the call tells a Monitor from a command. */
  private readonly monitorCalls = new Set<string>();

  constructor(private readonly onChange: () => void) {}

  get list(): readonly DriverBackgroundWork[] {
    return [...[...this.tasks.values()].map(({ work }) => work), ...this.wakeUps];
  }

  /** The same for the user, who has no use for Claude's ids. */
  get shown(): readonly DriverBackgroundWork[] {
    return [...[...this.tasks.values()].map(({ work, name }) => ({ ...work, label: name })), ...this.wakeUps];
  }

  noteCall(callId: string, name: string): void {
    if (name === 'Monitor') this.monitorCalls.add(callId);
  }

  noteWakeUps(crons: readonly SessionCronSummary[]): void {
    if (crons.length === 0 && this.wakeUps.length === 0) return;
    this.wakeUps = crons.map(({ id, schedule, recurring }) => ({
      id: `cron:${id}`,
      kind: recurring ? 'shell' : 'task',
      label: recurring ? `a repeating task (${schedule})` : 'a time at which it goes on by itself',
    }));
    this.onChange();
  }

  note(frame: Frame): void {
    const { subtype } = frame;
    const id = text(frame['task_id']);
    if (subtype === 'background_tasks_changed') {
      // The whole list: a report that was missed cannot leave a task behind.
      const listed = plainRecords(frame['tasks']).filter((task) => task['ambient'] !== true);
      const ids = new Set(listed.map((task) => task['task_id']));
      for (const known of this.tasks.keys()) if (!ids.has(known)) this.tasks.delete(known);
      for (const task of listed) this.add(text(task['task_id']), task, false);
      this.onChange();
    } else if (id === undefined) {
      return;
    } else if (subtype === 'task_started') {
      // The reply waits for one in the foreground. If it is moved later, it comes with the list.
      if (frame['is_backgrounded'] === false) return;
      this.add(id, frame, this.monitorCalls.delete(text(frame['tool_use_id']) ?? ''));
      this.onChange();
    } else if (subtype === 'task_notification' && this.tasks.delete(id)) {
      this.onChange();
    }
  }

  private add(id: string | undefined, task: Frame, isMonitor: boolean): void {
    if (id === undefined) return;
    const known = this.tasks.get(id)?.work.kind;
    const type = text(task['task_type']);
    const kind = isMonitor
      ? 'monitor'
      : known ?? (type === 'local_agent' ? 'subagent' : type === 'local_bash' ? 'shell' : 'task');
    const description = text(task['description']);
    if (known === kind && description === undefined) return;
    const fallback = kind === 'subagent' ? 'subagent' : 'background task';
    const forClaude = kind === 'subagent' ? ` (id ${id}; to go on with it, call SendMessage with '${id}')` : ` (id ${id})`;
    this.tasks.set(id, {
      work: { id, kind, label: backgroundWorkLabel(description, fallback, forClaude) },
      name: backgroundWorkLabel(description, fallback, ''),
    });
  }
}
