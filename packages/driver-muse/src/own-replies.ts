/**
 * What Muse does by itself between two messages, because a helper or a workflow it left running has ended.
 * It is kept until there is a turn to show it in.
 */
import { ownTurnName, type OwnTurnCause, type OwnTurnResult } from '@goodvibes/contracts';
import type { DriverSessionOptions, DriverTurnUsage } from '@goodvibes/driver-core';
import { addMuseRequestUsage } from './session-helpers.ts';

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
  readonly causes: OwnTurnCause[];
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

/** A helper whose result is ready has finished, although Muse keeps its item open. */
function isRunning(item: Fields): boolean {
  return item['status'] === 'inProgress' && item['controlStatus'] !== 'resultReady';
}

export class MuseOwnReplies {
  private own: OwnReply | undefined;
  /** Helpers and workflows Muse still runs, also after a reply, by item id. */
  private readonly running = new Set<string>();
  private ended: OwnTurnCause[] = [];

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

  /** Resolves when Muse has done what it began by itself. */
  async over(): Promise<void> {
    await this.own?.over.promise;
  }

  /** Muse is idle, and its word of the end never came. The turn that shows the reply reads what is missing. */
  noteOver(): void {
    this.own?.over.resolve();
  }

  /** Notes the state of a helper or a workflow. */
  noteHelper(method: string, item: Fields, isTurnRunning: boolean): void {
    const id = String(item['itemId'] ?? item['id'] ?? '');
    if (method !== 'item/completed' && isRunning(item)) {
      this.running.add(id);
      return;
    }
    // One that ends in a turn is told of there.
    if (!this.running.delete(id) || isTurnRunning) return;
    const isHelper = item['kind'] === 'subagent';
    const name = [item['label'], item['title'], item['objective']].find((v): v is string => typeof v === 'string' && v.trim() !== '');
    const cause: OwnTurnCause = {
      kind: isHelper ? 'helper' : 'task',
      result: item['controlStatus'] === 'resultReady' ? 'finished' : RESULTS[String(item['status'])] ?? 'unknown',
      ...ownTurnName(name),
      ...(isHelper && id ? { callId: id } : {}),
    };
    this.ended = [...this.ended, cause].slice(-MAX_ENDED);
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
      causes: this.ended.length > 0 ? this.ended : [{ kind: 'program', result: 'unknown' }],
      isOver: false,
      over: Promise.withResolvers(),
    };
    this.ended = [];
    this.own = own;
    try {
      onOwnTurn({
        now: () => (this.own === own ? { reason: { isHeld: true, causes: own.causes } } : undefined),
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
    own.causes.push(...this.ended.splice(0));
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
