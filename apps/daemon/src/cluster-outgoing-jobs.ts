/**
 * The agents and workflow steps of this machine that another of the user's machines works on. A Stop, Pause or
 * Resume reaches that machine as soon as it can be reached, and what is still to come is shown until then.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  failedReply, firstChars, ownTurnName, RefusedError, settleParts, unrefTimer, writtenOf,
  type MessageRecord, type SessionNote, type SessionRecord, type ToolActivitySummary,
} from '@goodvibes/contracts';
import { failedThere, heldBackThere, lostThere, stillComes, unlinkedThere } from '@goodvibes/contracts/remote-agent-status';
import type { FleetControlVerb, FleetProcessNode } from '@goodvibes/fleet';
import { elapsedMs, type CommitEntry } from '@goodvibes/kernel';
import type {
  ClusterJobLeaseManager,
  ClusterService,
  JobDeltaFrame,
  JobHeartbeatFrame,
  JobLeaseRecord,
  JobResultFrame,
} from '@goodvibes/mod-cluster';
import type { WorkflowEngine, WorkflowStepRunContext } from '@goodvibes/mod-workflows';
import { regularJob } from '@goodvibes/sandbox';
import { z } from 'zod';
import { requestPrincipalStorage } from './auth-principals.ts';
import {
  endedSteps, endOfTurn, FROM_AGENT, OUTPUTS_CALL, OutputsSchema, partsFor, readReplies, readStep, repliesOf, replyId, replyOf, stepHere, stepsGoingOn, underway,
  type KeptOutput, type OutputsWantedSchema, type ReplyThere, type StepThere,
} from './cluster-agent-replies.ts';
import { isRemoved, isSameProgram, programOf, ProgramOfAgentSchema, type ChatsElsewhere } from './remote-agent-chats.ts';
import type { ClusterBridgeDaemonPort } from './cluster-bridges.ts';
import { readPlaces } from './cluster-job-origin.ts';
import { machineName } from './mesh-request-client.ts';
import { isAdminPrincipal } from './principal-isolation.ts';
import { noteReadOutside } from './workflow-sources.ts';

/** So long the other machines have to be heard of again after this one was off, asleep or frozen. */
const AFTER_AWAY_MS = 60_000;
const SWEEP_MS = 10_000;
const ASK_AGAIN_MS = 3_000;
/** A machine with an earlier version says nothing about a job it does not run. */
const UNANSWERED_STOP_MS = 10 * 60_000;
const KEPT_STOP_MS = 7 * 24 * 60 * 60_000;
/** A clock can be set right while GoodVibes runs, so how far two are apart is measured again. */
const MEASURED_FOR_MS = 60_000;
const SAME_CLOCK_MS = 1_000;
/** Begins what an agent's message says while the link is off, and goes again when the link is back. */
const LINK_IS_OFF = '[The link to the other machines is off.';
/** Begins the ids of the messages that were sent to an agent in the middle of this work, here and on its machine. */
export const toAgentIn = (jobId: string): string => `rsteer_${jobId}_`;

/** Begins the ids of the messages that an agent has written to another one and that this one reads after what it is at. */
export const TOLD = 'told_';
/** Begins the id of the note that says which agent here still gets the result. */
const RESULT_FOR = 'rtold_';
/** Begins the id of the message that brings that agent the result. */
const LATE_RESULT = 'rlater_';
/** So much of the result is in that message. Of a longer one there is the beginning, the end and a file with all of it. */
export const MAX_SHOWN_CHARS = 32 * 1024;
export const BETWEEN_REPLIES = '\n\n';
/** For an agent here that waited for one whose machine was lost. */
export const RESULT_TO_COME = '[If its result arrives after all, you get it as a message.]';

/** Whether the agent that wrote this counts as failed here and its result can still come. */
const isResultToCome = ({ deliveryState, error }: MessageRecord): boolean =>
  deliveryState === 'failed' && error !== undefined && stillComes(error);

/** Begins the id of a job with which an agent goes on after it had ended. */
export const MORE_WORK = 'cmore_';

/** Whoever goes on with an agent gets the result of that work from it, so the note is about one job. Up to 4.5.0 it didn't say which. */
const resultFor = (jobId: string | undefined, parentSessionId: string): string => `${RESULT_FOR}${jobId === undefined ? '' : `${jobId}_`}${parentSessionId}`;

/** The agent here that is still to get the result of this job, if that is what the note says. */
function waitsForResult({ id }: SessionNote, jobId: string): string | undefined {
  const [, of, parentSessionId] = /^rtold_(?:(c(?:job|more)_[^_]+)_)?(.+)$/.exec(id) ?? [];
  return (of ?? (jobId.startsWith(MORE_WORK) ? undefined : jobId)) === jobId ? parentSessionId : undefined;
}

const lastOfAgent = (sink: ClusterBridgeDaemonPort['sink'], sessionId: string): MessageRecord | undefined =>
  sink.lastMessage(sessionId, ({ id }) => id.startsWith(FROM_AGENT));

/** Keeps that an agent here was told that the one it waits for was lost. False when that one is over. */
export function tellMayStillFinish({ sink, engine }: Pick<ClusterBridgeDaemonPort, 'sink' | 'engine'>, parentSessionId: string, sessionId: string): boolean {
  const written = lastOfAgent(sink, sessionId);
  if (!written || !mayStillFinish(written)) return false;
  engine.addNote({
    sessionId,
    id: resultFor(replyOf(written.id)?.jobId, parentSessionId),
    text: 'The agent that started this one was told. It gets the result when it arrives.',
    tone: 'plain',
  });
  return true;
}

/** Whether the agent counts as over here only because its machine can't be reached, or the link is off, and may still finish. */
export const mayStillFinish = (written: MessageRecord): boolean => isResultToCome(written) || written.content.includes(LINK_IS_OFF);

/** By what the assistant knows the end of the work of one of its agents. `of` is the job on another machine, or the reply. */
export const endOfAgent = (agentId: string, of: string): string => `agent:${agentId}:${of}`;

/** Whether what becomes of the agent is told to the one that started it where its result comes in. */
export function isToldLater(sink: ClusterBridgeDaemonPort['sink'], sessionId: string, parentSessionId: string): boolean {
  const jobId = replyOf(lastOfAgent(sink, sessionId)?.id)?.jobId ?? '';
  return sink.listNotes(sessionId).some((note) => waitsForResult(note, jobId) === parentSessionId);
}

/** Begins the id of a step's job that went to a machine over its access token, and not over the link. */
const OVER_TOKEN = 'wt_';
export const isOverToken = ({ jobId }: JobLeaseRecord): boolean => jobId.startsWith(OVER_TOKEN);

/** One try of a step on another machine. */
interface StepTry {
  readonly runId: string;
  readonly stepId: string;
  readonly fencingToken: number;
}

const idOf = (step: StepTry): string => `${step.runId}_${step.stepId}_${step.fencingToken}`;
const markOf = (token: string): string => createHash('sha256').update(token).digest('hex').slice(0, 8);

/**
 * The id of the job for it: also says which way it went, over the link or with an access token. Only that way, and with
 * the same token, its machine can tell what became of it.
 */
export const stepJobId = (step: StepTry, token: string | null): string =>
  (token === null ? `wf_${idOf(step)}` : `${OVER_TOKEN}${idOf(step)}.${markOf(token)}`);

export const wentWith = (lease: JobLeaseRecord, token: string): boolean => lease.jobId.endsWith(`.${markOf(token)}`);

/** The job of it, whichever way it went. */
export const jobOfStep = (leases: ClusterJobLeaseManager, step: StepTry): JobLeaseRecord | undefined =>
  leases.getLease(stepJobId(step, null))
  ?? leases.listLeases({ sessionId: `workflow:${step.runId}` })
    .find(({ jobId }) => jobId.slice(0, jobId.lastIndexOf('.')) === `${OVER_TOKEN}${idOf(step)}`);

/** What connects this machine with the others, from when the link is turned on until it is turned off. */
export interface ClusterLink {
  readonly svc: ClusterService;
  readonly leases: ClusterJobLeaseManager;
  /** Tells a machine over its access token to stop a step. False when it can't be reached at the moment. */
  readonly stopOverToken: (lease: JobLeaseRecord) => Promise<boolean>;
}

/** One reply of an agent there, with the message here that shows it. */
interface ReplyHere {
  readonly messageId: string;
  /** The turn it belongs to there; one with an earlier version doesn't tell. */
  turnId?: string | undefined;
  /** Where its text begins in all the agent has written. */
  startsAt: number;
  /** Its machine has told of it. */
  isNoted?: boolean | undefined;
}

