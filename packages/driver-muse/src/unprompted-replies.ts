/**
 * What Muse does by itself between two messages, because something it left running has ended or has news.
 * It is kept until there is a turn to show it in.
 */
import { ownTurnName, type OwnTurnCause, type OwnTurnResult } from '@goodvibes/contracts';
import { backgroundWorkLabel, type DriverBackgroundWork, type DriverSessionOptions, type DriverTurnUsage } from '@goodvibes/driver-core';
import { record, words } from './fields.ts';
import { addMuseRequestUsage } from './session-helpers.ts';
import { isResultReady } from './tool-calls.ts';

type Fields = Readonly<Record<string, unknown>>;

export interface MuseNotice {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export interface MuseOwnReply {
  /** Muse's ids of the turns it is made of, the newest last. */
  readonly turnIds: readonly string[];
  readonly kept: readonly MuseNotice[];
}

interface OwnReply extends MuseOwnReply {
  readonly turnIds: string[];
  readonly kept: MuseNotice[];
  /** By the id of the work each is about: its end takes the place of its news. */
  readonly causes: Map<string, OwnTurnCause>;
  isOver: boolean;
  over: ReturnType<typeof Promise.withResolvers<void>>;
}

const MAX_ENDED = 32;

const RESULTS: Readonly<Record<string, OwnTurnResult>> = {
  completed: 'finished',
  failed: 'failed',
  rejected: 'failed',
  timedOut: 'failed',
  declined: 'failed',
  error: 'failed',
  cancelled: 'cancelled',
  interrupted: 'cancelled',
  aborted: 'cancelled',
};

const isRequest = ({ method }: MuseNotice): boolean => method === 'approval/requested' || method === 'userInput/requested';

/** What Muse tells of a monitor: a line it has written, or how it ended. */
function monitorResult({ eventKind, body }: Fields): Pick<OwnTurnCause, 'result' | 'exitCode'> {
  if (eventKind === 'timed_out') return { result: 'unknown' };
  if (eventKind === 'auto_stopped') return { result: 'cancelled' };
  if (eventKind !== 'stream_ended') return { result: 'update' };
  const reason = words(body);
  const exitCode = /^exit status: (-?\d+)$/.exec(reason ?? '')?.[1];
  return { result: reason ? 'failed' : 'finished', ...(exitCode ? { exitCode: Number(exitCode) } : {}) };
}

export class MuseOwnReplies {
  private own: OwnReply | undefined;
  /** What Muse still runs, also after a reply, by item id. */
  private readonly running = new Map<string, DriverBackgroundWork>();
  /** What has ended or has news without Muse's model having read of it, by the id of the work. */
  private readonly ended = new Map<string, OwnTurnCause>();
  /** Muse says when its model is asked. An older one doesn't. */
  private saysWhenAsked = false;

  constructor(
    private readonly session: DriverSessionOptions,
    /** Ends a reply in the middle that nobody will see, with the requests nobody was shown. */
    private readonly stopReply: (reply: MuseOwnReply) => void,
  ) {}

  get hasWork(): boolean {
    return this.running.size > 0 || this.own !== undefined;
  }

  get isWaiting(): boolean {
    return this.own !== undefined;
  }

  get work(): readonly DriverBackgroundWork[] {
    const own = this.own?.turnIds[0];
    return [
      ...this.running.values(),
      ...(own ? [{ id: own, kind: 'task' as const, label: backgroundWorkLabel(undefined, 'a reply to finished work', '') }] : []),
    ];
  }

  /** Resolves when Muse has done what it began by itself. */
  async over(): Promise<void> {
    await this.own?.over.promise;
  }

  /** Muse is idle, and its word of the end never came. The turn that shows the reply reads what is missing. */
  noteOver(): void {
    this.own?.over.resolve();
  }

  /** A command or a monitor goes on after the reply. */
  leave(id: string, kind: 'shell' | 'monitor', label: string, command: string | undefined): void {
    this.running.set(id, {
      id,
      kind,
      label: backgroundWorkLabel(label, kind === 'shell' ? 'command' : 'monitor', ''),
      ...(kind === 'shell' ? { command } : {}),
    });
    this.workChanged();
  }

  /** The row of something that was left has its result. */
  leftEnded(id: string): void {
    this.running.delete(id);
    this.workChanged();
  }

  private workChanged(): void {
    try {
      this.session.onBackgroundWork?.();
    } catch {
      // Its own affair.
    }
  }

  /** Notes the state of a helper or a workflow. */
  noteHelper(method: string, item: Fields, isTurnRunning: boolean): void {
    const id = String(item['itemId'] ?? item['id'] ?? '');
    const isHelper = item['kind'] === 'subagent';
    const name = words(item['label'], item['title'], item['objective']);
    if (method !== 'item/completed' && item['status'] === 'inProgress' && !isResultReady(item)) {
      const label = backgroundWorkLabel(name?.split('\n', 1)[0], isHelper ? 'helper' : 'workflow', '');
      const isKnown = this.running.get(id)?.label === label;
      this.running.set(id, { id, kind: isHelper ? 'subagent' : 'task', label });
      if (!isKnown) this.workChanged();
      return;
    }
    if (!this.running.delete(id)) return;
    this.workChanged();
    this.tell(id, {
      kind: isHelper ? 'helper' : 'task',
      result: isResultReady(item) ? 'finished' : RESULTS[String(item['status'])] ?? 'unknown',
      ...ownTurnName(name),
      ...(isHelper && id ? { callId: id } : {}),
    }, isTurnRunning);
  }

