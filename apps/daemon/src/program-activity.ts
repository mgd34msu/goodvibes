/**
 * The user's Stop, and what an outside program goes on with after its reply. Both are shown in the
 * session, and a Stop between two replies ends that work. An agent on another machine is stopped there.
 */
import { sameProgram, unrefTimer, type ProgramActivity, type ProgramRef, type SessionEvent } from '@goodvibes/contracts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { DaemonClusterBridges } from './cluster-bridges.ts';
import type { ActiveDriverSessionEntry } from './daemon-context.ts';
import type { FinishedTurns } from './conversation-completion.ts';
import type { IdleDriverSessions } from './idle-driver-sessions.ts';
import { programAsking } from './turn-driver.ts';

/** Not every program says when its work has ended, so it is asked while the work is shown. */
const ASK_AGAIN_MS = 5_000;

interface SessionActivity {
  /** The Stop that has not been followed yet; without a turn it was pressed between two replies. */
  stop?: { readonly turnId: string | undefined } | undefined;
  background?: ProgramActivity['background'];
  elsewhere?: string | undefined;
  /** Set while the program is asked about its work, so that only the newest answer counts. */
  asked?: object | undefined;
  askAgain?: ReturnType<typeof setTimeout> | undefined;
  /** What the clients have been told, as text. */
  told: string;
}

const NOTHING: ProgramActivity = { isStopping: false };

export class ProgramActivities {
  private readonly bySession = new Map<string, SessionActivity>();
  /** The agents of sessions here that work on other machines. */
  elsewhere: Pick<DaemonClusterBridges, 'chats' | 'stopElsewhere' | 'turnElsewhere' | 'worksElsewhere'> | undefined;

  constructor(
    private readonly engine: SessionEngine,
    private readonly sink: EventSink,
    private readonly sessions: Map<string, ActiveDriverSessionEntry>,
    private readonly idle: IdleDriverSessions,
    private readonly finished: FinishedTurns,
    private readonly tell: (event: SessionEvent) => void,
  ) {
    sink.subscribe(({ event }) => {
      switch (event.type) {
        case 'turn.completed':
        case 'turn.cancelled':
        case 'turn.failed': {
          const activity = this.bySession.get(event.sessionId);
          if (activity?.stop?.turnId === event.turnId) activity.stop = undefined;
          void this.refresh(event.sessionId);
          return;
        }
        case 'session.deleted':
          clearTimeout(this.bySession.get(event.sessionId)?.askAgain);
          this.bySession.delete(event.sessionId);
      }
    });
  }

  /** For a client that opens the session; `undefined` when there is nothing to show. */
  of(sessionId: string): ProgramActivity | undefined {
    const activity = this.bySession.get(sessionId);
    return activity && (activity.stop ?? activity.background ?? activity.elsewhere) ? shown(activity) : undefined;
  }

  /** Shows what another machine still has to do with the session's agent; `undefined` once it has. */
  showElsewhere(sessionId: string, text: string | undefined): void {
    if (!this.bySession.has(sessionId) && (!text || this.sink.isClosed() || !this.sink.getSession(sessionId))) return;
    const activity = this.bySession.get(sessionId) ?? this.begin(sessionId);
    activity.elsewhere = text;
    this.show(sessionId, activity);
    this.forgetIfNothing(sessionId, activity);
  }

  /** Whether the session is at this reply right now, here or on another machine. */
  isReplying(sessionId: string, turnId: string): boolean {
    return this.runningTurn(sessionId) === turnId || this.elsewhere?.turnElsewhere(sessionId) === turnId;
  }

  /**
   * The user's Stop, however it is pressed. The program is told too: a turn that has not reached it yet,
   * a request it makes after its reply, or its work in the background ends only that way. When it is
   * pressed again before the first one has been followed, the program is ended at once.
   */
  stop(sessionId: string): { readonly cancelled: boolean; readonly ended: Promise<void> } {
    if (this.elsewhere?.stopElsewhere(sessionId)) return { cancelled: true, ended: Promise.resolve() };
    const entry = this.sessions.get(sessionId);
    const turnId = this.runningTurn(sessionId);
    if (!entry || entry.session.driverId === 'native') {
      const cancelled = this.engine.cancelTurn(sessionId);
      return { cancelled, ended: entry?.session.interrupt().catch(() => {}) ?? Promise.resolve() };
    }
    const activity = this.bySession.get(sessionId) ?? this.begin(sessionId);
    const isForced = activity.stop !== undefined && activity.stop.turnId === turnId;
    const endsWork = turnId === undefined && activity.background !== undefined;
    const stop = { turnId };
    if (turnId !== undefined || endsWork) {
      activity.stop = stop;
      this.show(sessionId, activity);
    }
    // The next prompt still says what was lost, but nobody goes on with it by itself.
    if (turnId === undefined) {
      entry.isWorkStopped = true;
      this.finished.drop(sessionId);
    }
    const cancelled = this.engine.cancelTurn(sessionId);
    return { cancelled: cancelled || endsWork, ended: this.end(sessionId, entry, stop, isForced) };
  }

