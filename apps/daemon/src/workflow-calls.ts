/** The workflows agents have called: a call is over when the run is, also when a restart comes in between. */
import type { WorkflowRunView } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import type { DaemonLiveServices } from './daemon-context.ts';
import { answerCutOffCalls } from './model-conversation.ts';

/** The tool GoodVibes' own agent calls them with. */
const RUN_WORKFLOW = 'workflows_run';

/** Whether nothing of a run is at work: it waits for an answer of the user, for a free place or for another machine. */
export function onlyWaits({ status, steps }: WorkflowRunView): boolean {
  if (status === 'waiting_approval') return true;
  return status === 'running' && steps.some((step) => step.waitsOn !== undefined)
    && steps.every((step) => step.status !== 'running' || step.waitsOn !== undefined);
}

export class WorkflowCalls {
  constructor(
    private readonly live: Pick<DaemonLiveServices, 'workflowsEngine'>,
    private readonly sink: EventSink,
  ) {}

  /**
   * Call before a session goes on that a restart cut off: its agent reads at the call that the run goes on and how it gets
   * what comes of it. A program has a conversation of its own, so the answer is what it still has to be told.
   */
  tellCutOff(sessionId: string): string | undefined {
    const forAgent = this.live.workflowsEngine?.openCalls(sessionId)[0]?.forAgent;
    // A step that only calls the tool has no agent that could read it.
    if (forAgent === undefined || !this.sink.listMessages(sessionId).some(({ role }) => role === 'user')) return undefined;
    answerCutOffCalls(this.sink, sessionId, ({ toolName, status }) => toolName === RUN_WORKFLOW && (status === 'running' || status === 'cancelled'), forAgent);
    return this.sink.getSession(sessionId)?.driverId === 'native' ? undefined : forAgent;
  }

  /** The same for all sessions. */
  tellAllCutOff(tellProgram: (sessionId: string, text: string) => void): void {
    for (const sessionId of new Set(this.live.workflowsEngine?.openCalls().map((call) => call.sessionId))) {
      const text = this.tellCutOff(sessionId);
      if (text !== undefined) tellProgram(sessionId, text);
    }
  }

  /** A reply is complete: what is over by now and was not asked for again is wanted no more. */
  replied(sessionId: string): void {
    for (const { runId, isOver } of this.live.workflowsEngine?.openCalls(sessionId) ?? []) {
      if (isOver) this.live.workflowsEngine?.forgetCall(runId);
    }
  }
}
