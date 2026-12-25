/**
 * The agents and workflow steps of this machine that another of the user's machines works on. A Stop, Pause or
 * Resume reaches that machine as soon as it can be reached, and what is still to come is shown until then.
 */
import { unrefTimer, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import type { FleetControlVerb, FleetProcessNode } from '@goodvibes/fleet';
import type {
  ClusterJobLeaseManager,
  ClusterService,
  JobDeltaFrame,
  JobHeartbeatFrame,
  JobLeaseRecord,
  JobResultFrame,
} from '@goodvibes/mod-cluster';
import type { WorkflowEngine } from '@goodvibes/mod-workflows';
import type { ClusterBridgeDaemonPort } from './cluster-bridges.ts';

/** So long the other machines have to be heard of again after this one was off, asleep or frozen. */
const AFTER_AWAY_MS = 60_000;
const SWEEP_MS = 10_000;
const ASK_AGAIN_MS = 3_000;
/** A machine with an earlier version says nothing about a job it does not run. */
const UNANSWERED_STOP_MS = 10 * 60_000;
const KEPT_STOP_MS = 7 * 24 * 60 * 60_000;

export interface AgentElsewhere {
  readonly jobId: string;
  readonly sessionId: string;
  readonly remoteSessionId: string;
  readonly nodeId: string;
  readonly fencingEpoch: number;
  /** The message here that shows what the agent writes. */
  readonly messageId: string;
  text: string;
  /** Set while the agent waits for an answer on its machine. */
  isWaiting: boolean;
  isPaused: boolean;
  /** A Pause or Resume its machine has not followed yet. */
  wanted?: 'pause' | 'resume' | undefined;
  askedAt: number;
  /** Told once when the agent is over here, with what went wrong if anything did. */
  readonly onEnd?: ((failure: string | undefined) => void) | undefined;
}

export class JobsElsewhere {
  private readonly agents = new Map<string, AgentElsewhere>();
  /** Since when a machine that can be reached has been asked to stop a job without a word about it. */
  private readonly unansweredSince = new Map<string, number>();
  private readonly detach: Array<() => void> = [];
  private lastSweepAt = Date.now();

  constructor(
    private readonly daemon: ClusterBridgeDaemonPort,
    private readonly svc: ClusterService,
    private readonly leases: ClusterJobLeaseManager,
    private readonly workflows: () => WorkflowEngine | null,
  ) {
    this.detach.push(
      leases.onDelta((frame) => this.applyDelta(frame)),
      leases.onResult((frame) => this.applyResult(frame)),
      leases.onHeartbeat((beat) => this.applyHeartbeat(beat)),
      leases.onExpired((lease) => this.applyExpiry(lease)),
      leases.onStopped((lease) => this.showStop(lease, undefined)),
      daemon.sink.subscribe(({ event }) => {
        if (this.agents.size === 0) return;
        const gone = event.type === 'session.deleted' ? event.sessionId
          : event.type === 'session.updated' && event.session.status === 'closed' ? event.session.id : undefined;
        const agent = gone === undefined ? undefined : this.agentOf(gone);
        if (agent) queueMicrotask(() => this.leave(agent));
      }),
    );
    leases.takesUpAgain = (lease) => this.takeUpAgain(lease);
    const timer = setInterval(() => { this.sweep(); }, SWEEP_MS);
    unrefTimer(timer);
    this.detach.push(() => clearInterval(timer));
  }

  dispose(): void {
    for (const detach of this.detach.splice(0)) detach();
    if (!this.isClosing()) {
      for (const agent of this.agents.values()) {
        agent.onEnd?.(`The link to the other machines was turned off here while ${this.labelOf(agent.nodeId)} worked on this. It goes on there.`);
      }
    }
    this.agents.clear();
  }

  /** After a start: goes on following the agents that worked elsewhere when GoodVibes ended. */
  restore(): void {
    const { daemon, leases } = this;
    leases.extendLeases(AFTER_AWAY_MS);
    for (const lease of [...leases.listLeases({ status: 'active', limit: 500 }), ...leases.listLeases({ status: 'paused', limit: 500 })]) {
      if (lease.ownerNodeId !== this.me || lease.sessionId.startsWith('workflow:') || this.agents.has(lease.jobId)) continue;
      const session = daemon.sink.getSession(lease.sessionId);
      if (!session || session.status === 'closed') {
        this.stopJob(lease);
        continue;
      }
      const agent = this.takeUp(session, lease);
      if (lease.controlState === 'pause') void daemon.fleet.pauseNodeAsync(`sub_${session.id}`).catch(() => {});
      else if (lease.controlState === 'resume') agent.wanted = 'resume';
    }
    this.show();
  }

  /** The machine of an agent that had been given up here can be reached again, and still has it or has finished it. */
  private takeUpAgain(lease: JobLeaseRecord): boolean {
    if (this.isClosing() || lease.ownerNodeId !== this.me || lease.sessionId.startsWith('workflow:') || this.agents.has(lease.jobId)) return false;
    const session = this.daemon.sink.getSession(lease.sessionId);
    const last = session && this.daemon.sink.listMessages(session.id).at(-1);
    // Somebody has gone on without it here.
    if (session?.status !== 'idle' || !last?.id.startsWith('rmsg_') || last.deliveryState !== 'failed') return false;
    this.takeUp(session, lease);
    return true;
  }

  private takeUp(session: SessionRecord, lease: JobLeaseRecord): AgentElsewhere {
    const { daemon } = this;
    const node = daemon.fleet.getProcessNode(`sub_${session.id}`);
    const written = daemon.sink.listMessages(session.id).findLast((message) => message.id.startsWith('rmsg_'));
    const agent: AgentElsewhere = {
      jobId: lease.jobId,
      sessionId: session.id,
      remoteSessionId: node?.remoteSessionId ?? lease.jobId,
      nodeId: lease.workerNodeId,
      fencingEpoch: lease.fencingEpoch,
      messageId: written?.id ?? `rmsg_${lease.jobId}`,
      text: written?.content.replace(this.lostNotice(lease.workerNodeId), '').trimEnd() ?? '',
      isWaiting: false,
      isPaused: false,
      askedAt: 0,
    };
    this.begin(agent, node?.label ?? session.title, node?.parentId);
    daemon.markDelegatedChild(session.id, 1);
    return agent;
  }

  /** Shows an agent of this machine as working on another one. */
  begin(agent: AgentElsewhere, label: string, parentNodeId: string | undefined): void {
    const { daemon } = this;
    this.agents.set(agent.jobId, agent);
    const session = daemon.sink.getSession(agent.sessionId);
    if (!session) return;
    daemon.fleet.upsertNode({
      id: `sub_${session.id}`,
      ...(parentNodeId ? { parentId: parentNodeId } : {}),
      sessionId: session.id,
      kind: 'subagent',
      driverId: session.driverId,
      label,
      status: 'running',
      isBackgroundService: false,
      hostNodeId: agent.nodeId,
      remoteSessionId: agent.remoteSessionId,
      fencingToken: agent.fencingEpoch,
    });
    daemon.sink.commit([{
      sessionId: session.id,
      event: { type: 'session.updated', session: { ...session, status: 'running', updatedAt: daemon.clockNow() } },
    }]);
  }

  /** The agent never reached its machine. */
  couldNotBegin(agent: AgentElsewhere, error: string): void {
    this.leases.completeJob({
      kind: 'job.result',
      jobId: agent.jobId,
      sessionId: agent.sessionId,
      workerNodeId: agent.nodeId,
      fencingEpoch: agent.fencingEpoch,
      ok: false,
      error,
      finishedAt: this.daemon.clockNow(),
    });
  }

  has(sessionId: string): boolean {
    return this.agentOf(sessionId) !== undefined;
  }

  /** Follows a Stop, Pause, Resume or message for an agent's node. */
  async control(node: FleetProcessNode, verb: FleetControlVerb, text: string | undefined): Promise<void> {
    const agent = [...this.agents.values()].find((a) => a.remoteSessionId === node.remoteSessionId || a.sessionId === node.sessionId);
    if (!agent) {
      throw new Error(`Cannot forward "${verb}" to remote fleet node "${node.id}": no active cluster job lease found`);
    }
    if (verb === 'kill' || verb === 'interrupt') {
      await this.stopAgent(agent, verb);
    } else if (verb === 'steer') {
      if (!this.svc.isPeerReachableOnMesh(agent.nodeId)) {
        throw new Error(`${this.labelOf(agent.nodeId)} can't be reached right now, so the message was not sent.`);
      }
      await this.leases.dispatchControl({
        jobId: agent.jobId,
        senderNodeId: this.me,
        action: 'steer',
        ...(text !== undefined ? { steerMessage: text } : {}),
        reason: 'fleet.steer',
        meshSender: this.svc.group,
      });
    } else {
      await this.ask(agent, verb);
    }
  }

  /** The Stop of a session whose agent works on another machine; false when it does not work on one. */
  stop(sessionId: string): boolean {
    const agent = this.agentOf(sessionId);
    if (!agent) return false;
    void this.daemon.fleet.interruptNodeAsync(`sub_${sessionId}`).catch(() => undefined).then(() => {
      if (this.agents.get(agent.jobId) === agent) return this.stopAgent(agent, 'interrupt');
    }).catch(() => {});
    return true;
  }

  /**
   * Waits for a step another machine has. It is over there when the workflow is cancelled here, and it is not
   * run again when that machine is lost while it works on it.
   */
  async awaitStep(
    lease: JobLeaseRecord,
    signal: AbortSignal | undefined,
    onWaiting: ((waitsOn: string | undefined) => void) | undefined,
    mayStop: () => boolean,
  ): Promise<string> {
    const { leases } = this;
    const { jobId, fencingEpoch, workerNodeId } = lease;
    return new Promise<string>((resolveStep, rejectStep) => {
      const detach: Array<() => void> = [];
      const end = (): void => {
        for (const fn of detach.splice(0)) fn();
        onWaiting?.(undefined);
      };
      const onAbort = (): void => {
        end();
        rejectStep(new Error('Workflow cancelled'));
        if (mayStop()) this.stopJob(lease);
      };
      detach.push(
        leases.onResult((frame) => {
          if (frame.jobId !== jobId || frame.fencingEpoch !== fencingEpoch) return;
          end();
          if (frame.ok) resolveStep(stepText(frame.result));
          else rejectStep(new Error(frame.error ?? 'The step failed there.'));
        }),
        leases.onExpired((expired) => {
          if (expired.jobId !== jobId) return;
          end();
          rejectStep(this.stepLost(lease));
        }),
        leases.onHeartbeat((beat) => {
          if (beat.jobId === jobId) onWaiting?.(beat.waitingForUser ? this.waitNotice(workerNodeId) : undefined);
        }),
        () => signal?.removeEventListener('abort', onAbort),
      );
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** The step may be done there in part or in full; its machine is to leave it when it can be reached again. */
  stepLost(lease: JobLeaseRecord, canBeStopped = true): Error {
    if (canBeStopped) {
      this.leases.requestStop(lease.jobId);
      queueMicrotask(() => this.show());
    }
    return Object.assign(new Error(this.lostReason(lease.workerNodeId, 'this step')), { code: 'REMOTE_STEP_LOST' });
  }

  private lostReason(nodeId: string, what: string): string {
    return `${this.labelOf(nodeId)} could not be reached any more while it worked on ${what}. It may be done there in part or in full, so it was not run again.`;
  }

  waitNotice(nodeId: string): string {
    return `Waits for your answer on ${this.labelOf(nodeId)}`;
  }

  labelOf(nodeId: string): string {
    return this.svc.coordinator.listNodes().find((n) => n.id === nodeId)?.label
      ?? this.svc.group.listMembers().find((m) => m.nodeId === nodeId)?.label
      ?? nodeId;
  }

  /** This machine was asleep or frozen itself: nothing could be heard of the others meanwhile. */
  noticeOwnAbsence(): void {
    if (Date.now() - this.lastSweepAt > 2.5 * SWEEP_MS) this.leases.extendLeases(AFTER_AWAY_MS);
    this.lastSweepAt = Date.now();
  }

  /** A job that was stopped is still being worked on, so its machine has heard of the Stop. */
  heardOf(jobId: unknown): void {
    if (typeof jobId === 'string') this.unansweredSince.delete(jobId);
  }

  /** The machine can be reached: it is told what it has not followed yet. */
  reached(nodeId: string): void {
    if (this.isClosing() || !this.svc.isPeerReachableOnMesh(nodeId)) return;
    const now = this.daemon.clockNow();
    for (const lease of this.leases.listPendingStops(this.me)) {
      if (lease.workerNodeId !== nodeId) continue;
      if (!this.unansweredSince.has(lease.jobId)) this.unansweredSince.set(lease.jobId, now);
      try {
        this.leases.repeatStop(lease, this.svc.group);
      } catch {
        // The connection was lost meanwhile.
      }
    }
    for (const agent of this.agents.values()) {
      if (agent.nodeId === nodeId && agent.wanted && now - agent.askedAt > ASK_AGAIN_MS) void this.ask(agent, agent.wanted).catch(() => {});
    }
    this.show();
  }

  /** Gives up the jobs that have not been heard of in time, and returns the machines that had them. */
  sweep(): readonly string[] {
    this.noticeOwnAbsence();
    if (this.isClosing()) return [];
    for (const agent of this.agents.values()) {
      // What is paused, or is to be paused or resumed once its machine is back, is not given up meanwhile.
      if (agent.isPaused || agent.wanted) this.leases.extendLeases(AFTER_AWAY_MS, agent.jobId);
    }
    const expired = this.leases.reclaimExpiredLeases().filter((lease) => lease.ownerNodeId === this.me);
    const now = this.daemon.clockNow();
    const toTell = new Set([...this.agents.values()].filter((agent) => agent.wanted).map((agent) => agent.nodeId));
    for (const lease of this.leases.listPendingStops(this.me)) {
      const since = this.unansweredSince.get(lease.jobId);
      const isOver = this.svc.group.isMemberRevoked(lease.workerNodeId)
        || now - lease.updatedAt > KEPT_STOP_MS
        || (since !== undefined && now - since > UNANSWERED_STOP_MS);
      if (isOver) {
        this.unansweredSince.delete(lease.jobId);
        this.leases.settleStop(lease.jobId);
      } else {
        toTell.add(lease.workerNodeId);
      }
    }
    for (const nodeId of toTell) this.reached(nodeId);
    this.show();
    return [...new Set(expired.map((lease) => lease.workerNodeId))];
  }

  /** Shows for every agent and step what its machine still has to do. */
  show(): void {
    if (this.isClosing()) return;
    for (const agent of this.agents.values()) this.showAgent(agent);
    for (const lease of this.leases.listPendingStops(this.me)) {
      const label = this.labelOf(lease.workerNodeId);
      const isReachable = this.svc.isPeerReachableOnMesh(lease.workerNodeId);
      if (!isReachable) this.unansweredSince.delete(lease.jobId);
      this.showStop(lease, isReachable ? `Stopping on ${label}…` : `Stops on ${label} as soon as it can be reached`);
    }
  }

  private get me(): string {
    return this.svc.group.nodeId;
  }

  private isClosing(): boolean {
    return this.daemon.live.daemonStopped || this.daemon.sink.isClosed();
  }

  private agentOf(sessionId: string): AgentElsewhere | undefined {
    for (const agent of this.agents.values()) if (agent.sessionId === sessionId) return agent;
    return undefined;
  }

  private async ask(agent: AgentElsewhere, verb: 'pause' | 'resume'): Promise<void> {
    const before = agent.wanted;
    agent.wanted = verb;
    agent.askedAt = this.daemon.clockNow();
    this.leases.extendLeases(AFTER_AWAY_MS, agent.jobId);
    try {
      await this.leases.dispatchControl({
        jobId: agent.jobId,
        senderNodeId: this.me,
        action: verb,
        reason: `fleet.${verb}`,
        ...(this.svc.isPeerReachableOnMesh(agent.nodeId) ? { meshSender: this.svc.group } : {}),
      });
    } catch (err) {
      agent.wanted = before;
      throw err;
    }
    this.showAgent(agent);
  }

  private async stopAgent(agent: AgentElsewhere, verb: 'kill' | 'interrupt'): Promise<void> {
    await this.dispatchStop(agent.jobId, agent.nodeId, verb);
    this.settle(agent, 'cancelled', agent.text);
    this.show();
  }

  private stopJob(lease: JobLeaseRecord): void {
    void this.dispatchStop(lease.jobId, lease.workerNodeId, 'kill').then(() => this.show()).catch(() => {});
  }

  /** The Stop is remembered, so it reaches a machine that is away as soon as it is back. */
  private async dispatchStop(jobId: string, nodeId: string, action: 'kill' | 'interrupt'): Promise<void> {
    await this.leases.dispatchControl({
      jobId,
      senderNodeId: this.me,
      action,
      reason: `fleet.${action}`,
      ...(this.svc.isPeerReachableOnMesh(nodeId) ? { meshSender: this.svc.group } : {}),
    });
  }

  /** The session of the agent was deleted or closed here. */
  private leave(agent: AgentElsewhere): void {
    if (!this.agents.delete(agent.jobId) || this.isClosing()) return;
    void this.dispatchStop(agent.jobId, agent.nodeId, 'kill').then(() => this.show()).catch(() => {});
    this.daemon.fleet.finishNode(`sub_${agent.sessionId}`, 'done', { allowOverwritePaused: true });
    this.daemon.releaseDelegatedChild(agent.sessionId);
    agent.onEnd?.(undefined);
  }

  private showStop(lease: JobLeaseRecord, text: string | undefined): void {
    if (!lease.sessionId.startsWith('workflow:')) {
      this.daemon.programActivities.showElsewhere(lease.sessionId, text);
      return;
    }
    const runId = lease.sessionId.slice('workflow:'.length);
    // The id of a step's job is `wf_<run>_<step>_<token>`.
    const stepId = lease.jobId.slice(`wf_${runId}_`.length, lease.jobId.lastIndexOf('_'));
    this.workflows()?.setStepWait(runId, stepId, text);
  }

  private showAgent(agent: AgentElsewhere): void {
    const label = this.labelOf(agent.nodeId);
    const isReachable = this.svc.isPeerReachableOnMesh(agent.nodeId);
    const text = agent.wanted === 'pause' ? (isReachable ? `Pausing on ${label}…` : `Pauses on ${label} as soon as it can be reached`)
      : agent.wanted === 'resume' ? (isReachable ? `Resuming on ${label}…` : `Resumes on ${label} as soon as it can be reached`)
        : agent.isPaused ? `Paused on ${label}` : undefined;
    this.daemon.programActivities.showElsewhere(agent.sessionId, text);
  }

  /** An agent that waits for an answer on its machine is shown as waiting here; the card stays there. */
  private showWaiting(agent: AgentElsewhere, isWaiting: boolean): void {
    if (isWaiting === agent.isWaiting) return;
    agent.isWaiting = isWaiting;
    const { daemon } = this;
    const session = daemon.sink.getSession(agent.sessionId);
    if (!session || session.status === 'closed') return;
    const now = daemon.clockNow();
    daemon.sink.commit([{
      sessionId: session.id,
      event: {
        type: 'session.updated',
        session: { ...session, status: isWaiting ? 'waiting_approval' : 'running', updatedAt: now },
      },
    }]);
    if (isWaiting) {
      const notice = this.waitNotice(agent.nodeId);
      daemon.engine.addNote({ sessionId: session.id, id: `rwait_${agent.jobId}_${now}`, text: `${notice}.`, tone: 'plain' });
      daemon.fleet.setAttention(`sub_${session.id}`, { reason: 'approval', detail: notice });
    } else {
      daemon.fleet.clearAttention(`sub_${session.id}`);
    }
  }

  private applyHeartbeat(beat: JobHeartbeatFrame): void {
    const agent = this.current(beat);
    if (!agent) return;
    this.showWaiting(agent, beat.waitingForUser === true);
    agent.isPaused = beat.paused === true;
    if (agent.wanted === (agent.isPaused ? 'pause' : 'resume')) agent.wanted = undefined;
    else if (agent.wanted && this.daemon.clockNow() - agent.askedAt > ASK_AGAIN_MS) void this.ask(agent, agent.wanted).catch(() => {});
    this.showAgent(agent);
  }

  private applyDelta(frame: JobDeltaFrame): void {
    const agent = this.current(frame);
    if (!agent) return;
    const { daemon } = this;
    if (frame.deltaKind === 'text') {
      const from = frame.metadata?.['from'];
      agent.text = (typeof from === 'number' ? agent.text.slice(0, from) : agent.text) + frame.content;
      this.write(agent, agent.text, 'streaming');
    }
    daemon.fleet.recordActivity(`sub_${agent.sessionId}`, {
      kind: frame.deltaKind === 'status' ? 'phase' : 'output-line',
      text: frame.content.slice(0, 160),
      at: frame.sentAt,
    });
  }

  private applyResult(frame: JobResultFrame): void {
    const agent = this.current(frame);
    if (!agent) return;
    const { daemon } = this;
    const result = frame.result && typeof frame.result === 'object' && !Array.isArray(frame.result)
      ? (frame.result as Record<string, unknown>)
      : undefined;
    let text = agent.text;
    if (typeof frame.result === 'string' && frame.result.trim()) text = frame.result;
    else if (typeof result?.['output'] === 'string' && result['output'].trim()) text = result['output'];
    else if (typeof result?.['summary'] === 'string' && result['summary'].trim() && !text) text = result['summary'];
    // Monotonic taint/exposure propagation back from remote worker result
    if (result && (result['exposed'] === true || Array.isArray(result['exposure']))) {
      const origin = `cluster-worker:${frame.workerNodeId}`;
      daemon.exposure.record(agent.sessionId, 'mcp', origin);
      if (text) daemon.policy.taintLedger.recordRead(agent.sessionId, 'mcp', origin, text);
    }
    if (!frame.ok && frame.error) text = [text, `[Remote worker error: ${frame.error}]`].filter(Boolean).join('\n\n');
    this.settle(agent, frame.ok ? 'sent' : 'failed', text, `On ${this.labelOf(agent.nodeId)}: ${frame.error ?? 'It failed there.'}`);
  }

  private applyExpiry(lease: JobLeaseRecord): void {
    const agent = this.current(lease);
    if (!agent) return;
    this.settle(agent, 'failed', [agent.text, this.lostNotice(agent.nodeId)].filter(Boolean).join('\n\n'), this.lostReason(agent.nodeId, 'this'));
  }

  private lostNotice(nodeId: string): string {
    return `[Remote worker "${this.labelOf(nodeId)}" disconnected before completing the delegated task. It may still be working on it.]`;
  }

  private current(of: { readonly jobId: string; readonly fencingEpoch: number }): AgentElsewhere | undefined {
    const agent = this.agents.get(of.jobId);
    return agent?.fencingEpoch === of.fencingEpoch && !this.isClosing() && this.daemon.sink.getSession(agent.sessionId) ? agent : undefined;
  }

  private write(agent: AgentElsewhere, content: string, deliveryState: 'streaming' | 'sent' | 'failed' | 'cancelled'): void {
    const { sink } = this.daemon;
    const now = this.daemon.clockNow();
    const message: MessageRecord = {
      id: agent.messageId, sessionId: agent.sessionId, role: 'assistant', content, deliveryState, createdAt: now, updatedAt: now,
    };
    sink.commit(sink.getMessage(message.id)
      ? [{ event: { type: 'message.upserted', message }, sessionId: agent.sessionId }]
      : sink.asNewestMessage(message));
  }

  /** The agent is over here. Whoever stopped it settles its node in the fleet. */
  private settle(agent: AgentElsewhere, state: 'sent' | 'failed' | 'cancelled', text: string, failure?: string): void {
    if (!this.agents.delete(agent.jobId)) return;
    const { daemon } = this;
    const session = daemon.sink.getSession(agent.sessionId);
    if (session) {
      if (text || state !== 'sent') this.write(agent, text, state);
      const latest = daemon.sink.getSession(agent.sessionId);
      if (latest && latest.status !== 'closed') {
        daemon.sink.commit([{
          sessionId: latest.id,
          event: { type: 'session.updated', session: { ...latest, activeTurnId: null, status: 'idle', updatedAt: daemon.clockNow() } },
        }]);
      }
    }
    if (state !== 'cancelled') {
      daemon.fleet.finishNode(`sub_${agent.sessionId}`, state === 'sent' ? 'done' : 'error', { allowOverwritePaused: true });
      daemon.programActivities.showElsewhere(agent.sessionId, undefined);
    }
    daemon.releaseDelegatedChild(agent.sessionId);
    agent.onEnd?.(state === 'failed' ? failure : undefined);
  }
}

export function stepText(result: unknown): string {
  return typeof result === 'string' ? result : JSON.stringify(result ?? '');
}
