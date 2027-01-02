/** Puts chats into another project, whose folder they work in from then on. The agents of a chat go along. */
import type { SessionRecord } from '@goodvibes/contracts';
import { withKeyedLock } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';

/** The projects of chats that go there once their work is done, by the chat. */
export const PROJECT_MOVES_SETTING = 'projects.moves';

type Daemon = Pick<DaemonContext, 'sink' | 'engine' | 'sessionMutationLocks' | 'idleDriverSessions' | 'activeDriverSessions' | 'cutOffWork'>;

export const isWorking = ({ status, activeTurnId }: SessionRecord): boolean =>
  (status !== 'idle' && status !== 'closed') || Boolean(activeTurnId);

const sayNotMoved = (err: unknown): void => {
  console.error(`A chat could not be moved to another project: ${err instanceof Error ? err.message : String(err)}`);
};

export class ProjectMoves {
  private readonly waiting: Map<string, string>;

  constructor(private readonly daemon: Daemon) {
    const { sink } = daemon;
    this.waiting = new Map(Object.entries(sink.getSetting<Record<string, string>>(PROJECT_MOVES_SETTING, {})));
    sink.subscribe(({ event }) => {
      switch (event.type) {
        case 'session.updated':
          if (!isWorking(event.session)) this.goOn(event.session.id);
          break;
        case 'turn.completed':
        case 'turn.cancelled':
        case 'turn.failed':
          this.goOnBeforeNext(event.sessionId);
          break;
        case 'session.deleted':
          this.wait(event.sessionId, undefined);
          break;
      }
    });
    // A reply that the end of GoodVibes has cut off goes on in the folder it has begun in, and the chat moves after it.
    for (const id of this.waiting.keys()) void daemon.cutOffWork.untilSettled(id).then(() => { this.goOn(id); });
  }

  /** To be called with the lock of the chat. A chat at work stays in its folder until that work is done; then `notice` says so. */
  async move(sessionId: string, projectId: string): Promise<string | undefined> {
    const { sink } = this.daemon;
    const before = sink.getSession(sessionId);
    const project = sink.listProjects().find(({ id }) => id === projectId);
    if (!before) return undefined;
    // It has a folder of its own, which is the same on all of the user's machines.
    if (before.assistant) throw new Error('Your assistant works in a folder of its own. Tell it the name of the project, and it hands the work off there.');
    if (!project) throw new Error('This project is not there any more.');
    if (before.projectId === projectId) {
      this.wait(sessionId, undefined);
      return undefined;
    }
    if (isWorking(before)) {
      this.wait(sessionId, projectId);
      return `This chat works in its folder right now. It moves to "${project.name}" as soon as that is done.`;
    }
    await this.put(before, projectId);
    return before.worktreePath && `The chat works in the folder of "${project.name}" now. Its worktree${before.branchName ? ` on the branch "${before.branchName}"` : ''} is still there.`;
  }

  private async put(session: SessionRecord, projectId: string): Promise<void> {
    const { sink, engine, idleDriverSessions, activeDriverSessions } = this.daemon;
    this.wait(session.id, undefined);
    // The agents of its room work where it does.
    sink.db.query('UPDATE rooms SET project_id = ? WHERE session_id = ?').run(projectId, session.id);
    // What an agent did in a worktree of its own is still there, and goes when the chat is deleted.
    engine.moveSession(session.id, projectId, { keepsWorktree: sink.isAgentSession(session.id) });
    // An outside program is left as it is: the next message starts what the chat needs then.
    if (activeDriverSessions.get(session.id)?.session.driverId === 'native') await idleDriverSessions.closeOf(session.id);
    for (const agent of sink.agentsOf(session.id)) {
      this.wait(agent, projectId);
      this.goOn(agent);
    }
  }

  /** Moves a chat that waits for it, unless it is at work again by then. */
  private goOn(sessionId: string): void {
    if (!this.waiting.has(sessionId)) return;
    void withKeyedLock(this.daemon.sessionMutationLocks, sessionId, () => this.putWaiting(sessionId)).catch(sayNotMoved);
  }

  /** The same right when a reply has ended: the next message waits for it, and so finds the chat in its new folder. */
  private goOnBeforeNext(sessionId: string): void {
    if (!this.waiting.has(sessionId)) return;
    const { engine } = this.daemon;
    engine.whenTurnsMayBegin(sessionId, () => {
      void engine.whileNoTurnBegins(sessionId, async () => {
        // Everybody hears that the reply has ended before they hear of the move.
        await Promise.resolve();
        await this.putWaiting(sessionId);
      }, () => {}).catch(sayNotMoved);
    });
  }

  private async putWaiting(sessionId: string): Promise<void> {
    const { sink, engine } = this.daemon;
    const projectId = this.waiting.get(sessionId);
    if (projectId === undefined || sink.isClosed()) return;
    const session = sink.getSession(sessionId);
    if (!session || session.projectId === projectId || !sink.listProjects().some(({ id }) => id === projectId)) this.wait(sessionId, undefined);
    // A reply that a pause has cut off goes on in the folder it has begun in.
    else if (!isWorking(session) && !engine.isCutOffByPause(sessionId)) await this.put(session, projectId);
  }

  private wait(sessionId: string, projectId: string | undefined): void {
    if (this.waiting.get(sessionId) === projectId) return;
    if (projectId === undefined) this.waiting.delete(sessionId);
    else this.waiting.set(sessionId, projectId);
    if (!this.daemon.sink.isClosed()) this.daemon.sink.setSetting(PROJECT_MOVES_SETTING, Object.fromEntries(this.waiting));
  }
}
