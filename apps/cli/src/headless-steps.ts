import type { EventEnvelope, ToolActivitySummary } from '@goodvibes/contracts';

/** One step of a headless run, as its JSON result lists it. */
export interface HeadlessStep {
  readonly tool: string;
  readonly label: string;
  /** `unfinished`: the run ended while it was still going on. */
  readonly status: 'done' | 'failed' | 'refused' | 'cancelled' | 'unfinished';
  readonly error?: string;
  /** The agent that did it, when it was one that the run's own agent started. */
  readonly agent?: string;
  /** The files it changed, and how many lines. */
  readonly files?: readonly string[];
  readonly added?: number;
  readonly removed?: number;
}

type Call = Pick<ToolActivitySummary, 'toolName' | 'label' | 'status' | 'error' | 'output'> & { readonly agent?: string | undefined };

const STATUS = { running: 'unfinished', done: 'done', error: 'failed', cancelled: 'cancelled' } as const;

function stepOf({ toolName, label, status, error, output, agent }: Call, isRefused: boolean): HeadlessStep {
  const files = output?.kind === 'diff' && status === 'done' ? output.paths ?? (output.path ? [output.path] : []) : [];
  return {
    tool: toolName,
    label,
    status: isRefused || (status === 'cancelled' && error?.startsWith('Denied')) ? 'refused' : STATUS[status],
    ...(error ? { error } : {}),
    ...(agent ? { agent } : {}),
    ...(files.length > 0 ? { files, added: output?.added ?? 0, removed: output?.removed ?? 0 } : {}),
  };
}

const withFiles = (steps: readonly HeadlessStep[]) => ({ steps, changedFiles: [...new Set(steps.flatMap(({ files }) => files ?? []))] });

/** The steps of replies that were written before. */
export const stepsOfReplies = (replies: ReadonlyArray<{ readonly tools?: readonly ToolActivitySummary[] | undefined }>) =>
  withFiles(replies.flatMap(({ tools }) => (tools ?? []).map((tool) => stepOf(tool, false))));

/** The steps of a run while it goes on, in the order in which they began. */
export class HeadlessSteps {
  private readonly calls = new Map<string, Call>();
  private readonly refused = new Set<string>();

  take({ event }: EventEnvelope, agent?: string): void {
    if (event.type === 'turn.tool_call') {
      this.calls.set(event.tool.callId, { ...event.tool, agent });
    } else if (event.type === 'turn.tool_result') {
      const call = this.calls.get(event.callId);
      if (call) this.calls.set(event.callId, { ...call, status: event.status, error: event.error, output: event.output ?? call.output });
    } else if (event.type === 'approval.resolved' && event.approval.status === 'denied') {
      this.refused.add(event.approval.callId);
    }
  }

  result() {
    return withFiles([...this.calls].map(([id, call]) => stepOf(call, this.refused.has(id))));
  }
}