export interface AgentElsewhere {
  readonly jobId: string;
  readonly sessionId: string;
  readonly remoteSessionId: string;
  readonly nodeId: string;
  readonly fencingEpoch: number;
  /**
   * The turn of the reply to a message that was written in the chat here, which begins and ends here like one of this
   * machine. None once it is over, and none for the work an agent begins with.
   */
  turnId?: string | undefined;
  /** All the agent has written. */
  text: string;
  /** The replies it has begun, as far as is known here; none before the first word of it. */
  readonly replies: ReplyHere[];
  /** How much of the text its messages here hold, while the last one is still being written. */
  writtenTo?: number | undefined;
  /** Set while the agent waits for an answer on its machine. */
  isWaiting: boolean;
  isPaused: boolean;
  /** A Pause or Resume its machine has not followed yet. */
  wanted?: 'pause' | 'resume' | undefined;
  askedAt: number;
  /** What its machine has said last of its program and its model. */
  worksWith?: unknown;
  /** How often GoodVibes was restarted there and the agent went on after that, as far as is known here. */
  restarts?: number | undefined;
  /** The session has gone on here while the agent could not be followed: it only gets what the agent writes. */
  readonly isBeside?: boolean | undefined;
  /** Told once when the agent is over here, with what went wrong if anything did. */
  readonly onEnd?: ((failure: string | undefined) => void) | undefined;
}

/** Why an agent did not get to its end, as far as is known here. */
interface FailureElsewhere {
  readonly reason: string;
  /** The user has stopped it on its machine. */
  readonly isStopped?: boolean | undefined;
  /** Only its machine is lost, or can't hand the result over yet. */
  readonly isResultToCome?: boolean | undefined;
}

/** How the last message of an agent stands here. With `left` the agent goes on there, and is not followed for now. */
type MessageState = 'streaming' | 'left' | 'sent' | 'failed' | 'cancelled';

interface WrittenWith {
  readonly whole?: readonly ReplyThere[] | undefined;
  readonly failure?: FailureElsewhere | undefined;
}

/** What the machine of an agent has told at the end of its work. */
interface ToldAtEnd {
  /** Its replies with all their steps. */
  readonly whole?: readonly ReplyThere[] | undefined;
  /** The ids of the messages that reached it in the middle of its work. */
  readonly heard?: unknown;
}

/** How a reply ended after which the agent has begun another one. */
function endOf(
  known: MessageRecord | undefined, whole: ReplyThere | undefined, content: string,
): Pick<MessageRecord, 'deliveryState' | 'isCutOff' | 'isSteered'> & Partial<Pick<MessageRecord, 'content' | 'error'>> {
  const error = whole ? whole.error : known && !isResultToCome(known) && known.deliveryState === 'failed' ? known.error : undefined;
  if (error) return { deliveryState: 'failed', content: failedReply(content, error).content, error };
  if (!whole) return known?.deliveryState === 'cancelled' ? { deliveryState: 'cancelled', ...(known.isCutOff ? { isCutOff: true } : {}) } : { deliveryState: 'sent' };
  const { isCancelled, isCutOff, isSteered } = whole;
  return { deliveryState: isCancelled ? 'cancelled' : 'sent', ...(isCutOff ? { isCutOff } : {}), ...(isSteered ? { isSteered } : {}) };
}

/** A workflow step here that waits for what another machine makes of it. */
interface StepElsewhere {
  readonly lease: JobLeaseRecord;
  readonly context: WorkflowStepRunContext;
  readonly resolve: (text: string) => void;
  readonly reject: (reason: Error) => void;
  /** When its machine last said that it works on the step, or was still away. */
  heardAt: number;
  /** Its machine is done with it and needs an update to hand the text over. */
  comesWithUpdate?: boolean | undefined;
}

export class JobsElsewhere {
  private readonly agents = new Map<string, AgentElsewhere>();
  /** These go on waiting while the link is off. */
  private readonly steps = new Map<string, StepElsewhere>();
  /** Since when a machine that can be reached has been asked to stop a job without a word about it. */
  private readonly unansweredSince = new Map<string, number>();
  /** The jobs whose machine is being told over its access token to stop them. */
  private readonly beingStopped = new Set<string>();
  /** Those whose machine could not be reached when it was told last. */
  private readonly notStopped = new Set<string>();
  private readonly detach: Array<() => void> = [];
  /** The agents here that were given a result just now, by their session. */
  private readonly answered = new Set<string>();
  /** The jobs of agents whose machine was lost and may have finished them since. */
  private readonly lost = new Map<string, JobLeaseRecord>();
  /** How far the clock of this machine is ahead of those of the others, measured since `since`. */
  private readonly clocks = new Map<string, { ahead: number; since: number }>();
  private lastSweepAt = elapsedMs();
  /** The last look failed, such as on a full disk, so what was heard of the others meanwhile may not be stored. */
  private isBehind = false;

  /** `link` is the last one there was while the link is off. */
  constructor(
    private readonly daemon: ClusterBridgeDaemonPort,
    private readonly workflows: () => WorkflowEngine | null,
    private readonly chats: ChatsElsewhere,
    private link: ClusterLink,
  ) {}

  /** The link is on. */
  connect(link: ClusterLink): void {
    this.link = link;
    this.lastSweepAt = elapsedMs();
    const { daemon } = this;
    const { leases } = link;
    this.detach.push(
      leases.onDelta((frame) => this.applyDelta(frame)),
      leases.onResult((frame) => {
        this.applyStepResult(frame);
        return this.applyResult(frame);
      }),
      leases.onHeartbeat((beat) => this.applyHeartbeat(beat)),
      leases.onExpired((lease) => {
        this.applyExpiry(lease);
        this.takeStep(lease)?.reject(this.stepLost(lease));
      }),
      leases.onStopped((lease) => this.showStop(lease, undefined)),
      daemon.sink.subscribe(({ event }) => {
        if (this.agents.size === 0) return;
        const gone = event.type === 'session.deleted' ? event.sessionId
          : event.type === 'session.updated' && event.session.status === 'closed' ? event.session.id : undefined;
        for (const agent of [...this.agents.values()]) if (agent.sessionId === gone) queueMicrotask(() => this.leave(agent));
      }),
    );
    leases.takesUpAgain = (lease) => this.takeUpAgain(lease);
    const look = regularJob('Looking after the work that other machines do for this one', () => { this.sweep(); });
    const timer = setInterval(() => { this.isBehind = !look(); }, SWEEP_MS);
    unrefTimer(timer);
    this.detach.push(() => clearInterval(timer));
  }

  /** The link was turned off, or GoodVibes ends. What the other machines work on goes on there. */
  disconnect(): void {
    for (const detach of this.detach.splice(0)) detach();
    if (this.isClosing()) {
      this.agents.clear();
      return;
    }
    for (const agent of [...this.agents.values()]) this.letGo(agent);
    for (const { lease, context } of this.steps.values()) {
      context.onWaiting?.(`The link to the other machines is off. ${this.labelOf(lease.workerNodeId)} goes on with this step.`);
    }
  }

  /** The agent goes on there, and what it writes comes here when the link is on again. */
  private letGo(agent: AgentElsewhere): void {
    const { daemon } = this;
    this.agents.delete(agent.jobId);
    const label = this.labelOf(agent.nodeId);
    const doing = agent.isPaused ? 'is paused' : agent.isWaiting ? 'waits for your answer' : 'keeps working';
    agent.text = [
      agent.text,
      `${LINK_IS_OFF} The agent ${doing} on ${label}, and what it writes arrives here when the link is on again.]`,
    ].filter(Boolean).join(BETWEEN_REPLIES);
    this.write(agent, 'left');
    const node = daemon.fleet.getProcessNode(`sub_${agent.sessionId}`);
    if (node?.needsAttention) daemon.fleet.clearAttention(node.id);
    if (node) daemon.fleet.upsertNode({ id: node.id, label: node.label, kind: node.kind, status: 'idle' });
    this.say(agent.sessionId, undefined);
    this.setIdle(agent);
    daemon.releaseDelegatedChild(agent.sessionId);
    this.endTurn(agent);
    agent.onEnd?.(`The link to the other machines was turned off here while ${label} worked on this. It goes on there.`);
  }