  /** Muse has an item of its own for the end of a command that went on in the background. */
  noteCommandEnd(item: Fields, isTurnRunning: boolean): void {
    const { toolCallId, command, terminalStatus, exitCode } = record(item['backgroundTerminalCompletion']);
    this.tell(String(toolCallId), {
      kind: 'command',
      result: RESULTS[String(terminalStatus)] ?? 'unknown',
      ...ownTurnName(words(command)),
      ...(typeof exitCode === 'number' ? { exitCode } : {}),
    }, isTurnRunning);
  }

  noteMonitor(event: Fields, isTurnRunning: boolean): void {
    this.tell(String(event['taskId']), {
      kind: 'monitor',
      ...monitorResult(event),
      ...ownTurnName(words(event['summary'])?.replace(/^Monitor event:\s*/, '')),
    }, isTurnRunning);
  }

  /** Muse asks its model, which reads now of everything that has ended. */
  noteAsked(): void {
    this.saysWhenAsked = true;
    this.ended.clear();
  }

  private tell(id: string, cause: OwnTurnCause, isTurnRunning: boolean): void {
    // Of an older Muse only the end after a turn is certain to be news.
    if (isTurnRunning && !this.saysWhenAsked) return;
    this.ended.delete(id);
    this.ended.set(id, cause);
    const [oldest] = this.ended.keys();
    if (this.ended.size > MAX_ENDED && oldest !== undefined) this.ended.delete(oldest);
  }

  /** Takes what Muse says while no turn runs. */
  keep(notice: MuseNotice, turnId: string | undefined): void {
    const { onOwnTurn } = this.session;
    if (notice.method === 'turn/started' && turnId && onOwnTurn) {
      if (this.own) this.goOn(this.own, turnId);
      else this.begin(turnId, onOwnTurn);
      return;
    }
    const { own } = this;
    if (!own || (turnId && !own.turnIds.includes(turnId))) {
      if (notice.method === 'session/tokenUsage') this.count([notice]);
      return;
    }
    own.kept.push(notice);
    if (notice.method === 'turn/completed') {
      own.isOver = true;
      own.over.resolve();
    }
  }

  /** A request while the reply waits is put to the user with it. One that was answered elsewhere no longer is. */
  keepRequest(notice: MuseNotice): boolean {
    const { own } = this;
    if (!own) return false;
    if (notice.method === 'approval/resolved' || notice.method === 'userInput/settled') {
      const field = notice.method === 'approval/resolved' ? 'approvalId' : 'userInputId';
      const at = own.kept.findIndex((kept) => isRequest(kept) && kept.params[field] === notice.params[field]);
      if (at >= 0) own.kept.splice(at, 1);
      return at >= 0;
    }
    own.kept.push(notice);
    return true;
  }

  /** Hands the reply over to the turn that shows it. */
  take(): MuseOwnReply | undefined {
    const { own } = this;
    this.own = undefined;
    own?.over.resolve();
    return own;
  }

  private begin(turnId: string, onOwnTurn: NonNullable<DriverSessionOptions['onOwnTurn']>): void {
    const own: OwnReply = {
      turnIds: [turnId],
      kept: [],
      causes: new Map(this.ended),
      isOver: false,
      over: Promise.withResolvers(),
    };
    this.ended.clear();
    this.own = own;
    try {
      onOwnTurn({
        now: () => {
          if (this.own !== own) return undefined;
          return { reason: { isHeld: true, causes: own.causes.size > 0 ? [...own.causes.values()] : [{ kind: 'program', result: 'unknown' }] } };
        },
        onDropped: () => {
          if (this.own !== own) return;
          this.take();
          this.count(own.kept);
          if (!own.isOver) this.stopReply(own);
        },
      });
    } catch {
      // Its own affair.
    }
  }

  /** A second turn before the first was shown: both are one reply. */
  private goOn(own: OwnReply, turnId: string): void {
    own.turnIds.push(turnId);
    for (const [id, cause] of this.ended) own.causes.set(id, cause);
    this.ended.clear();
    if (own.isOver) own.over = Promise.withResolvers();
    own.isOver = false;
  }

  private count(notices: readonly MuseNotice[]): void {
    let usage: DriverTurnUsage | undefined;
    for (const { method, params } of notices) if (method === 'session/tokenUsage') usage = addMuseRequestUsage(usage, params);
    if (!usage) return;
    try {
      this.session.onUsageOutsideTurn?.(usage);
    } catch {
      // Its own affair.
    }
  }
}
