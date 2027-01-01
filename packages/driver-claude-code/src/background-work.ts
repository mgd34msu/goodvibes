/**
 * What one running `claude` works on by itself: tasks it left in the background and wake-ups it has set.
 * Their end makes it write a reply nobody asked for, and is the reason that reply is shown with.
 */
import type { SessionCronSummary } from '@anthropic-ai/claude-agent-sdk';
import { ownTurnName, type OwnTurnCause, type OwnTurnKind } from '@goodvibes/contracts';
import { backgroundWorkLabel, type DriverBackgroundWork } from '@goodvibes/driver-core';
import { asPlainRecord, plainRecords } from './approval-guard.ts';

type Frame = Readonly<Record<string, unknown>>;

const MAX_KNOWN_TASKS = 64;
/** Claude Code does not keep to the second of a wake-up. */
const WAKE_UP_SPREAD_MS = 120_000;
const WAKE_UP_LABEL = 'a time at which it goes on by itself';
const WAKE_UP = 'wake-up';

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

interface Task {
  /** With the label Claude can do something with. */
  readonly work: DriverBackgroundWork;
  readonly name: string;
}

/** A task as it is needed once it has ended; the list of what runs can be without it by then. */
interface KnownTask {
  readonly kind: DriverBackgroundWork['kind'];
  readonly description: string | undefined;
  readonly callId: string | undefined;
  /** Started by a helper, which hears of its end instead of Claude. */
  readonly isHelpers: boolean;
  readonly hasEnded: boolean;
}

const CAUSE_KINDS: Record<DriverBackgroundWork['kind'], OwnTurnKind> = {
  shell: 'command',
  monitor: 'monitor',
  subagent: 'helper',
  task: 'task',
};

export class ClaudeBackgroundWork {
  private readonly tasks = new Map<string, Task>();
  private readonly known = new Map<string, KnownTask>();
  private crons: readonly DriverBackgroundWork[] = [];
  /** Claude keeps one of these for a conversation. */
  private wakeUp: { readonly at: number; readonly why: string | undefined } | undefined;
  /** Only the call tells a Monitor from a command, and why there will be a wake-up. */
  private readonly monitorCalls = new Set<string>();
  private wakeUpReason: string | undefined;
  /** What has ended without Claude having read of it, as far as can be seen from here. */
  private ended: OwnTurnCause[] = [];
  /** Tasks GoodVibes ends together with the reply that has started them. */
  private readonly stopped = new Set<string>();
  /** One of those has ended, and Claude may go on because of it. */
  private hasStoppedNews = false;

  constructor(private readonly onChange: () => void) {}

  get list(): readonly DriverBackgroundWork[] {
    return [...[...this.tasks.values()].map(({ work }) => work), ...this.wakeUps];
  }

  /**
   * The same for the user, who has no use for Claude's ids. `textOf` says what a command was started with; without an answer
   * it is what Claude calls it, which is the command itself as long as it has given it no name.
   */
  shown(textOf: (taskId: string, callId: string | undefined) => string | undefined): readonly DriverBackgroundWork[] {
    return [
      ...[...this.tasks.values()].map(({ work, name }) => ({
        ...work,
        label: name,
        ...(work.kind === 'shell' ? { command: textOf(work.id, this.known.get(work.id)?.callId) ?? name } : {}),
      })),
      ...this.wakeUps,
    ];
  }

  /** What the user knows these by. */
  names(work: readonly DriverBackgroundWork[]): readonly string[] {
    return work.map(({ id, label }) => this.tasks.get(id)?.name ?? label);
  }

  /** The ids of what goes on beside a reply that begins now. A time that has come is over with it. */
  get ahead(): ReadonlySet<string> {
    return new Set(this.list.flatMap(({ id }) => (id === WAKE_UP && this.isWakeUpDue ? [] : [id])));
  }

  private get wakeUps(): readonly DriverBackgroundWork[] {
    const isAhead = this.wakeUp !== undefined && Date.now() < this.wakeUp.at + WAKE_UP_SPREAD_MS;
    return isAhead && !this.crons.some(({ kind }) => kind === 'task')
      ? [...this.crons, { id: WAKE_UP, kind: 'task', label: WAKE_UP_LABEL }]
      : this.crons;
  }

