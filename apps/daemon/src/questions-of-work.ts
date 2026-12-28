import { stepCallStorage } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';

/** What work for another machine asks the user here: in its sessions, in the agents they started, and in a workflow it has called. */
export class QuestionsOfWork {
  readonly sessionIds = new Set<string>();
  /** The cards and secret requests that wait for an answer. */
  private readonly open = new Set<string>();

  constructor(private readonly daemon: Pick<DaemonContext, 'sink' | 'sessionWaits'>) {}

  isAsking(): boolean {
    return this.open.size > 0 || [...this.sessionIds].some((id) => this.daemon.sessionWaits.of(id)?.isForUser);
  }

  /** Whether the work is done in this session, or in one that started it. */
  has(sessionId: string): boolean {
    for (let at: string | undefined = sessionId; at; at = this.daemon.sink.getSession(at)?.parentSessionId) {
      if (this.sessionIds.has(at)) return true;
    }
    return false;
  }

  /** Calls `look` when there may be another answer to `isAsking`, until the function it gives is called. */
  follow(look: () => void): () => void {
    const stopEvents = this.daemon.sink.subscribe(({ event }) => {
      const asked = event.type === 'approval.requested' ? event.approval
        : event.type === 'secret_prompt.requested' ? event.prompt : undefined;
      const answered = event.type === 'approval.resolved' ? event.approval.id
        : event.type === 'secret_prompt.resolved' ? event.promptId : undefined;
      if (asked && this.has(asked.sessionId)) this.open.add(asked.id);
      else if (answered) this.open.delete(answered);
      else return;
      look();
    });
    const stopWaits = this.daemon.sessionWaits.onChange(look);
    return () => {
      stopEvents();
      stopWaits();
    };
  }
}

/** Runs a step for another machine that asks after it by its name. `tell` hears whether the step waits for the user here. */
export async function tellingQuestions<T>(daemon: DaemonContext, tell: (isAsking: boolean) => void, run: () => Promise<T>): Promise<T> {
  const questions = new QuestionsOfWork(daemon);
  const stop = questions.follow(() => tell(questions.isAsking()));
  try {
    return await stepCallStorage.run({ onSession: (sessionId) => { questions.sessionIds.add(sessionId); } }, run);
  } finally {
    stop();
  }
}