  /** Stops and closes every conversation that runs with a program. */
  async closeProgram(program: ProgramRef): Promise<void> {
    await Promise.all(this.sessionsOf(program).map(async ([sessionId, entry]) => {
      await this.stop(sessionId).ended;
      if (this.sessions.get(sessionId) === entry) await this.idle.close(sessionId, entry);
    }));
  }

  /** In how many conversations a program replies now, or works on after a reply. */
  runningWith(program: ProgramRef): number {
    return this.sessionsOf(program)
      .filter(([sessionId]) => this.runningTurn(sessionId) !== undefined || this.bySession.get(sessionId)?.background !== undefined)
      .length;
  }

  private sessionsOf(program: ProgramRef): readonly (readonly [string, ActiveDriverSessionEntry])[] {
    return [...this.sessions].filter(([, { session, acpAgentId }]) => sameProgram({ driverId: session.driverId, acpAgentId }, program));
  }

  /** Call when a program may have begun or ended something, or is gone. */
  async refresh(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    const known = this.bySession.get(sessionId);
    if (!known && (!entry || entry.session.driverId === 'native')) {
      this.finished.look(sessionId, undefined);
      return;
    }
    const activity = known ?? this.begin(sessionId);
    clearTimeout(activity.askAgain);
    const asked = activity.asked = {};
    const work = entry && await this.idle.workOf(entry);
    if (activity.asked !== asked || this.bySession.get(sessionId) !== activity) return;
    const isCurrent = entry !== undefined && this.sessions.get(sessionId) === entry && !this.sink.isClosed();
    activity.background = isCurrent && work ? { program: programAsking(entry.session.driverId), work: [...work.names] } : undefined;
    this.show(sessionId, activity);
    this.finished.look(sessionId, isCurrent ? work : undefined);
    if (activity.background) {
      activity.askAgain = setTimeout(() => { void this.refresh(sessionId); }, ASK_AGAIN_MS);
      unrefTimer(activity.askAgain);
    } else {
      this.forgetIfNothing(sessionId, activity);
    }
  }

  private forgetIfNothing(sessionId: string, activity: SessionActivity): void {
    if (!activity.stop && !activity.background && !activity.elsewhere) this.bySession.delete(sessionId);
  }

  private runningTurn(sessionId: string): string | undefined {
    return this.sink.isClosed() ? undefined : this.sink.getSession(sessionId)?.activeTurnId ?? undefined;
  }

  private begin(sessionId: string): SessionActivity {
    const activity: SessionActivity = { told: JSON.stringify(NOTHING) };
    this.bySession.set(sessionId, activity);
    return activity;
  }

  private async end(
    sessionId: string,
    entry: ActiveDriverSessionEntry,
    stop: { readonly turnId: string | undefined },
    isForced: boolean,
  ): Promise<void> {
    await entry.session.interrupt(isForced ? { isForced } : undefined).catch(() => {});
    const isBetweenReplies = stop.turnId === undefined;
    const isSameTurn = (): boolean => this.runningTurn(sessionId) === stop.turnId;
    // Not every program follows: some end neither at once nor what they do beside a reply.
    const mustClose = isForced || (isBetweenReplies && await this.idle.workOf(entry) !== undefined);
    if (isSameTurn() && this.sessions.get(sessionId) === entry) {
      if (mustClose) await this.idle.close(sessionId, entry);
      else if (isBetweenReplies) this.idle.remember(sessionId, entry);
    }
    const activity = this.bySession.get(sessionId);
    if (activity?.stop === stop && (isBetweenReplies || !isSameTurn())) activity.stop = undefined;
    await this.refresh(sessionId);
  }

  private show(sessionId: string, activity: SessionActivity): void {
    const now = shown(activity);
    const told = JSON.stringify(now);
    if (told === activity.told) return;
    activity.told = told;
    this.tell({ type: 'session.activity', sessionId, activity: now });
  }
}

function shown({ stop, background, elsewhere }: SessionActivity): ProgramActivity {
  return { isStopping: stop !== undefined, ...(background ? { background } : {}), ...(elsewhere ? { elsewhere } : {}) };
}