  noteCrons(crons: readonly SessionCronSummary[]): void {
    if (crons.length === 0 && this.crons.length === 0) return;
    this.crons = crons.map(({ id, schedule, recurring }) => ({
      id: `cron:${id}`,
      kind: recurring ? 'shell' : 'task',
      label: recurring ? `a repeating task (${schedule})` : WAKE_UP_LABEL,
    }));
    this.onChange();
  }

  /** Takes note of what Claude sends. True when it now goes on because of a helper. */
  note(frame: Frame): boolean {
    if (frame['type'] === 'system') return this.noteTask(frame);
    const content = asPlainRecord(frame['message'])?.['content'];
    if (frame['type'] === 'assistant') {
      for (const block of plainRecords(content)) if (block['type'] === 'tool_use') this.noteCall(block);
    } else if (frame['type'] === 'user') {
      this.noteResult(asPlainRecord(frame['tool_use_result']));
      // Together with the result of a call Claude reads of everything that has ended.
      if (!frame['parent_tool_use_id'] && plainRecords(content).some((block) => block['type'] === 'tool_result')) {
        this.ended = [];
        this.hasStoppedNews = false;
      }
    }
    return false;
  }

  /** What has ended since Claude last heard of such things. */
  takeEnded(): readonly OwnTurnCause[] {
    return this.ended.splice(0);
  }

  putBack(causes: readonly OwnTurnCause[]): void {
    this.ended.unshift(...causes);
  }

  /** A time at which Claude goes on by itself is none: only the end of Claude takes it back. */
  isTask(id: string): boolean {
    return this.tasks.has(id);
  }

  /** These tasks are about to be ended with their reply, which is no news for anybody. */
  noteStopped(ids: readonly string[]): void {
    for (const id of ids) {
      this.stopped.add(id);
      this.tasks.delete(id);
    }
    this.onChange();
  }

  hasEnded(id: string): boolean {
    return this.known.get(id)?.hasEnded === true;
  }

  /** Claude has a message of the user, and with it all that was to tell. */
  noteAsked(): void {
    this.hasStoppedNews = false;
  }

  /** Whether the reply Claude begins now can only be about tasks that were ended with their reply. */
  isAboutStopped(): boolean {
    const isOnly = this.hasStoppedNews && this.ended.length === 0 && !this.isWakeUpDue && this.monitors.length === 0;
    this.hasStoppedNews = false;
    return isOnly;
  }

  private get isWakeUpDue(): boolean {
    return this.wakeUp !== undefined && Date.now() >= this.wakeUp.at - WAKE_UP_SPREAD_MS;
  }

  private get monitors(): readonly Task[] {
    return [...this.tasks.values()].filter(({ work }) => work.kind === 'monitor');
  }

  /** Why Claude has begun a reply although nothing has ended. */
  otherCause(): OwnTurnCause {
    const { wakeUp, isWakeUpDue, monitors } = this;
    if (wakeUp && isWakeUpDue) {
      this.wakeUp = undefined;
      return { kind: 'program', result: 'unknown', ...ownTurnName(wakeUp.why) };
    }
    if (monitors.length === 0) return { kind: 'program', result: 'unknown' };
    return { kind: 'monitor', result: 'update', ...(monitors.length === 1 ? ownTurnName(monitors[0]!.name) : {}) };
  }

  private noteCall({ id, name, input }: Frame): void {
    if (name === 'Monitor' && typeof id === 'string') this.monitorCalls.add(id);
    if (name === 'ScheduleWakeup') this.wakeUpReason = text(asPlainRecord(input)?.['reason']);
  }

  private noteResult(result: Frame | null): void {
    const at = result?.['scheduledFor'];
    if (typeof at !== 'number' || typeof result?.['clampedDelaySeconds'] !== 'number') return;
    this.wakeUp = at > 0 && result['stopped'] !== true ? { at, why: this.wakeUpReason } : undefined;
    this.onChange();
  }

