/** All runs of the workflows, the newest first, with what a run waits for and the answers it needs. */
import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { WORKFLOW_NODE_PREFIX, type FleetNodeRecord } from '@goodvibes/contracts';
import { countOf, useListReading } from '../lib/readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { ListEnd } from './ListEnd.tsx';
import { ReadingLine } from './ReadingLine.tsx';

interface PendingApproval {
  readonly stepId: string;
  readonly stepName: string;
  readonly prompt: string;
  readonly choices?: readonly string[] | undefined;
}

interface WorkflowRun {
  readonly runId: string;
  readonly workflowId: string;
  readonly status: string;
  readonly startedAt: number;
  readonly waitsOn?: string | undefined;
  readonly pendingApprovals?: readonly PendingApproval[] | undefined;
  readonly results?: ReadonlyArray<{
    readonly stepId: string;
    readonly status: string;
    readonly error?: string | undefined;
    /** The other machine it runs on, or why it runs here although it was meant for one. */
    readonly where?: string | undefined;
  }> | undefined;
  /** What a workflow that is no longer in the list was called. */
  readonly deletedWorkflow?: Pick<ListedWorkflow, 'name' | 'steps'> | undefined;
}

interface ListedWorkflow {
  readonly id: string;
  readonly name: string;
  readonly steps: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

const CAN_BE_CANCELLED: ReadonlySet<string> = new Set(['running', 'waiting_approval', 'interrupted']);

export function WorkflowRuns({ client, isConnected, workflows, fleet, started, listChanges, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly workflows: readonly ListedWorkflow[];
  readonly fleet: readonly FleetNodeRecord[];
  /** Another number whenever a run was started here. */
  readonly started: number;
  /** Another number whenever a workflow was changed or deleted, here or elsewhere. */
  readonly listChanges: number | undefined;
  readonly onNotify: Notify;
}) {
  const [choices, setChoices] = useState<Readonly<Record<string, string>>>({});
  const [isBusy, setIsBusy] = useState(false);
  const { run } = useClientCalls(client, onNotify, () => {
    setChoices({});
    setIsBusy(false);
  });
  const changes = fleet.filter(({ id }) => id.startsWith(WORKFLOW_NODE_PREFIX)).map(({ id, updatedAt }) => `${id} ${updatedAt}`).join();
  const { list: runs, reading, load } = useListReading<WorkflowRun & { readonly id: string }>(client, isConnected, `${started} ${listChanges} ${changes}`, async (call, { limit, offset }) => {
    const page = await call('workflows.runs', { limit, offset, withOutput: false }) as { runs: readonly WorkflowRun[]; total?: number };
    // A service up to 4.4.0 gives no total and always the newest
    return { items: offset > 0 && page.total === undefined ? [] : page.runs.map((r) => ({ ...r, id: r.runId })), total: page.total ?? page.runs.length };
  });

  const act = async (method: string, params: Readonly<Record<string, unknown>>, said: string): Promise<void> => {
    if (isBusy) return;
    setIsBusy(true);
    await run((c) => c.call(method, params), async () => {
      await load();
      onNotify(said, 'success');
    });
    setIsBusy(false);
  };

  return (
    <>
    <strong>Runs{countOf(runs.total)}</strong>
    {/* That the workflows are turned off is said by the list of them */}
    {!reading?.isOff && <ReadingLine reading={reading} what="The runs" onLoad={() => void load()} />}
    <div className="gv-long-list">
      {runs.items.map((r) => {
        const workflow = workflows.find(({ id }) => id === r.workflowId) ?? r.deletedWorkflow;
        const stepName = (id: string): string => workflow?.steps.find((step) => step.id === id)?.name ?? id;
        const waitsForYou = r.status === 'waiting_approval' || (r.status === 'running' && Boolean(r.pendingApprovals?.length));
        return (
          <div key={r.runId} className="gv-card" data-row={r.runId} style={{ padding: 8, gap: 6, fontSize: 12 }}>
            <div className="gv-row-between">
              <span style={{ minWidth: 0 }}>
                <strong>{workflow?.name ?? r.workflowId}</strong>{r.deletedWorkflow && ' (deleted)'} · {new Date(r.startedAt).toLocaleString()}
              </span>
              <div className="gv-row" style={{ gap: 6, flexShrink: 0 }}>
                <span className={`gv-pill ${waitsForYou || r.waitsOn ? 'gv-pill-warn' : ''}`}>
                  {waitsForYou ? 'waits for you' : r.status === 'running' && r.waitsOn ? 'waits' : r.status}
                </span>
                {CAN_BE_CANCELLED.has(r.status) && (
                  <button type="button" className="gv-btn gv-btn-danger" disabled={isBusy} onClick={() => void act('workflows.cancel', { runId: r.runId }, `Cancelled "${workflow?.name ?? r.workflowId}"`)}>
                    Cancel
                  </button>
                )}
              </div>
            </div>
            {r.waitsOn && <div className="gv-muted">{r.waitsOn}</div>}
            {(r.results ?? []).filter((step) => step.where).map((step) => (
              <div key={step.stepId} className="gv-muted">{stepName(step.stepId)}: {step.where}</div>
            ))}
            {(r.results ?? []).filter((step) => step.status === 'failed' && step.error).map((step) => (
              <div key={step.stepId}>
                <strong>{stepName(step.stepId)}</strong> failed
                <pre className="gv-code" tabIndex={0} style={{ maxHeight: 160, overflow: 'auto', fontSize: 11 }}>{step.error}</pre>
              </div>
            ))}
            {(r.pendingApprovals ?? []).map((asked) => {
              const key = `${r.runId}:${asked.stepId}`;
              const choice = choices[key] ?? asked.choices?.[0] ?? '';
              const answer = { runId: r.runId, stepId: asked.stepId, wait: false };
              return (
                <div key={asked.stepId} className="gv-banner-warn" style={{ padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div>
                    <strong>{asked.stepName}</strong> waits for you
                  </div>
                  <div className="gv-muted">{asked.prompt}</div>
                  {asked.choices && asked.choices.length > 0 && (
                    <select aria-label={`Your choice for ${asked.stepName}`} className="gv-select" value={choice} onChange={(e) => setChoices((before) => ({ ...before, [key]: e.target.value }))}>
                      {asked.choices.map((each) => <option key={each} value={each}>{each}</option>)}
                    </select>
                  )}
                  <div className="gv-row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={isBusy}
                      onClick={() => void act('workflows.approveStep', { ...answer, decision: 'approve', ...(choice ? { choice } : {}) }, `Approved workflow step "${asked.stepName}"`)}
                    >
                      Approve Step
                    </button>
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      disabled={isBusy}
                      onClick={() => void act('workflows.approveStep', { ...answer, decision: 'reject' }, `Rejected workflow step "${asked.stepName}"`)}
                    >
                      Reject Step
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        );
      })}
      <ListEnd shown={runs.items.length} hasMore={runs.hasMore} onMore={runs.loadMore} />
    </div>
    </>
  );
}