  /** The link is on again, or GoodVibes was started: goes on following what other machines work on. */
  restore(): void {
    const { daemon, leases } = this;
    leases.extendLeases(AFTER_AWAY_MS);
    for (const { context } of this.steps.values()) context.onWaiting?.(undefined);
    for (const lease of [...leases.listLeases({ status: 'active' }), ...leases.listLeases({ status: 'paused' })]) {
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
    if (!session || session.status === 'closed') return false;
    // One that was stopped here is over.
    if (repliesOf(this.daemon.sink.listMessages(session.id), lease.jobId, lease.claimedAt).at(-1)?.deliveryState !== 'failed') return false;
    this.lost.delete(lease.jobId);
    this.takeUp(session, lease);
    return true;
  }

  private takeUp(session: SessionRecord, lease: JobLeaseRecord): AgentElsewhere {
    const { daemon } = this;
    const { jobId } = lease;
    const node = daemon.fleet.getProcessNode(`sub_${session.id}`);
    const messages = daemon.sink.listMessages(session.id).filter(({ id }) => !id.startsWith(toAgentIn(jobId)));
    const written = repliesOf(messages, jobId, lease.claimedAt);
    // Without a word of the agent yet there is only its task.
    const newestId = written.at(-1)?.id ?? this.chats.work(jobId)?.messageIds.at(-1);
    const at = messages.findLastIndex(({ id }) => id === newestId);
    // A chat that is just going back does not wait for the agent.
    const isBeside = session.status !== 'idle' || daemon.engine.isHeld(session.id) || messages.length > Math.max(at, 0) + 1;
    const last = written.at(-1);
    // Only the end of GoodVibes has cut it off here.
    const goesOn = jobId.startsWith(MORE_WORK) && !isBeside && last?.deliveryState === 'cancelled';
    const agent: AgentElsewhere = {
      jobId,
      sessionId: session.id,
      remoteSessionId: node?.remoteSessionId ?? jobId,
      nodeId: lease.workerNodeId,
      fencingEpoch: lease.fencingEpoch,
      text: '',
      replies: [],
      isWaiting: false,
      isPaused: false,
      askedAt: 0,
      ...(goesOn && last.turnId !== undefined ? { turnId: last.turnId } : {}),
      ...(isBeside ? { isBeside } : {}),
    };
    for (const message of written) {
      const startsAt = agent.text === '' ? 0 : agent.text.length + BETWEEN_REPLIES.length;
      // Of those without a word there is no message.
      while (agent.replies.length < (replyOf(message.id)?.reply ?? 0)) agent.replies.push({ messageId: replyId(jobId, agent.replies.length), startsAt });
      agent.replies.push({ messageId: message.id, turnId: message.turnId, startsAt });
      agent.text = [agent.text, message === last ? withoutNotice(writtenOf(message)) : writtenOf(message)].filter(Boolean).join(BETWEEN_REPLIES);
    }
    const depth = daemon.delegationDepth.get(session.id);
    if (!isBeside && depth !== undefined) daemon.markDelegatedChild(session.id, depth);
    this.begin(agent, node?.label ?? session.title, node?.parentId);
    if (written.length > 0) this.write(agent, 'streaming');
    return agent;
  }

  /** Shows an agent of this machine as working on another one. */
  begin(agent: AgentElsewhere, label: string, parentNodeId: string | undefined): void {
    const { daemon } = this;
    this.agents.set(agent.jobId, agent);
    const session = daemon.sink.getSession(agent.sessionId);
    if (!session) return;
    this.showRow(agent, session, label, parentNodeId);
    if (agent.isBeside) return;
    const running: SessionRecord = { ...session, status: 'running' };
    if (agent.turnId !== undefined && agent.replies.length === 0) {
      agent.replies.push({ messageId: replyId(agent.jobId, 0), turnId: agent.turnId, startsAt: 0 });
      agent.writtenTo = 0;
    }
    daemon.sink.commit(this.beginningOfTurn(agent, running)
      ?? [{ sessionId: session.id, event: { type: 'session.updated', session: { ...running, updatedAt: daemon.clockNow() } } }]);
  }

  /** Its row in the list of agents. */
  private showRow(agent: AgentElsewhere, session: SessionRecord, label: string, parentNodeId: string | undefined): void {
    const { daemon } = this;
    const id = `sub_${session.id}`;
    const { driverId } = session;
    const row = daemon.fleet.getProcessNode(id);
    const parentId = row?.parentId ?? parentNodeId;
    // What did the work before, and where, can't be changed in a row.
    if (row && (row.driverId !== driverId || row.hostNodeId !== agent.nodeId || row.remoteSessionId !== agent.remoteSessionId)) daemon.fleet.removeNode(id);
    daemon.fleet.upsertNode({
      id,
      ...(parentId ? { parentId } : {}),
      sessionId: session.id,
      kind: 'subagent',
      driverId,
      label,
      status: 'running',
      isBackgroundService: false,
      hostNodeId: agent.nodeId,
      remoteSessionId: agent.remoteSessionId,
      fencingToken: agent.fencingEpoch,
    });
  }

  /** For all who wait for a reply in this chat, it begins here too. Undefined when nobody can wait for one. */
  private beginningOfTurn({ jobId, turnId, replies }: AgentElsewhere, session: SessionRecord, goesOnFrom?: string): CommitEntry[] | undefined {
    const { messageId } = replies.at(-1) ?? {};
    if (turnId === undefined || messageId === undefined) return undefined;
    const { sink } = this.daemon;
    const sessionId = session.id;
    const known = sink.getMessage(messageId);
    const above = known?.parentId === undefined ? undefined : sink.getMessage(known.parentId);
    const asked = above?.role === 'user' ? above : sink.getMessage(this.chats.work(jobId)?.messageIds.at(-1) ?? '');
    if (!asked) return undefined;
    const { branchId } = asked;
    const isLeaf = !known && (session.activeLeafId !== undefined || branchId !== undefined);
    return [
      {
        sessionId,
        event: {
          type: 'turn.started', sessionId, turnId, driverId: session.driverId, userMessageId: asked.id, assistantMessageId: messageId,
          ...(branchId ? { branchId } : {}), ...(goesOnFrom ? { goesOnFrom } : {}),
        },
      },
      // What there is of it already stays.
      ...(known ? [{ sessionId, event: { type: 'message.upserted' as const, message: known } }] : []),
      // The agent works on another machine, so a restart of this one cuts nothing off.
      { sessionId, event: { type: 'session.updated', session: { ...session, activeTurnId: null, ...(isLeaf ? { activeLeafId: messageId } : {}), updatedAt: this.daemon.clockNow() } } },
    ];
  }

  /** The agent has begun a reply in another turn there: so it is here too. */
  private followTurn(agent: AgentElsewhere): void {
    const { turnId, replies, sessionId } = agent;
    const { sink } = this.daemon;
    const newest = replies.at(-1);
    const session = sink.getSession(sessionId);
    if (turnId === undefined || newest?.turnId === undefined || newest.turnId === turnId || !session) return;
    const before = sink.getMessage(replies.findLast((reply) => reply.turnId === turnId)?.messageId ?? '');
    const goesOn = before?.deliveryState === 'cancelled';
    agent.turnId = newest.turnId;
    sink.commit([
      ...(before ? endingWith(turnId, before, goesOn) : []),
      ...this.beginningOfTurn(agent, session, goesOn ? turnId : undefined) ?? [],
    ]);
  }

  /** Whoever waits for the reply has it with this. */
  private endTurn(agent: AgentElsewhere): void {
    const { turnId, replies } = agent;
    const { sink } = this.daemon;
    const last = turnId === undefined ? undefined : sink.getMessage(replies.at(-1)?.messageId ?? '');
    agent.turnId = undefined;
    if (turnId !== undefined && last) sink.commit(endingWith(turnId, last, false));
  }

  /** The turn that an agent on another machine replies in, in a chat of this one. */
  turnOf(sessionId: string): string | undefined {
    return this.agentOf(sessionId)?.turnId;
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

  /** Whether what goes on in this session is the work of an agent on another machine. */
  has(sessionId: string): boolean {
    const agent = this.agentOf(sessionId);
    return agent !== undefined && !agent.isBeside;
  }

  /** Follows a Stop, Pause, Resume or message for an agent's node. */
  async control(node: FleetProcessNode, verb: FleetControlVerb, text: string | undefined): Promise<void> {
    const agent = (node.sessionId === undefined ? undefined : this.agentOf(node.sessionId))
      ?? [...this.agents.values()].find(({ remoteSessionId }) => remoteSessionId === node.remoteSessionId);
    if (!agent) {
      throw new Error('This agent does not work on another machine any more.');
    }
    if (verb === 'kill' || verb === 'interrupt') await this.stopAgent(agent, verb);
    else if (verb === 'steer') await this.tell(agent, text?.trim() ?? '', isAdminPrincipal(requestPrincipalStorage.getStore()));
    else await this.ask(agent, verb);
  }

  /** The work that the agent of this session does there. */
  leaseOf(sessionId: string): JobLeaseRecord | undefined {
    const agent = this.agentOf(sessionId);
    return (agent && this.leases.getLease(agent.jobId)) ?? undefined;
  }

  /** Another agent tells one at work there something. False when it can't go there now, and is read after what that one is at. */
  async tellFromAgent(sessionId: string, text: string, id: string): Promise<boolean> {
    const agent = this.agentOf(sessionId);
    return agent !== undefined && this.tell(agent, text, false, id);
  }

  /** A message to an agent at work. What can't go there now is read next, as one that is written in its chat. */
  private async tell(agent: AgentElsewhere, text: string, isByUser: boolean, id = randomUUID().slice(0, 12)): Promise<boolean> {
    const messageId = `${toAgentIn(agent.jobId)}${id}`;
    if (isByUser) this.chats.noteByUser(agent.sessionId, messageId);
    if (!this.svc.isPeerReachableOnMesh(agent.nodeId)) {
      this.daemon.engine.sendMessage(agent.sessionId, text, { explicitOwnerTurn: isByUser, ...(isByUser ? {} : { messageId: `${TOLD}${id}` }) });
      return false;
    }
    await this.leases.dispatchControl({
      jobId: agent.jobId,
      senderNodeId: this.me,
      action: 'steer',
      steerMessage: text,
      steerId: messageId,
      isByUser,
      ...(isByUser ? {} : { readFrom: readPlaces(this.daemon.exposure.get(agent.sessionId)) }),
      reason: 'fleet.steer',
      meshSender: this.svc.group,
    });
    this.showSent(agent, messageId, text);
    return true;
  }

  /** The Stop of a session whose agent works on another machine; false when it does not work on one. */
  stop(sessionId: string): boolean {
    const agent = this.agentOf(sessionId);
    if (!agent || agent.isBeside) return false;
    const { fleet } = this.daemon;
    void fleet.interruptNodeAsync(`sub_${sessionId}`).catch(() => undefined).then(async (node) => {
      if (this.agents.get(agent.jobId) === agent) await this.stopAgent(agent, 'interrupt');
      if (!this.isClosing()) fleet.noteStoppedByUser(node);
    }).catch(() => {});
    return true;
  }

  /**
   * Waits for a step another machine has. It is over there when the workflow is cancelled here. While that machine is
   * away the step waits for it to come back; when it is back and knows nothing of the step, the step is not run again.
   */
  async awaitStep(
    lease: JobLeaseRecord,
    signal: AbortSignal | undefined,
    context: WorkflowStepRunContext,
    mayStop: () => boolean,
  ): Promise<string> {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    this.steps.set(lease.jobId, { lease, context, resolve, reject, heardAt: this.daemon.clockNow() });
    const onAbort = (): void => {
      if (!this.takeStep(lease)) return;
      reject(new Error('Workflow cancelled'));
      if (mayStop()) this.stopJob(lease);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await promise;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** The step that waits for this job, which is over with that. */
  private takeStep(job: { readonly jobId: string; readonly fencingEpoch: number }): StepElsewhere | undefined {
    const step = this.steps.get(job.jobId);
    if (step?.lease.fencingEpoch !== job.fencingEpoch) return undefined;
    this.steps.delete(job.jobId);
    step.context.onWaiting?.(undefined);
    return step;
  }

  private applyStepResult(frame: JobResultFrame): void {
    const step = this.takeStep(frame);
    if (!step) return;
    const text = this.stepText(frame.result, step.context);
    if (frame.ok) step.resolve(text);
    else step.reject(this.stepFailed(frame));
  }

  /** Why a step failed there. One that was given up there is not tried again here either. */
  stepFailed({ result, error = 'The step failed there.' }: { readonly result?: unknown; readonly error?: string | undefined }): Error {
    const isGivenUp = typeof result === 'object' && result !== null && 'isGivenUp' in result && result.isGivenUp === true;
    return isGivenUp ? new RefusedError('STEP_GIVEN_UP', error) : new Error(error);
  }

  /** What a step has written. The steps after it go on from what it has read there. */
  stepText(result: unknown, context: WorkflowStepRunContext): string {
    const { output, exposed } = StepResultSchema.parse(result);
    if (exposed) noteReadOutside(this.daemon.sink, context.runId, context);
    return output;
  }

  /** The step may be done there in part or in full; its machine is to leave it when it can be reached again. */
  stepLost(lease: JobLeaseRecord): Error {
    const reason = this.stepLostReason(lease);
    // One that went there over an access token is only lost when its machine has nothing left of it, or there is no way to it.
    if (!isOverToken(lease)) {
      this.leases.requestStop(lease.jobId);
      queueMicrotask(() => this.show());
    }
    return Object.assign(new Error(reason), { code: 'REMOTE_STEP_LOST' });
  }

  private stepLostReason(lease: JobLeaseRecord): string {
    const { jobId, workerNodeId } = lease;
    const label = this.labelOf(workerNodeId);
    if (isOverToken(lease)) {
      return this.svc.coordinator.listNodes().some(({ id }) => id === workerNodeId)
        ? `${label} can't tell any more what became of this step. It may be done there in part or in full, so it was not run again.`
        : 'The machine that worked on this step is not in the list of machines any more. The step may be done there in part or in full, so it was not run again.';
    }
    const isRemoved = this.isRemoved(workerNodeId);
    if (this.leases.isUnconfirmed(jobId)) {
      return `${label} ${isRemoved ? 'is not linked with this machine any more' : 'could not be reached any more'}. It had not said yet whether this step arrived there, so it was not run again.`;
    }
    if (isRemoved) return `${label} is not linked with this machine any more. It worked on this step, which may be done there in part or in full, so it was not run again.`;
    return `${label} could not be reached any more while it worked on this step. It may be done there in part or in full, so it was not run again.`;
  }

  waitNotice(nodeId: string): string {
    return `Waits for your answer on ${this.labelOf(nodeId)}`;
  }

  labelOf(nodeId: string): string {
    return machineName(this.svc, nodeId);
  }

  /** What steps of an agent gave back that are kept where it has worked on this job. When that can't be fetched, the error says why and where it is. */
  async outputsOf(jobId: string, wanted: z.infer<typeof OutputsWantedSchema>): Promise<readonly KeptOutput[]> {
    const nodeId = this.leases.getLease(jobId)?.workerNodeId;
    if (nodeId === undefined) throw new Error('It is only kept on the machine the agent worked on, and that one is not known here any more.');
    const label = this.labelOf(nodeId);
    if (this.detach.length === 0) throw new Error(`The link to the other machines is off, and it is only kept on ${label}.`);
    if (this.isRemoved(nodeId)) throw new Error(`${label} is not linked with this machine any more, and it is only kept there.`);
    try {
      return OutputsSchema.parse(await this.svc.known.call(nodeId, OUTPUTS_CALL, wanted));
    } catch (err) {
      if (err instanceof RefusedError && err.code === 'LINK_LOST') throw new RefusedError('LINK_LOST', `${label} can't be reached right now, and it is only kept there.`);
      throw err;
    }
  }

  /** This machine was asleep or frozen itself: nothing could be heard of the others meanwhile. */
  noticeOwnAbsence(): void {
    // When only the clock was set, no time has passed, and what goes by the clock is put right now.
    this.svc.group.time.look();
    if (this.isBehind || elapsedMs() - this.lastSweepAt > 2.5 * SWEEP_MS) this.leases.extendLeases(AFTER_AWAY_MS);
    this.isBehind = false;
    this.lastSweepAt = elapsedMs();
  }

  /** The clock of this computer was set. How long ago everything was stays the same. */
  clockSetForward(by: number): void {
    if (by === 0) return;
    this.leases.clockSetForward(by);
    for (const step of this.steps.values()) step.heardAt += by;
    for (const agent of this.agents.values()) agent.askedAt += by;
    for (const [jobId, since] of this.unansweredSince) this.unansweredSince.set(jobId, since + by);
    this.clocks.clear();
  }

  /**
   * Something has come from a machine with an earlier version, which it sent at `sentAt` by its own clock. What was on its way
   * for the shortest time tells best how far the two clocks are apart. The others say it themselves.
   */
  noticeClock(nodeId: string, sentAt: number | undefined): void {
    if (sentAt === undefined) {
      this.clocks.delete(nodeId);
      return;
    }
    const now = Date.now();
    const known = this.clocks.get(nodeId);
    if (!known || now - known.since > MEASURED_FOR_MS || now - sentAt < known.ahead) this.clocks.set(nodeId, { ahead: now - sentAt, since: now });
  }

  /** How far the clock of this machine is ahead of that one. Those that go by the same time differ by less than something is on its way. */
  private aheadOf(nodeId: string): number {
    const ahead = this.clocks.get(nodeId)?.ahead ?? this.svc.clocks.aheadOf(nodeId) ?? 0;
    return Math.abs(ahead) < SAME_CLOCK_MS ? 0 : ahead;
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
      if (lease.workerNodeId !== nodeId || isOverToken(lease)) continue;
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
    this.chats.look();
  }

  /** Gives up the jobs that have not been heard of in time, and returns the machines that had them. */
  sweep(): readonly string[] {
    this.noticeOwnAbsence();
    if (this.isClosing()) return [];
    for (const agent of [...this.agents.values()]) {
      if (this.isRemoved(agent.nodeId)) this.leases.giveUp(agent.jobId);
      // What is paused, or is to begin, be paused or be resumed once its machine is back, is not given up meanwhile.
      else if (agent.isPaused || agent.wanted || this.isStillToBegin(agent)) this.leases.extendLeases(AFTER_AWAY_MS, agent.jobId);
      else if (this.leases.isResultHeldBack({ jobId: agent.jobId, workerNodeId: agent.nodeId }) === undefined) this.leases.extendLeases(2 * SWEEP_MS, agent.jobId);
    }
    for (const lease of [...this.lost.values()]) if (this.leases.isResultHeldBack(lease)) this.tellUpdateBringsIt(lease);
    const now = this.daemon.clockNow();
    for (const step of [...this.steps.values()]) this.waitForStep(step, now);
    const expired = this.leases.reclaimExpiredLeases().filter((lease) => lease.ownerNodeId === this.me);
    const toTell = new Set([...this.agents.values()].filter((agent) => agent.wanted).map((agent) => agent.nodeId));
    for (const lease of this.leases.listPendingStops(this.me)) {
      const since = this.unansweredSince.get(lease.jobId);
      const isOver = (!isOverToken(lease) && this.isRemoved(lease.workerNodeId))
        || now - lease.updatedAt > KEPT_STOP_MS
        || (since !== undefined && now - since > UNANSWERED_STOP_MS);
      if (isOver) {
        this.unansweredSince.delete(lease.jobId);
        this.notStopped.delete(lease.jobId);
        this.leases.settleStop(lease.jobId);
      } else if (isOverToken(lease)) {
        void this.stopOverToken(lease);
      } else {
        toTell.add(lease.workerNodeId);
      }
    }
    for (const nodeId of toTell) this.reached(nodeId);
    this.show();
    this.chats.look();
    return [...new Set(expired.map((lease) => lease.workerNodeId))];
  }

  /** The job goes to its machine when that one can be reached: all of a long one, and any that an agent goes on with. */
  private isStillToBegin({ jobId, nodeId }: AgentElsewhere): boolean {
    return this.leases.isClaimOnTheWay(jobId)
      || (jobId.startsWith(MORE_WORK) && !this.svc.isPeerReachableOnMesh(nodeId) && this.leases.isUnconfirmed(jobId));
  }

  /** A step goes on when its machine is back, so it is not given up before that. */
  private waitForStep(step: StepElsewhere, now: number): void {
    const { jobId, workerNodeId } = step.lease;
    if (this.isRemoved(workerNodeId)) {
      this.leases.giveUp(jobId);
      return;
    }
    const isUpdated = this.leases.takesParts(workerNodeId) === true;
    if (!isUpdated && (step.comesWithUpdate || this.leases.isResultHeldBack(step.lease))) {
      step.comesWithUpdate = true;
      step.heardAt = now;
      step.context.onWaiting?.(heldBackThere(this.labelOf(workerNodeId), true));
    } else if (step.comesWithUpdate) {
      step.comesWithUpdate = false;
      step.context.onWaiting?.(undefined);
    } else if (!this.svc.isPeerReachableOnMesh(workerNodeId)) {
      step.heardAt = now;
      step.context.onWaiting?.(this.awayNotice(workerNodeId));
    }
    if (now - step.heardAt < AFTER_AWAY_MS) this.leases.extendLeases(2 * SWEEP_MS, jobId);
  }

  awayNotice(nodeId: string): string {
    return `${this.labelOf(nodeId)} can't be reached. This step goes on there when it is back.`;
  }

  private isRemoved(nodeId: string): boolean {
    return isRemoved(this.svc, nodeId);
  }

  /** Shows for every agent and step what its machine still has to do. */
  show(): void {
    if (this.isClosing()) return;
    for (const agent of this.agents.values()) this.showAgent(agent);
    for (const lease of this.leases.listPendingStops(this.me)) {
      const label = this.labelOf(lease.workerNodeId);
      const isReachable = isOverToken(lease) ? !this.notStopped.has(lease.jobId) : this.svc.isPeerReachableOnMesh(lease.workerNodeId);
      if (!isReachable) this.unansweredSince.delete(lease.jobId);
      this.showStop(lease, isReachable ? `Stopping on ${label}…` : `Stops on ${label} as soon as it can be reached`);
    }
  }

  private get svc(): ClusterService {
    return this.link.svc;
  }

  private get leases(): ClusterJobLeaseManager {
    return this.link.leases;
  }

  private get me(): string {
    return this.svc.group.nodeId;
  }

  private isClosing(): boolean {
    return this.daemon.live.daemonStopped || this.daemon.sink.isClosed();
  }

  /** The one that the chat waits for, if there is another one beside it. */
  private agentOf(sessionId: string): AgentElsewhere | undefined {
    const its = [...this.agents.values()].filter((agent) => agent.sessionId === sessionId);
    return its.find(({ isBeside }) => !isBeside) ?? its[0];
  }

  private say(sessionId: string, text: string | undefined): void {
    this.daemon.programActivities.showElsewhere(sessionId, this.chats.lineOf(sessionId) ?? text);
  }

  private async ask(agent: AgentElsewhere, verb: 'pause' | 'resume'): Promise<void> {
    const before = agent.wanted;
    agent.wanted = verb;
    agent.askedAt = this.daemon.clockNow();
    this.leases.extendLeases(AFTER_AWAY_MS, agent.jobId);
    try {
      const { issuedAt } = await this.leases.dispatchControl({
        jobId: agent.jobId,
        senderNodeId: this.me,
        action: verb,
        reason: `fleet.${verb}`,
        ...(this.svc.isPeerReachableOnMesh(agent.nodeId) ? { meshSender: this.svc.group } : {}),
      });
      agent.askedAt = issuedAt;
    } catch (err) {
      agent.wanted = before;
      throw err;
    }
    this.showAgent(agent);
  }

  private async stopAgent(agent: AgentElsewhere, verb: 'kill' | 'interrupt'): Promise<void> {
    await this.dispatchStop(agent.jobId, agent.nodeId, verb);
    this.settle(agent, 'cancelled');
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

  /** The same for a step that went to a machine over its access token. */
  async stopStep(lease: JobLeaseRecord): Promise<void> {
    const { jobId } = lease;
    // Its time may have run out while this machine was off.
    await this.leases.dispatchControl({ jobId, senderNodeId: this.me, action: 'kill', reason: 'fleet.kill' })
      .catch(() => this.leases.requestStop(jobId));
    this.show();
    await this.stopOverToken(lease);
  }

  private async stopOverToken(lease: JobLeaseRecord): Promise<void> {
    const { jobId } = lease;
    if (this.beingStopped.has(jobId)) return;
    this.beingStopped.add(jobId);
    const isTold = await this.link.stopOverToken(lease).catch(() => false);
    this.beingStopped.delete(jobId);
    if (isTold) this.notStopped.delete(jobId);
    else this.notStopped.add(jobId);
    if (this.isClosing()) return;
    if (isTold) this.leases.settleStop(jobId);
    else this.show();
  }

  /** The session of the agent was deleted or closed here. */
  private leave(agent: AgentElsewhere): void {
    if (!this.agents.delete(agent.jobId) || this.isClosing()) return;
    void this.dispatchStop(agent.jobId, agent.nodeId, 'kill').then(() => this.show()).catch(() => {});
    this.daemon.fleet.finishNode(`sub_${agent.sessionId}`, 'done', { allowOverwritePaused: true });
    this.daemon.releaseDelegatedChild(agent.sessionId);
    agent.onEnd?.(undefined);
    this.daemon.live.ciWatchService?.sessionEnded(agent.sessionId, 'stopped', true);
  }

  private showStop(lease: JobLeaseRecord, text: string | undefined): void {
    if (!lease.sessionId.startsWith('workflow:')) {
      // The chat may have gone on with an agent there by now.
      const agent = this.agentOf(lease.sessionId);
      if (agent) this.showAgent(agent);
      else this.say(lease.sessionId, text);
      return;
    }
    const runId = lease.sessionId.slice('workflow:'.length);
    // As `stepJobId` puts it together.
    const stepId = lease.jobId.slice(`wf_${runId}_`.length, lease.jobId.lastIndexOf('_'));
    this.workflows()?.setStepWait(runId, stepId, text);
  }

  private showAgent(agent: AgentElsewhere): void {
    if (agent !== this.agentOf(agent.sessionId)) return;
    const label = this.labelOf(agent.nodeId);
    const isReachable = this.svc.isPeerReachableOnMesh(agent.nodeId);
    const text = agent.wanted === 'pause' ? (isReachable ? `Pausing on ${label}…` : `Pauses on ${label} as soon as it can be reached`)
      : agent.wanted === 'resume' ? (isReachable ? `Resuming on ${label}…` : `Resumes on ${label} as soon as it can be reached`)
        : agent.isPaused ? `Paused on ${label}`
          : !isReachable && this.isStillToBegin(agent) ? `${agent.jobId.startsWith(MORE_WORK) ? 'Goes on' : 'Begins'} on ${label} as soon as it can be reached`
          : agent.restarts && !agent.isWaiting ? `Goes on after the restart on ${label}` : undefined;
    this.say(agent.sessionId, text);
  }

  /** An agent that waits for an answer on its machine is shown as waiting here; the card stays there. */
  private showWaiting(agent: AgentElsewhere, isWaiting: boolean): void {
    if (isWaiting === agent.isWaiting) return;
    agent.isWaiting = isWaiting;
    const { daemon } = this;
    const session = daemon.sink.getSession(agent.sessionId);
    if (!session || session.status === 'closed') return;
    const now = daemon.clockNow();
    if (!agent.isBeside) {
      daemon.sink.commit([{
        sessionId: session.id,
        event: {
          type: 'session.updated',
          session: { ...session, status: isWaiting ? 'waiting_approval' : 'running', updatedAt: now },
        },
      }]);
    }
    if (isWaiting) {
      const notice = this.waitNotice(agent.nodeId);
      daemon.engine.addNote({ sessionId: session.id, id: `rwait_${agent.jobId}_${now}`, text: `${notice}.`, tone: 'plain' });
      daemon.fleet.setAttention(`sub_${session.id}`, { reason: 'approval', detail: notice });
    } else {
      daemon.fleet.clearAttention(`sub_${session.id}`);
    }
  }

  private applyHeartbeat(beat: JobHeartbeatFrame): void {
    const step = this.steps.get(beat.jobId);
    if (step) {
      step.heardAt = this.daemon.clockNow();
      step.context.onWaiting?.(beat.waitingForUser ? this.waitNotice(beat.workerNodeId) : undefined);
    }
    const agent = this.current(beat);
    if (!agent) return;
    this.takeProgram(agent, beat.worksWith);
    this.showWaiting(agent, beat.waitingForUser === true);
    const wasPaused = agent.isPaused;
    agent.isPaused = beat.paused === true;
    // It may only have followed one before the last one yet.
    const hasFollowed = beat.followed === undefined || beat.followed >= agent.askedAt;
    if (hasFollowed && agent.wanted === (agent.isPaused ? 'pause' : 'resume')) agent.wanted = undefined;
    else if (agent.wanted && this.daemon.clockNow() - agent.askedAt > ASK_AGAIN_MS) void this.ask(agent, agent.wanted).catch(() => {});
    // Paused or resumed over there.
    if (wasPaused !== agent.isPaused && !agent.wanted) {
      this.daemon.fleet.showPause(agent.sessionId, agent.isPaused ? 'paused' : 'running', { isElsewhere: true });
    }
    this.showAgent(agent);
  }

  /** Its chat here shows the program and the model it has on its machine. What was chosen in the chat meanwhile is for its next work. */
  private takeProgram(agent: AgentElsewhere, said: unknown): void {
    if (said === undefined || Bun.deepEquals(said, agent.worksWith)) return;
    const isFirst = agent.worksWith === undefined;
    agent.worksWith = said;
    const { daemon } = this;
    const program = ProgramOfAgentSchema.safeParse(said).data;
    if (!program) return;
    const before = this.chats.noteProgram(agent.jobId, program);
    const { sink } = daemon;
    const { driverId, model = null, options = [], acpAgentId } = program;
    const session = sink.getSession(agent.sessionId);
    if (!session) return;
    // A reply that began before this was known says now what writes it.
    const replies = isFirst ? agent.replies.flatMap(({ messageId }) => sink.getMessage(messageId) ?? []).filter((reply) => before || !reply.driverId) : [];
    if (replies.length > 0) {
      sink.commit(replies.map((reply) => ({
        sessionId: session.id, event: { type: 'message.upserted', message: { ...reply, driverId, ...(model ? { model } : {}) } },
      })));
    }
    if (!before || session.status === 'closed' || agent.isBeside || agent !== this.agentOf(session.id)) return;
    if (!isSameProgram(programOf(daemon, session), before)) return;
    const shown = daemon.engine.updateSession(session.id, { driverId, model, options });
    if (acpAgentId !== before.acpAgentId) {
      const { acpAgentId: _before, ...chosen } = daemon.engine.getSessionOverrides(session.id) ?? {};
      const overrides = { ...chosen, ...(acpAgentId ? { acpAgentId } : {}) };
      daemon.engine.setSessionOverrides(session.id, Object.keys(overrides).length > 0 ? overrides : undefined);
    }
    const row = daemon.fleet.getProcessNode(`sub_${session.id}`);
    if (row && row.driverId !== driverId) this.showRow(agent, shown, row.label, undefined);
  }

  private applyDelta(frame: JobDeltaFrame): void {
    const agent = this.current(frame);
    if (!agent) return;
    const { daemon } = this;
    const refusal = frame.metadata?.['notTaken'];
    if (typeof refusal === 'string') {
      daemon.engine.addNote({
        sessionId: agent.sessionId,
        id: `rrefused_${agent.jobId}_${frame.seq}`,
        text: `The agent on ${this.labelOf(agent.nodeId)} did not get your message: ${refusal}`,
        tone: 'error',
      });
      return;
    }
    if (frame.metadata?.['exposed'] === true) this.noteReadThere(frame, agent);
    const step = readStep(frame.metadata?.['step']);
    if (step) {
      this.applyStep(agent, step);
      return;
    }
    if (frame.deltaKind === 'text') {
      const from = frame.metadata?.['from'];
      const before = agent.text;
      agent.text = (typeof from === 'number' ? before.slice(0, from) : before) + frame.content;
      const isOther = this.place(agent, frame.metadata?.['starts'], frame.metadata?.['turns']);
      this.noteRestart(agent, frame.metadata?.['restarts']);
      const whole = this.wholeReplies(agent, frame.metadata?.['replies']);
      const goesOn = !isOther && agent.writtenTo === before.length && agent.text.startsWith(before);
      const isMore = goesOn && whole.length === 0;
      const isNew = whole.length === 0 ? undefined : this.newSteps(agent);
      // Whoever reads along gets the text as it comes, also when the steps come with it.
      if (isMore || (goesOn && agent.text !== before)) this.writeMore(agent);
      if (!isMore) this.write(agent, 'streaming', { whole });
      const steps = whole.flatMap(({ tools }) => tools);
      const current = steps.findLast(({ status }) => status === 'running');
      if (isNew) this.noteSteps(agent, steps.filter(isNew), current);
      // It only says that the agent begins another reply, or the line goes on.
      if (!frame.content || current || (isMore && !frame.content.includes('\n'))) return;
    }
    daemon.fleet.recordActivity(`sub_${agent.sessionId}`, {
      kind: frame.deltaKind === 'status' ? 'phase' : 'output-line',
      text: firstChars(frame.deltaKind === 'text' ? lastWholeLine(agent.text) : frame.content, 160),
    });
  }

  /** A step of the agent has begun, has got further or has ended. */
  private applyStep(agent: AgentElsewhere, step: StepThere): void {
    const reply = agent.replies[step.reply];
    // What this machine has missed comes as a whole.
    if (!reply) return;
    const { sink } = this.daemon;
    const { sessionId } = agent;
    const tool = stepHere(step.tool, this.aheadOf(agent.nodeId), this.labelOf(agent.nodeId));
    if (!sink.getMessage(reply.messageId)) this.write(agent, 'streaming');
    const isNew = !sink.getMessage(reply.messageId)?.tools?.some(({ callId }) => callId === tool.callId);
    sink.commit([{ sessionId, event: { type: 'turn.tool_call', sessionId, turnId: reply.turnId ?? reply.messageId, tool } }]);
    if (isNew) this.noteSteps(agent, [tool], tool);
  }

  /** Tells the steps that are not shown here yet. */
  private newSteps({ replies }: AgentElsewhere): (step: ToolActivitySummary) => boolean {
    const { sink } = this.daemon;
    const known = new Set(replies.flatMap(({ messageId }) => sink.getMessage(messageId)?.tools?.map(({ callId }) => callId) ?? []));
    return ({ callId }) => !known.has(callId);
  }

  /** The agent's row among those at work says what it is at. */
  private noteSteps({ sessionId }: AgentElsewhere, added: readonly ToolActivitySummary[], current: ToolActivitySummary | undefined): void {
    const { fleet } = this.daemon;
    if (added.length > 0) fleet.recordUsage(`sub_${sessionId}`, { toolCallCount: added.length });
    if (current) fleet.recordActivity(`sub_${sessionId}`, { kind: 'tool', text: current.label, toolName: current.toolName });
  }

  /** The replies its machine has sent whole, as they are shown here. */
  private wholeReplies(agent: AgentElsewhere, raw: unknown): readonly ReplyThere[] {
    const ahead = this.aheadOf(agent.nodeId);
    const label = this.labelOf(agent.nodeId);
    return readReplies(raw).map(({ startedAt, endedAt, ...reply }) => ({
      ...reply,
      tools: reply.tools.map((tool) => stepHere(tool, ahead, label)),
      ...(startedAt === undefined ? {} : { startedAt: startedAt + ahead }),
      ...(endedAt === undefined ? {} : { endedAt: endedAt + ahead }),
    }));
  }

  /** Notes where the replies of the agent begin in what it has written, and their turns there. Whether there is anything new in that. */
  private place({ jobId, replies }: AgentElsewhere, starts: unknown, turns: unknown): boolean {
    const known = replies.length;
    // Of a single reply its machine doesn't say where it begins.
    const at: unknown[] = Array.isArray(starts) && starts.length > 0 ? starts : known > 0 ? replies.map(({ startsAt }) => startsAt) : [0];
    let isOther = at.length !== known;
    replies.length = Math.min(known, at.length);
    for (const [i, startsAt] of at.entries()) {
      const turnId: unknown = Array.isArray(turns) ? turns[i] : undefined;
      const reply = replies[i] ??= { messageId: replyId(jobId, i), startsAt: 0 };
      if (typeof startsAt === 'number') reply.startsAt = startsAt;
      if (typeof turnId !== 'string' || turnId === '') continue;
      if (!reply.isNoted || turnId !== reply.turnId) this.chats.noteReply(jobId, i, turnId);
      reply.isNoted = true;
      if (turnId === reply.turnId) continue;
      reply.turnId = turnId;
      isOther = true;
    }
    return isOther;
  }

  /** The agent has read something from outside there, so what it writes counts as that here too. `text` is all of it, once it has ended. */
  private noteReadThere({ workerNodeId }: JobDeltaFrame | JobResultFrame, { sessionId }: AgentElsewhere, text = ''): void {
    const { exposure, policy } = this.daemon;
    const origin = `cluster-worker:${workerNodeId}`;
    exposure.record(sessionId, 'mcp', origin);
    policy.taintLedger.recordRead(sessionId, 'mcp', origin, text, text ? {} : { isPartial: true });
  }

  /** Whether an agent was given the result, whose session has all of it then. */
  private applyResult(frame: JobResultFrame): boolean {
    const agent = this.current(frame);
    if (!agent) return false;
    const result = frame.result && typeof frame.result === 'object' && !Array.isArray(frame.result)
      ? (frame.result as Record<string, unknown>)
      : undefined;
    let text = agent.text;
    if (typeof frame.result === 'string' && frame.result.trim()) text = frame.result;
    else if (typeof result?.['output'] === 'string' && result['output'].trim()) text = result['output'];
    else if (typeof result?.['summary'] === 'string' && result['summary'].trim() && !text) text = result['summary'];
    agent.text = text;
    this.place(agent, result?.['starts'], result?.['turns']);
    this.noteRestart(agent, result?.['restarts']);
    const whole = this.wholeReplies(agent, result?.['replies']);
    if (result && (result['exposed'] === true || Array.isArray(result['exposure']))) this.noteReadThere(frame, agent, text);
    const told = { whole, heard: result?.['steers'] };
    if (frame.ok) {
      this.settle(agent, 'sent', undefined, told);
    } else {
      this.settle(agent, 'failed', {
        reason: failedThere(this.labelOf(agent.nodeId), frame.error || 'It failed there without saying why.'),
        isStopped: result?.['isStopped'] === true,
      }, told);
    }
    return true;
  }

  /** The messages in the chat here that reached the agent only after its end. `heard` are the ids of the others. */
  private tooLate({ jobId, sessionId }: AgentElsewhere, heard: unknown): readonly MessageRecord[] {
    if (!Array.isArray(heard)) return [];
    const known = new Set<unknown>(heard);
    return this.daemon.sink.listMessages(sessionId).filter(({ id }) => id.startsWith(toAgentIn(jobId)) && !known.has(id));
  }

  private applyExpiry(lease: JobLeaseRecord): void {
    const agent = this.current(lease);
    if (!agent) return;
    const label = this.labelOf(agent.nodeId);
    const hasArrived = agent.text !== '' || !this.leases.isUnconfirmed(lease.jobId);
    if (this.leases.isResultHeldBack(lease) === true) {
      this.settle(agent, 'failed', { reason: heldBackThere(label, false), isResultToCome: true });
    } else if (this.isRemoved(agent.nodeId)) {
      this.settle(agent, 'failed', { reason: unlinkedThere(label, hasArrived) });
    } else {
      this.lost.set(lease.jobId, lease);
      this.settle(agent, 'failed', { reason: lostThere(label, hasArrived), isResultToCome: true });
    }
  }

  /** An agent whose machine was lost has finished there, as is known now that the machine is back. */
  private tellUpdateBringsIt(lease: JobLeaseRecord): void {
    this.lost.delete(lease.jobId);
    const { sink } = this.daemon;
    const written = repliesOf(sink.listMessages(lease.sessionId), lease.jobId, lease.claimedAt).at(-1);
    if (!sink.getSession(lease.sessionId) || !written || !isResultToCome(written)) return;
    const reason = heldBackThere(this.labelOf(lease.workerNodeId), false);
    const message: MessageRecord = {
      ...written, ...failedReply(writtenOf(written), reason), ...(written.parts ? { parts: written.parts } : {}), updatedAt: this.daemon.clockNow(),
    };
    sink.commit([{ event: { type: 'message.upserted', message }, sessionId: lease.sessionId }]);
    this.tellWaiting(lease, `rupdate_${lease.jobId}`, 'failed', reason);
  }

  private current(of: { readonly jobId: string; readonly fencingEpoch: number }): AgentElsewhere | undefined {
    const agent = this.agents.get(of.jobId);
    return agent?.fencingEpoch === of.fencingEpoch && !this.isClosing() && this.daemon.sink.getSession(agent.sessionId) ? agent : undefined;
  }

  /** Shows a message to the agent in its session. What is still to come of the reply it is writing stays above it. */
  private showSent(agent: AgentElsewhere, id: string, content: string): void {
    const { sink } = this.daemon;
    if (this.isClosing() || this.agents.get(agent.jobId) !== agent || !sink.getSession(agent.sessionId)) return;
    const reply = agent.replies.at(-1);
    if (!reply || !sink.getMessage(reply.messageId)) this.write(agent, 'streaming');
    const now = this.daemon.clockNow();
    const turnId = agent.replies.at(-1)?.turnId;
    sink.commit(sink.asNewestMessage({
      id,
      sessionId: agent.sessionId,
      ...(turnId === undefined ? {} : { turnId }),
      role: 'user',
      content,
      deliveryState: 'sent',
      createdAt: now,
      updatedAt: now,
    }));
  }

  /** Its machine was restarted, and the agent has gone on after that: `restarts` is how often. Said once for each. */
  private noteRestart(agent: AgentElsewhere, restarts: unknown): void {
    if (typeof restarts !== 'number' || restarts <= (agent.restarts ?? 0)) return;
    agent.restarts = restarts;
    this.showAgent(agent);
    this.daemon.engine.addNote({
      sessionId: agent.sessionId,
      id: `rback_${agent.jobId}_${restarts}`,
      text: `GoodVibes was restarted on ${this.labelOf(agent.nodeId)}, and the agent went on with its work there.`,
      tone: 'plain',
    });
  }

  /** Brings the messages of the agent here up to what is known of it. `whole` are the replies that its machine has sent with all their steps. */
  private write(agent: AgentElsewhere, state: MessageState, { whole = [], failure }: WrittenWith = {}): void {
    if (agent.replies.length === 0) this.place(agent, undefined, undefined);
    for (const at of agent.replies.keys()) this.writeReply(agent, at, state, { whole: whole.find(({ reply }) => reply === at), failure });
    agent.writtenTo = state === 'streaming' ? agent.text.length : undefined;
    this.followTurn(agent);
  }

  /** `state` is that of the last reply. The ones before it have ended there. */
  private writeReply(agent: AgentElsewhere, at: number, state: MessageState, { whole, failure }: { readonly whole: ReplyThere | undefined; readonly failure: FailureElsewhere | undefined }): void {
    const { sink } = this.daemon;
    const now = this.daemon.clockNow();
    const { messageId, turnId, startsAt } = agent.replies[at]!;
    const next = agent.replies[at + 1];
    const content = agent.text.slice(startsAt, next && Math.max(startsAt, next.startsAt - BETWEEN_REPLIES.length));
    const known = sink.getMessage(messageId);
    const steps = whole?.tools ?? known?.tools ?? [];
    if (!known && next && !content.trim() && steps.length === 0) return;
    const parts = whole?.parts ?? partsFor(known?.parts ?? [], known ? writtenOf(known) : '', content, now);
    // It can have begun and ended there long before it gets here. In the chat it stays below what was there before it.
    const begunAt = (): number => {
      const above = sink.getMessage(sink.newestMessageId(agent.sessionId) ?? '');
      return Math.min(now, Math.max(whole?.startedAt ?? now, above ? above.createdAt + 1 : 0));
    };
    const createdAt = known?.createdAt ?? begunAt();
    const isOver = next !== undefined || state === 'sent' || state === 'failed' || state === 'cancelled';
    const { driverId, model } = ProgramOfAgentSchema.safeParse(agent.worksWith).data ?? {};
    const message: MessageRecord = {
      ...(known ?? { id: messageId, sessionId: agent.sessionId, role: 'assistant', createdAt, ...(driverId ? { driverId } : {}), ...(model ? { model } : {}) }),
      ...(turnId === undefined ? {} : { turnId }),
      content,
      parts: [...parts],
      tools: [...(state === 'streaming' ? steps : state === 'left' ? stepsGoingOn(steps) : endedSteps(steps, now))],
      deliveryState: state === 'left' ? 'sent' : state,
      // An agent that had been given up may go on: nothing of its failure stays. The store and the apps keep what is left out here.
      ...(known?.error ? { error: '' } : {}),
      ...(known?.isCutOff ? { isCutOff: false } : {}),
      ...(next ? endOf(known, whole, content)
        : failure ? {
            ...failedReply(content, failure.reason),
            parts: [...settleParts(parts, content, undefined, now)],
            // Nobody has cancelled the steps it was at.
            ...(failure.isResultToCome ? { isCutOff: true } : {}),
          }
        : state === 'streaming' ? { parts: underway(parts) } : {}),
      updatedAt: isOver && whole?.endedAt !== undefined ? Math.min(now, Math.max(whole.endedAt, createdAt)) : now,
    };
    if (known && Bun.deepEquals({ ...message, updatedAt: known.updatedAt }, known)) return;
    sink.commit(known ? [{ event: { type: 'message.upserted', message }, sessionId: agent.sessionId }] : sink.asNewestMessage(message));
  }

  /** Adds to the last message what the agent has written since. */
  private writeMore(agent: AgentElsewhere): void {
    const reply = agent.replies.at(-1);
    if (!reply) return;
    const at = agent.writtenTo ?? reply.startsAt;
    agent.writtenTo = agent.text.length;
    this.daemon.sink.emitStreamingDelta({
      type: 'turn.delta',
      sessionId: agent.sessionId,
      turnId: reply.turnId ?? reply.messageId,
      assistantMessageId: reply.messageId,
      delta: agent.text.slice(at),
      offset: at - reply.startsAt,
    }, agent.sessionId);
  }

  /** The agent is over here. Whoever stopped it settles its node in the fleet. */
  private settle(agent: AgentElsewhere, state: 'sent' | 'cancelled', failure?: undefined, told?: ToldAtEnd): void;
  private settle(agent: AgentElsewhere, state: 'failed', failure: FailureElsewhere, told?: ToldAtEnd): void;
  private settle(agent: AgentElsewhere, state: 'sent' | 'failed' | 'cancelled', failure?: FailureElsewhere, { whole = [], heard }: ToldAtEnd = {}): void {
    if (!this.agents.delete(agent.jobId)) return;
    const { daemon } = this;
    const isStopped = state === 'cancelled' || failure?.isStopped === true;
    this.answered.clear();
    const hasChat = daemon.sink.getSession(agent.sessionId) !== undefined;
    if (hasChat && (agent.text || state !== 'sent' || agent.replies.length > 0)) this.write(agent, state, { whole, failure });
    const late = hasChat && !isStopped ? this.tooLate(agent, heard) : [];
    if (late.length > 0 && !agent.isBeside) {
      this.endTurn(agent);
      if (this.goesOnWith(late)) {
        // For everybody else it is still at work.
        agent.onEnd?.(failure?.reason);
        this.giveLateResult(agent, failure?.reason);
        return;
      }
    }
    // Otherwise the chat has gone on with the agent there in the meantime.
    const isLast = this.agentOf(agent.sessionId) === undefined;
    if (isLast && hasChat) this.setIdle(agent);
    if (state !== 'cancelled') {
      if (isLast) daemon.fleet.finishNode(`sub_${agent.sessionId}`, state === 'sent' ? 'done' : 'error', { allowOverwritePaused: true });
      if (isLast) this.say(agent.sessionId, undefined);
      if (agent.isBeside) this.noteOverBeside(agent, state);
    }
    if (isLast) daemon.releaseDelegatedChild(agent.sessionId);
    agent.onEnd?.(failure?.reason);
    if (isLast) daemon.live.ciWatchService?.sessionEnded(agent.sessionId, state === 'sent' ? 'completed' : isStopped ? 'stopped' : 'failed', true);
    if (!isStopped && !failure?.isResultToCome) this.giveLateResult(agent, failure?.reason);
    this.endTurn(agent);
    // The chat has gone on with something else, so they are read after that.
    for (const { content } of late) daemon.engine.sendMessage(agent.sessionId, content);
    // What the user wrote meanwhile is next.
    daemon.engine.drainSessionQueue(agent.sessionId);
  }

  /** What was said to the agent too late is its next work there. */
  private goesOnWith(late: readonly MessageRecord[]): boolean {
    const isByUser = late.some(({ id }) => this.chats.isByUser(id));
    try {
      return this.chats.goOnWith(late, randomUUID(), { explicitOwnerTurn: isByUser, beganByItself: !isByUser });
    } catch {
      // It is sent like any other message then, and the chat says why the agent can't go on.
      return false;
    }
  }

  private noteOverBeside(agent: AgentElsewhere, state: 'sent' | 'failed'): void {
    const end = state === 'sent' ? 'has finished. Its answer' : 'did not finish. What it wrote';
    this.daemon.engine.addNote({
      sessionId: agent.sessionId,
      id: `rend_${agent.jobId}_${this.daemon.clockNow()}`,
      text: `The agent on ${this.labelOf(agent.nodeId)} ${end} is further up.`,
      tone: 'plain',
    });
  }

  /** An agent here gets the answer of the one it waited for, so it does not get it once more as a message. */
  noteAnswered(parentSessionId: string, sessionId: string): void {
    this.answered.add(parentSessionId);
    const { sink, engine } = this.daemon;
    for (const { id } of sink.listQueued(parentSessionId)) {
      if (!id.startsWith(LATE_RESULT) || !id.endsWith(`_${parentSessionId}`)) continue;
      const jobId = id.slice(LATE_RESULT.length, -parentSessionId.length - 1);
      if (this.leases.getLease(jobId)?.sessionId === sessionId) engine.deleteQueuedMessage(parentSessionId, id);
    }
  }

  /** Whoever was told that the agent was lost gets what became of it. */
  private giveLateResult(agent: AgentElsewhere, failure: string | undefined): void {
    const label = this.labelOf(agent.nodeId);
    const hasText = agent.text.trim() !== '';
    const end = failure !== undefined ? `${failure}${hasText ? '\nThis is what it wrote:' : ''}`
      : hasText ? `${label} has handed it over now. This is its answer:` : `It has finished on ${label}, but wrote no answer.`;
    this.tellWaiting(agent, `${LATE_RESULT}${agent.jobId}`, failure === undefined ? 'finished' : 'failed', end, hasText ? agent.text : '');
  }

  /** Whoever was told that the agent was lost hears more of it, as a message to work on. `written` is what the agent wrote. */
  private tellWaiting({ sessionId, jobId }: Pick<AgentElsewhere, 'sessionId' | 'jobId'>, messageId: string, result: 'finished' | 'failed', text: string, written = ''): void {
    const { sink, engine, exposure, policy, narrowSessionCeiling, tools, live } = this.daemon;
    const title = sink.getSession(sessionId)?.title;
    for (const note of sink.listNotes(sessionId)) {
      const parentId = waitsForResult(note, jobId);
      const parent = parentId === undefined ? undefined : sink.getSession(parentId);
      // It has just got the result itself when it waits again.
      if (!parent || parentId === undefined || this.answered.has(parentId)) continue;
      exposure.inherit(sessionId, parentId);
      policy.taintLedger.inherit(sessionId, parentId);
      narrowSessionCeiling(parentId, sessionId);
      const tell = (shown: string): void => {
        if (live.daemonStopped || sink.isClosed()) return;
        const content = [`About the agent "${title}" (session ${sessionId}), whose result did not come before. ${text}`, shown].filter(Boolean).join('\n\n');
        if (live.assistant?.isChat(parentId)) {
          // It may work on another machine by now, and the one the agent worked on may have told it already.
          live.assistantWork?.tellOfEnd(messageId.startsWith(LATE_RESULT) ? endOfAgent(sessionId, jobId) : messageId, content, {
            source: 'agent', id: sessionId, title, text: `"${title}" ${result === 'finished' ? 'is done' : 'could not finish'}`,
          });
          return;
        }
        try {
          engine.startOwnTurn(parentId, {
            messageId: `${messageId}_${parentId}`,
            driverId: parent.driverId,
            reason: { isHeld: false, causes: [{ kind: 'helper', result, ...ownTurnName(title) }] },
            content,
          });
        } catch (err) {
          engine.addNote({
            sessionId: parentId,
            id: messageId,
            text: `The agent "${title}" is over, but this session could not go on with its result: ${err instanceof Error ? err.message : String(err)}`,
            tone: 'error',
          });
        }
      };
      // Only GoodVibes' own agent finds the file with all of a long text. Another program gets the text itself.
      if (written.length <= MAX_SHOWN_CHARS || parent.driverId !== 'native') tell(written);
      else void tools.answerForModel(written, MAX_SHOWN_CHARS, parentId).catch(() => written).then(tell);
    }
  }

  private setIdle(agent: AgentElsewhere): void {
    const { daemon } = this;
    const session = daemon.sink.getSession(agent.sessionId);
    if (!session || session.status === 'closed' || agent.isBeside) return;
    daemon.sink.commit([{
      sessionId: session.id,
      event: { type: 'session.updated', session: { ...session, activeTurnId: null, status: 'idle', updatedAt: daemon.clockNow() } },
    }]);
  }
}

/** The end of a turn with this message, which stays as it is. */
const endingWith = (turnId: string, message: MessageRecord, goesOn: boolean): CommitEntry[] => [
  { sessionId: message.sessionId, event: endOfTurn(turnId, message, goesOn) },
  { sessionId: message.sessionId, event: { type: 'message.upserted', message } },
];

/** What the agent wrote itself, without what was said here while the link was off. */
function withoutNotice(content: string): string {
  const linkIsOff = content.lastIndexOf(LINK_IS_OFF);
  return linkIsOff < 0 ? content : content.slice(0, linkIsOff).trimEnd();
}

/** The last line that is written to its end, or what there is of the first. */
function lastWholeLine(text: string): string {
  const end = text.lastIndexOf('\n');
  const whole = (end < 0 ? text : text.slice(0, end)).trimEnd();
  return whole.slice(whole.lastIndexOf('\n') + 1).trim();
}

/** A machine with an earlier version of GoodVibes sends the output alone. */
const StepResultSchema = z.union([
  z.object({ output: z.string(), exposed: z.boolean() }),
  z.unknown().transform((result) => ({ output: typeof result === 'string' ? result : JSON.stringify(result ?? ''), exposed: false })),
]);
