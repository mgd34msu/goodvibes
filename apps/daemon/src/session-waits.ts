/** What a session waits for while nothing of it is at work: you, a free place, or an agent or a workflow that waits itself. */
import { PLACE_WAIT, waitRowId, waitsForAnswer, type EventEnvelope, type WorkflowRunView } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';

export interface SessionWait {
  readonly text: string;
  /** Only an answer of the user ends it. */
  readonly isForUser: boolean;
}

export class SessionWaits {
  /** By session: the cards and password fields the user has not answered yet. */
  private readonly questions = new Map<string, Set<string>>();
  private readonly inLine = new Map<string, string>();
  /** By session: the unfinished workflows its running reply has called. */
  private readonly runs = new Map<string, Map<string, WorkflowRunView>>();
  /** The sessions that now wait for a workflow, with how many. */
  private readonly callers = new Map<string, number>();
  private readonly agents = new Map<string, readonly string[]>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly sink: Pick<EventSink, 'subscribe' | 'getSession' | 'isClosed'>,
    private readonly isPaused: (sessionId: string) => boolean = () => false,
  ) {
    sink.subscribe((envelope) => { if (this.note(envelope)) this.tell(); });
  }

  /** With nothing the session is at work, or has nothing to do. */
  of(sessionId: string): SessionWait | undefined {
    if (this.sink.isClosed()) return undefined;
    const session = this.sink.getSession(sessionId);
    const title = session?.title ?? sessionId;
    if (session?.status === 'waiting_approval' || this.questions.has(sessionId)) return { text: `Waits for your answer in "${title}"`, isForUser: true };
    if (this.isPaused(sessionId)) return { text: `"${title}" is paused`, isForUser: false };
    const place = this.inLine.get(sessionId);
    if (place !== undefined) return { text: place, isForUser: false };
    const waits = [
      ...(this.callers.has(sessionId) ? [...this.runs.get(sessionId)?.values() ?? []].map((run) => this.ofRun(run)) : []),
      ...(this.agents.get(sessionId) ?? []).map((id) => this.of(id)),
    ];
    return waits.includes(undefined) ? undefined : waits.find((wait) => wait?.isForUser) ?? waits[0];
  }

  private ofRun({ name, status, steps }: WorkflowRunView): SessionWait | undefined {
    if (status !== 'running' && status !== 'waiting_approval') return undefined;
    if (steps.some((step) => step.status === 'running' && step.waitsOn === undefined)) return undefined;
    if (steps.some((step) => step.status === 'waiting_approval')) return { text: waitsForAnswer(name), isForUser: true };
    const waits = steps.flatMap(({ waitsOn, sessionId }) => (
      waitsOn === undefined ? [] : [{ text: waitsOn, isForUser: sessionId !== undefined && this.of(sessionId)?.isForUser === true }]
    ));
    return waits.find((wait) => wait.isForUser) ?? waits[0];
  }

  async whileAgentWorks<T>(sessionId: string, agentId: string, wait: () => Promise<T>): Promise<T> {
    this.agents.set(sessionId, [...this.agents.get(sessionId) ?? [], agentId]);
    this.tell();
    try {
      return await wait();
    } finally {
      const agents = this.agents.get(sessionId) ?? [];
      const left = agents.toSpliced(agents.indexOf(agentId), 1);
      if (left.length > 0) this.agents.set(sessionId, left);
      else this.agents.delete(sessionId);
      this.tell();
    }
  }

  async whileWorkflowRuns<T>(sessionId: string, wait: () => Promise<T>): Promise<T> {
    this.callers.set(sessionId, (this.callers.get(sessionId) ?? 0) + 1);
    this.tell();
    try {
      return await wait();
    } finally {
      const left = this.callers.get(sessionId)! - 1;
      if (left > 0) this.callers.set(sessionId, left);
      else this.callers.delete(sessionId);
      this.tell();
    }
  }

  /** Called whenever a session may have begun or stopped to wait. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private tell(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private ask(sessionId: string, id: string): void {
    this.questions.set(sessionId, new Set(this.questions.get(sessionId)).add(id));
  }

  private answered(id: string): void {
    for (const [sessionId, open] of this.questions) {
      if (open.delete(id) && open.size === 0) this.questions.delete(sessionId);
    }
  }

  private note({ event }: EventEnvelope): boolean {
    switch (event.type) {
      case 'approval.requested':
        if (event.approval.status === 'pending') this.ask(event.approval.sessionId, event.approval.id);
        return true;
      case 'approval.resolved':
        this.answered(event.approval.id);
        return true;
      case 'secret_prompt.requested':
        this.ask(event.prompt.sessionId, event.prompt.id);
        return true;
      case 'secret_prompt.resolved':
        this.answered(event.promptId);
        return true;
      case 'session.updated':
        return true;
      case 'turn.tool_call':
        if (event.tool.callId !== waitRowId(event.turnId, PLACE_WAIT)) return false;
        if (event.tool.status === 'running') this.inLine.set(event.sessionId, event.tool.label);
        else this.inLine.delete(event.sessionId);
        return true;
      case 'workflow.updated': {
        const runs = this.runs.get(event.sessionId) ?? new Map<string, WorkflowRunView>();
        if (event.run.finishedAt === undefined) runs.set(event.run.runId, event.run);
        else runs.delete(event.run.runId);
        if (runs.size > 0) this.runs.set(event.sessionId, runs);
        else this.runs.delete(event.sessionId);
        return true;
      }
      case 'turn.started':
      case 'turn.cancelled':
        // The new turn waits for a workflow again when it calls it again.
        this.runs.delete(event.sessionId);
        this.inLine.delete(event.sessionId);
        return true;
      case 'session.deleted':
        this.runs.delete(event.sessionId);
        this.inLine.delete(event.sessionId);
        this.questions.delete(event.sessionId);
        return true;
      default:
        return false;
    }
  }
}