  private noteTask(frame: Frame): boolean {
    const { subtype } = frame;
    const id = text(frame['task_id']);
    if (subtype === 'background_tasks_changed') {
      // The whole list: a report that was missed cannot leave a task behind.
      const listed = plainRecords(frame['tasks']).filter((task) => task['ambient'] !== true && !this.stopped.has(String(task['task_id'])));
      const ids = new Set(listed.map((task) => task['task_id']));
      for (const known of this.tasks.keys()) if (!ids.has(known)) this.tasks.delete(known);
      for (const task of listed) this.add(text(task['task_id']), task, false);
      this.onChange();
      return false;
    }
    if (id === undefined || frame['ambient'] === true) return false;
    if (subtype === 'task_started') {
      // A helper that was ended can be told to go on.
      this.stopped.delete(id);
      const callId = text(frame['tool_use_id']);
      const isResumed = [...this.known].some(([knownId, { kind, callId: call, isHelpers, hasEnded }]) =>
        kind === 'subagent' && hasEnded && !isHelpers && (knownId === id || (callId !== undefined && call === callId)));
      // The reply waits for one in the foreground. If it is moved later, it comes with the list.
      if (frame['is_backgrounded'] === false) return isResumed;
      this.add(id, frame, this.monitorCalls.delete(callId ?? ''));
      this.onChange();
      return isResumed;
    }
    if (subtype !== 'task_notification') return false;
    const goesOn = this.noteEnd(id, frame);
    if (this.tasks.delete(id)) this.onChange();
    return goesOn;
  }

  private noteEnd(id: string, frame: Frame): boolean {
    const task = this.known.get(id);
    if (frame['owned_by_subagent'] === true || task?.isHelpers) return false;
    if (task) this.known.set(id, { ...task, hasEnded: true });
    if (this.stopped.has(id)) {
      this.hasStoppedNews = true;
      return false;
    }
    const kind = CAUSE_KINDS[task?.kind ?? 'task'];
    const { status } = frame;
    const exitCode = kind === 'command' ? /\bexit code (-?\d+)/iu.exec(text(frame['summary']) ?? '')?.[1] : undefined;
    const callId = kind === 'helper' ? task?.callId ?? text(frame['tool_use_id']) : undefined;
    this.ended.push({
      kind,
      result: status === 'completed' ? 'finished' : status === 'failed' ? 'failed' : status === 'stopped' ? 'cancelled' : 'unknown',
      ...ownTurnName(task?.description),
      ...(exitCode !== undefined ? { exitCode: Number(exitCode) } : {}),
      ...(callId !== undefined ? { callId } : {}),
    });
    return kind === 'helper';
  }

  private add(id: string | undefined, task: Frame, isMonitor: boolean): void {
    if (id === undefined) return;
    const running = this.tasks.get(id)?.work.kind;
    const type = text(task['task_type']);
    const kind = isMonitor
      ? 'monitor'
      : running ?? (type === 'local_agent' ? 'subagent' : type === 'local_bash' ? 'shell' : 'task');
    const description = text(task['description']);
    const before = this.known.get(id);
    this.known.delete(id);
    this.known.set(id, {
      kind,
      description: description ?? before?.description,
      callId: text(task['tool_use_id']) ?? before?.callId,
      isHelpers: text(task['parent_task_id']) !== undefined || before?.isHelpers === true,
      hasEnded: false,
    });
    const [oldest] = this.known.keys();
    if (this.known.size > MAX_KNOWN_TASKS && oldest !== undefined) this.known.delete(oldest);
    if (running === kind && description === undefined) return;
    const fallback = kind === 'subagent' ? 'subagent' : 'background task';
    const forClaude = kind === 'subagent' ? ` (id ${id}; to go on with it, call SendMessage with '${id}')` : ` (id ${id})`;
    this.tasks.set(id, {
      work: { id, kind, label: backgroundWorkLabel(description, fallback, forClaude) },
      name: backgroundWorkLabel(description, fallback, ''),
    });
  }
}
