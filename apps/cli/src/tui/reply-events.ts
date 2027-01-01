import { progressText } from '@goodvibes/client-runtime';
import {
  addCosts,
  agentNameIn,
  agentOfCall,
  callIn,
  callWord,
  describeToolOutput,
  diffOutput,
  endWord,
  filesOfCall,
  fileSizeText,
  holdsOnlyStarted,
  isSameServer,
  isWaitForAgent,
  openStep,
  partsOf,
  partTexts,
  partThinking,
  shownMessage,
  startingCalls,
  type AgentRunRecord,
  type Cost,
  type MessageRecord,
  type ProgramServer,
  type ProgramServerRef,
  type ToolActivitySummary,
  type ToolOutput,
  type WorkflowRunView,
  type WorkflowStepView,
} from '@goodvibes/contracts';
import { usesBrowser } from '@goodvibes/contracts/browser-view';
import type { ToolBody } from './code-rows.ts';
import { replaceInlineDataImages } from './inline-images.ts';
import {
  countOf,
  describeResult,
  describeTool,
  didNotHappen,
  failedExit,
  resultCount,
  shortReason,
  startsInBackground,
  toolGroup,
  type ResultPart,
} from '@goodvibes/client-runtime/tool-call-text';
import type { BeadStatus, LaneEvent, RowFacts } from './work-tree.ts';

/**
 * One reply as lane events: what it wrote, thought and did in the order it happened, with each
 * agent, workflow and workflow step it started on a lane of its own. What an agent does belongs to
 * its own chat: here it is one row that says how it is getting on, until that is opened. The events
 * come from the messages alone, so a session looks the same while it runs and opened again.
 */

export type Bead = Extract<LaneEvent, { kind: 'bead' }>;

/** What is known of an agent, or of a workflow step that worked in a session of its own. */
export interface AgentWork {
  readonly title: string;
  readonly task?: string | undefined;
  readonly startedAt?: number | undefined;
  /**
   * Its first reply and what goes on with that, in the messages it is written in, each with what the model thought. There are
   * none while it has not begun, and for older agents until they are asked for.
   */
  readonly reply: ReadonlyArray<{ readonly message: MessageRecord; readonly thinking: string }>;
  readonly run?: AgentRunRecord | undefined;
  /** Why it isn't at work just now, though it isn't done, or that nobody here knows whether it is. */
  readonly holds?: 'waiting for you' | 'out of reach' | undefined;
  /** The machine it was at work on, which can't be reached now. */
  readonly awayOn?: string | undefined;
  /** It is on another machine, and what happens there isn't told here by itself. */
  readonly isUntold?: boolean | undefined;
}

export interface ReplyLook {
  /** What names the reply when it does not say which model wrote it. */
  readonly model: string;
  readonly thinking: string;
  readonly showThinking: boolean;
  /** Something was asked since, so agents that did their work are put away. */
  readonly isPast: boolean;
  /** What came of the sign-ins that MCP servers of the programs need. */
  readonly programServers?: readonly ProgramServer[] | undefined;
  /** The calls that wait for the user's answer, each with its session: `waitingCall`. */
  readonly waiting?: string | undefined;
  readonly workOf: (sessionId: string) => AgentWork | undefined;
  /** The agents a session has started, first those at work and then the newest. */
  readonly agentsOf?: ((sessionId: string) => ReadonlyArray<{ readonly id: string; readonly title: string }>) | undefined;
  /** Who has started what no reply has, when that isn't the user: the assistant, whose agents can be on another machine. */
  readonly startedBy?: string | undefined;
}

/** How a call stands in `ReplyLook.waiting`. */
export const waitingCall = ({ sessionId, callId }: { readonly sessionId: string; readonly callId: string }): string => `${sessionId}:${callId}`;

export interface ReplyEvents {
  readonly events: readonly LaneEvent[];
  /** Agents whose work was not here, by the id of their row. */
  readonly missing: ReadonlyMap<string, string>;
  /** The agents it was made from, to tell when it has to be made again. */
  readonly uses: ReadonlyMap<string, AgentWork | undefined>;
  /** The same for one that looked for an agent of an earlier reply: how many there were. */
  readonly agentsBefore?: number | undefined;
}

/** Events that say the same as last time are the same objects, so their rows need not be drawn again. */
export class EventCache {
  private readonly beads = new WeakMap<ToolActivitySummary, { readonly key: string; readonly bead: Bead }>();
  private readonly texts = new Map<string, { readonly key: string; readonly text: string; readonly event: LaneEvent }>();

  bead(tool: ToolActivitySummary, key: string, make: () => Bead): Bead {
    const known = this.beads.get(tool);
    if (known?.key === key) return known.bead;
    const bead = make();
    this.beads.set(tool, { key, bead });
    return bead;
  }

  text<T extends LaneEvent>(id: string, key: string, text: string, make: () => T): T {
    const known = this.texts.get(id);
    if (known?.key === key && known.text === text) return known.event as T;
    const event = make();
    this.texts.set(id, { key, text, event });
    return event;
  }
}

const BEAD_STATUS: Readonly<Record<ToolActivitySummary['status'], BeadStatus>> = {
  running: 'running',
  done: 'ok',
  error: 'error',
  cancelled: 'cancelled',
};

const isPlan = (tool: ToolActivitySummary): boolean => tool.toolName === 'todo';

/** What an opened call shows, given the text it gave back. */
export function toolBody(output: ToolOutput, failed: boolean, error: string, plan = false): ToolBody {
  // The row says the exit code already.
  const text = failed ? output.text.replace(/^Exit code \d+(?:\n|$)|^exit \d+$/, '') : output.text;
  const why = failed ? error.trim() : '';
  const isSaid = !why || /^(?:Exited with|Exit) code \d+$/.test(why) || output.text.includes(why);
  return {
    ...output,
    ...(plan && !failed ? { kind: 'plan' } : {}),
    text,
    ...(failed ? { failed } : {}),
    ...(isSaid ? {} : { error: why }),
  };
}

const changeParts = (added: number, removed: number): ResultPart[] => [
  ...(added > 0 ? [{ text: `+${added}`, tone: 'added' } as const] : []),
  ...(removed > 0 ? [{ text: `${added > 0 ? ' ' : ''}−${removed}`, tone: 'removed' } as const] : []),
];

/** One tool call as a mark on its lane; what it gave back, once it ended, opens beneath it. */
export function toolBead(
  tool: ToolActivitySummary,
  lane: string,
  from?: { readonly sessionId: string; readonly turnId: string },
  /** So was the reply it belongs to. */
  isCutOff?: boolean,
  /** The user has not answered yet whether it may run. */
  isWaiting?: boolean,
): Bead {
  const detail = replaceInlineDataImages(tool.detail ?? '', tool.label);
  const error = replaceInlineDataImages(tool.error ?? '', tool.label);
  const ended = tool.status !== 'running';
  const failed = tool.status === 'error';
  // Sessions from before outputs were kept only have the summary; it may be a short diff.
  const kept: ToolOutput = tool.output ? { kind: 'text', text: '' } : diffOutput([{ path: '', hunks: detail }]) ?? { kind: 'text', text: detail };
  const info = tool.output ?? describeToolOutput(kept);
  const body = toolBody(kept, failed, error);
  const output = ended && from && tool.output && tool.output.lines > 0
    ? { ...from, callId: tool.callId, info: tool.output, error, ...(isPlan(tool) ? { plan: true } : {}) }
    : undefined;
  const opens = ended && (output !== undefined || body.text.trim() !== '' || body.error !== undefined);
  // Edits show what they changed, and failures why, unless the row has said all of it.
  const opensItself = opens && (info.kind === 'diff'
    || (failed && (output !== undefined || body.text.trim() !== '' || shortReason(error) !== error.trim())));
  const words = describeTool(tool.toolName, tool.label);
  const { arg } = words;
  const group = toolGroup(tool.toolName, tool.label);
  const count = !group || tool.status !== 'done' ? undefined
    : group === 'read' && info.kind === 'code' ? info.lines : resultCount(group, detail);
  const openEnd = tool.status === 'done' && startsInBackground(tool.label) ? 'in the background' : openStep(tool);
  const changed = changeParts(info.added ?? 0, info.removed ?? 0);
  const said = isWaiting ? [{ text: 'waits for you', tone: 'live' } as const] : tool.status === 'running' ? (tool.progress ? [{ text: progressText(tool), tone: 'live' } as const] : undefined)
    : openEnd ? [{ text: openEnd, tone: 'plain' } as const]
      : tool.status === 'done' && changed.length > 0 ? changed
        : describeResult(tool.toolName, words.arg, callWord({ status: tool.status, error }, tool.isCutOff ?? isCutOff), detail, error, tool.output);
  const result = tool.page && ended
    ? [...said ?? [], { text: `${said?.length ? ' · ' : ''}has a page in the web app`, tone: 'plain' } as const]
    : said;
  return {
    kind: 'bead',
    id: `tool:${tool.callId}`,
    lane,
    tool: isWaiting || didNotHappen(tool) ? words.todo : words.done,
    doing: words.doing,
    ...(arg ? { arg } : {}),
    // A command that ran and said no is a warning; a call that could not be made is a failure.
    status: openEnd === 'in the background' ? 'bg' : openEnd || isWaiting ? 'waiting' : failed && failedExit(detail) ? 'warn' : BEAD_STATUS[tool.status],
    startedAt: tool.startedAt,
    ...(result ? { result } : {}),
    ...(group ? { group } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(tool.finishedAt !== undefined ? { elapsedMs: Math.max(0, tool.finishedAt - tool.startedAt) } : {}),
    ...(output ? { output } : {}),
    ...(opens && !output ? { body } : {}),
    ...(opensItself ? { opensItself } : {}),
    ...(usesBrowser(tool.toolName) ? { isInBrowser: true } : {}),
  };
}

/** The line that an MCP server of the program needs a sign-in; opening it shows what can be done. */
function serverBead(tool: ToolActivitySummary, server: ProgramServerRef, lane: string, known: ProgramServer | undefined): Bead {
  const isSettled = known?.signedIn || known?.leftOut;
  return {
    kind: 'bead',
    id: `tool:${tool.callId}`,
    lane,
    tool: tool.label,
    status: isSettled ? 'ok' : 'warn',
    result: [known?.signedIn ? { text: 'signed in', tone: 'good' } : known?.leftOut ? { text: 'not used', tone: 'plain' } : { text: 'sign in', tone: 'warn' }],
    server,
  };
}

/** One row for each file a tool call brought, by how the ids of the call's files begin. */
function filesByCall({ id: messageId, sessionId, attachments = [] }: MessageRecord, lane: string, cache: EventCache): Map<string, readonly Bead[]> {
  const files = new Map<string, readonly Bead[]>();
  for (const { id: fileId, name, mimeType, sizeBytes } of attachments) {
    const id = `file:${messageId}:${fileId}`;
    const row = cache.text(id, lane, `${name}\0${mimeType}\0${sizeBytes}`, (): Bead => ({
      kind: 'bead',
      id,
      lane,
      tool: mimeType.startsWith('image/') ? 'Picture' : 'File',
      arg: name,
      status: 'ok',
      unmarked: true,
      result: [{ text: fileSizeText(sizeBytes), tone: 'plain' }],
      file: { sessionId, messageId, fileId, name, mimeType, sizeBytes },
    }));
    const call = fileId.replace(/\d+$/, '');
    files.set(call, [...files.get(call) ?? [], row]);
  }
  return files;
}

/** What a lane and everything started from it adds up to. */
interface Sum {
  tools: number;
  cost: Cost;
  /** Its own calls only. */
  failed: number;
  readonly errors: string[];
  added: number;
  removed: number;
  readonly files: Set<string>;
  /** Changes whose files are not known by name, so there is no saying how many files changed. */
  isUncounted: boolean;
  agents: number;
  workflows: number;
  failedAgents: number;
  failedWorkflows: number;
}

const newSum = (): Sum => ({
  tools: 0, cost: {}, failed: 0, errors: [], added: 0, removed: 0, files: new Set(), isUncounted: false,
  agents: 0, workflows: 0, failedAgents: 0, failedWorkflows: 0,
});

const addCost = (sum: Sum, cost: Cost | undefined): void => {
  if (cost) sum.cost = addCosts(sum.cost, cost);
};

/** A lane that was started, and when it ended if it has. */
interface Branch {
  readonly lane: string;
  readonly endedAt: number | undefined;
}

type RunStatus = AgentRunRecord['status'];

const RUN_STATUS: Readonly<Record<string, RunStatus>> = { sent: 'completed', failed: 'failed', cancelled: 'cancelled' };

const RUN_RESULT: Readonly<Record<RunStatus, readonly ResultPart[]>> = {
  running: [{ text: 'working', tone: 'live' }],
  completed: [{ text: '✓ done', tone: 'good' }],
  failed: [{ text: '✕ failed', tone: 'error' }],
  cancelled: [{ text: 'cancelled', tone: 'plain' }],
};

const CUT_OFF: readonly ResultPart[] = [{ text: 'cut off', tone: 'plain' }];

/** The message its reply ends in, or goes on in. */
const lastOf = ({ reply }: AgentWork): MessageRecord | undefined => reply.at(-1)?.message;

const statusOf = (work: AgentWork): RunStatus => {
  const last = lastOf(work);
  return last ? RUN_STATUS[last.deliveryState] ?? 'running' : work.run?.status ?? 'running';
};

const endOf = (work: AgentWork, status: RunStatus): number | undefined =>
  (status === 'running' ? undefined : lastOf(work)?.updatedAt ?? work.run?.finishedAt ?? work.startedAt ?? 0);

/** What is done on a lane just now, or was last. */
function stepOn(lane: string, work: readonly LaneEvent[]): string | undefined {
  const last = work.findLast((ev) => (ev.kind === 'spawn' ? ev.parent === lane
    : ev.kind === 'bead' ? ev.lane === lane && !ev.unmarked
      : ev.kind === 'row' && ev.lane === lane && ev.markdown !== undefined));
  if (last?.kind === 'spawn') return `Started ${last.label}`;
  if (last?.kind === 'row') return 'Writing';
  return last?.kind === 'bead' ? [last.status === 'running' ? last.doing ?? last.tool : last.tool, last.arg].filter(Boolean).join(' ') : undefined;
}

const SPINE = 'spine';
const MAX_DEPTH = 8;

const factsOf = (sum: Sum): RowFacts => ({ tools: sum.tools, ...sum.cost });

const timesOf = (startedAt: number | undefined, endedAt: number | undefined): RowFacts => ({
  ...(startedAt !== undefined ? { startedAt } : {}),
  ...(startedAt !== undefined && endedAt !== undefined ? { elapsedMs: Math.max(0, endedAt - startedAt) } : {}),
});

const mergeOf = (lanes: readonly string[]): LaneEvent => ({ kind: 'merge', id: `merge:${lanes[0]}`, lanes });

const firstLine = (text: string | undefined): string | undefined => text?.split('\n').find((l) => l.trim())?.trim();

export function replyEvents(reply: MessageRecord, look: ReplyLook, cache: EventCache): ReplyEvents {
  const missing = new Map<string, string>();
  const uses = new Map<string, AgentWork | undefined>();
  let agentsBefore: number | undefined;
  const workOf = (sessionId: string): AgentWork | undefined => {
    if (!uses.has(sessionId)) uses.set(sessionId, look.workOf(sessionId));
    return uses.get(sessionId);
  };

  /** What one message wrote and did, on `lane`. It adds to `sum`. */
  const writeMessage = (out: LaneEvent[], message: MessageRecord, thinking: string, lane: string, depth: number, sum = newSum()): Sum => {
    addCost(sum, message.usage);
    const isOver = message.deliveryState !== 'streaming';
    const parts = partsOf(message);
    const texts = partTexts(parts, message.content);
    const thoughts = partThinking(parts, thinking);
    const hidden = startingCalls(message);
    const tools = new Map((message.tools ?? []).map((t) => [t.callId, t]));
    const from = message.turnId ? { sessionId: message.sessionId, turnId: message.turnId } : undefined;
    const files = filesByCall(message, lane, cache);
    const waiting = new Set(look.waiting?.split(' '));
    const writeFiles = (call: string): void => {
      out.push(...files.get(call) ?? []);
      files.delete(call);
    };
    /** Files of calls that aren't shown. */
    const writeOtherFiles = (): void => { for (const call of [...files.keys()]) writeFiles(call); };
    // The agent can look after another one every few seconds. All it finds out is on that one's row.
    const agentsHere = parts.flatMap((p) => (p.kind === 'agent' ? [{ id: p.sessionId, title: workOf(p.sessionId)?.title ?? '' }] : []));
    const looksAfter = new Map([...tools.values()].flatMap(({ callId, label }) => {
      if (!isWaitForAgent(label)) return [];
      const here = agentOfCall(label, agentsHere);
      if (here) return [[callId, here.id] as const];
      const before = look.agentsOf?.(message.sessionId) ?? [];
      if (message === reply) agentsBefore = before.length;
      const agent = agentOfCall(label, before);
      return agent ? [[callId, agent.id] as const] : [];
    }));
    const shownAgents = new Set(agentsHere.map(({ id }) => id));
    /** What the calls that started them have named them, in the same order. */
    const startedAs = [...hidden].flatMap((callId) => agentNameIn(tools.get(callId)?.label ?? '') ?? []);
    for (const tool of tools.values()) {
      if (hidden.has(tool.callId) || looksAfter.has(tool.callId) || tool.server) continue;
      sum.tools += 1;
      if (callIn(message, tool).status !== 'error') continue;
      sum.failed += 1;
      sum.errors.push(tool.error ?? tool.detail ?? '');
    }

    // Agents that worked at the same time end on one row together.
    let branches: Branch[] = [];
    const joinBranches = (): void => {
      const ended = branches.filter((b) => b.endedAt !== undefined).map((b) => b.lane);
      if (ended.length > 0) out.push(mergeOf(ended));
      branches = [];
    };
    const branchAt = (startedAt: number | undefined): void => {
      if (startedAt !== undefined && branches.every((b) => b.endedAt !== undefined && b.endedAt <= startedAt)) joinBranches();
    };

    parts.forEach((part, i) => {
      if (part.kind === 'text') {
        const markdown = texts.get(part) ?? '';
        if (!markdown.trim()) return;
        joinBranches();
        const id = `prose:${message.id}:${part.at}`;
        const isAnswer = lane === SPINE && isOver && i === parts.length - 1;
        if (isAnswer) writeOtherFiles();
        out.push(cache.text(id, `${lane}:${isAnswer}`, markdown, () => (isAnswer
          ? { kind: 'answer', id, label: '', markdown }
          : { kind: 'row', id, lane, label: '', markdown })));
      } else if (part.kind === 'thinking') {
        const text = thoughts.get(part) ?? '';
        if (!text.trim()) return;
        joinBranches();
        const id = `think:${message.id}:${part.at}`;
        const isLive = !isOver && part.endedAt === undefined;
        out.push(cache.text(id, `${lane}:${isLive}:${look.showThinking}`, text, (): Bead => ({
          kind: 'bead',
          id,
          lane,
          tool: 'Thought',
          doing: 'Thinking',
          status: isLive ? 'running' : 'ok',
          ...timesOf(part.startedAt, isLive ? undefined : part.endedAt),
          body: { kind: 'thinking', text, ...(isLive ? { live: true } : {}) },
          ...(isLive ? {} : { unmarked: true }),
          ...(look.showThinking ? { opensItself: true } : {}),
        })));
      } else if (part.kind === 'tool') {
        const tool = tools.get(part.callId);
        if (!tool || hidden.has(tool.callId)) return;
        const agent = looksAfter.get(tool.callId);
        if (agent !== undefined && shownAgents.has(agent)) return;
        if (agent !== undefined) {
          // An earlier reply started it, and has its row far above. Once something else was asked, that one is enough.
          shownAgents.add(agent);
          const row = look.isPast ? undefined : agentRow(agent, `agent:${message.id}:${agent}`, lane);
          if (!row) return;
          joinBranches();
          out.push(row);
          return;
        }
        joinBranches();
        const { server } = tool;
        if (server) {
          const known = look.programServers?.find((other) => isSameServer(other, server));
          out.push(cache.bead(tool, `${lane}:${JSON.stringify(known)}`, () => serverBead(tool, server, lane, known)));
          return;
        }
        const isWaiting = tool.status === 'running' && !isOver && waiting.has(waitingCall({ sessionId: message.sessionId, callId: tool.callId }));
        const bead = cache.bead(tool, `${lane}:${isOver}:${message.isCutOff}:${isWaiting}`, () => toolBead(callIn(message, tool), lane, from, message.isCutOff, isWaiting));
        out.push(bead);
        writeFiles(filesOfCall(tool.callId));
        if (tool.status !== 'done') return;
        const { added = 0, removed = 0, path, kind } = tool.output ?? {};
        if (kind !== 'diff' || added + removed === 0) return;
        sum.added += added;
        sum.removed += removed;
        if (path) sum.files.add(path);
        else sum.isUncounted = true;
      } else if (part.kind === 'agent') {
        const work = workOf(part.sessionId);
        branchAt(work?.startedAt);
        const calledAs = startedAs[agentsHere.findIndex(({ id }) => id === part.sessionId)];
        const { branch, status, sum: inner } = writeAgent(out, part.sessionId, lane, depth, calledAs);
        branches.push(branch);
        sum.agents += 1;
        if (status === 'failed') sum.failedAgents += 1;
        sum.tools += inner.tools;
        addCost(sum, inner.cost);
      } else {
        branchAt(part.run.startedAt);
        const { branch, sum: inner } = writeWorkflow(out, part.run, lane, depth);
        branches.push(branch);
        sum.workflows += 1;
        if (part.run.status === 'failed') sum.failedWorkflows += 1;
        sum.tools += inner.tools;
        addCost(sum, inner.cost);
      }
    });
    joinBranches();
    writeOtherFiles();
    return sum;
  };

  /** The work done in a session of its own, or what is known of it without that. */
  const writeWork = (out: LaneEvent[], sessionId: string, lane: string, rowId: string, depth: number): Sum => {
    const work = workOf(sessionId);
    const sum = newSum();
    if (work && work.reply.length > 0 && depth < MAX_DEPTH) {
      for (const { message, thinking } of work.reply) writeMessage(out, message, thinking, lane, depth + 1, sum);
    } else if (work?.run) {
      sum.tools = work.run.tools;
      addCost(sum, work.run);
      if (work.reply.length === 0) missing.set(rowId, sessionId);
    }
    return sum;
  };

  /** Why a lane failed, unless a call on it that failed says so already. */
  const writeError = (out: LaneEvent[], lane: string, error: string | undefined, sum: Sum): void => {
    const why = error?.trim();
    if (!why || sum.errors.some((e) => e.trim() && (e.includes(why) || why.includes(e.trim())))) return;
    const id = `error:${lane}`;
    out.push(cache.text(id, lane, why, () => ({
      kind: 'row', id, lane, label: '', body: { kind: 'text', text: '', error: why, failed: true },
    })));
  };

  const writeAgent = (
    out: LaneEvent[], sessionId: string, parent: string, depth: number, calledAs = 'agent',
  ): { readonly branch: Branch; readonly status: RunStatus | undefined; readonly sum: Sum } => {
    const work = workOf(sessionId);
    const id = `spawn:${sessionId}`;
    if (!work) {
      // One of the assistant can be on another machine, and what is known of it on its way here. Opening it looks for it.
      const facts: Pick<Extract<LaneEvent, { readonly kind: 'spawn' }>, 'result' | 'agentId'> = look.startedBy === undefined
        ? { result: [{ text: 'deleted', tone: 'plain' }] } : { agentId: sessionId };
      out.push({ kind: 'spawn', id, parent, lane: sessionId, label: calledAs, ...facts, foldsItself: true });
      return { branch: { lane: sessionId, endedAt: 0 }, status: undefined, sum: newSum() };
    }
    const status = statusOf(work);
    const inner: LaneEvent[] = [];
    const sum = writeWork(inner, sessionId, sessionId, id, depth);
    if (status === 'failed') writeError(inner, sessionId, lastOf(work)?.error, sum);
    const endedAt = endOf(work, status);
    out.push({
      kind: 'spawn',
      id,
      parent,
      lane: sessionId,
      label: work.title,
      note: firstLine(work.task),
      closedNote: status === 'running' ? (work.awayOn === undefined ? stepOn(sessionId, inner) : `On ${work.awayOn}, which can't be reached now`) : status === 'failed' ? firstLine(lastOf(work)?.error) : undefined,
      agentId: sessionId,
      ...factsOf(sum),
      ...agentStands(work, status),
      ...(status === 'failed' ? { problem: true } : {}),
      foldsItself: true,
    }, ...inner);
    return { branch: { lane: sessionId, endedAt }, status, sum };
  };

  /** How an agent is getting on. */
  const agentStands = (work: AgentWork, status: RunStatus): RowFacts => (status === 'running' && work.holds
    ? { result: [{ text: work.holds, tone: 'live' }] }
    : { ...timesOf(work.startedAt, endOf(work, status)), result: (lastOf(work) ?? work.run)?.isCutOff ? CUT_OFF : RUN_RESULT[status] });

  /** The row of an agent in a reply that did not start it. */
  const agentRow = (sessionId: string, id: string, lane: string): Bead | undefined => {
    const work = workOf(sessionId);
    if (!work) return undefined;
    const status = statusOf(work);
    return {
      kind: 'bead',
      id,
      lane,
      tool: 'Agent',
      arg: work.title,
      status: status === 'running' ? (work.holds ? 'waiting' : 'running') : status === 'completed' ? 'ok' : status === 'failed' ? 'error' : 'cancelled',
      agentId: sessionId,
      ...agentStands(work, status),
    };
  };

  const writeWorkflow = (out: LaneEvent[], run: WorkflowRunView, parent: string, depth: number): { readonly branch: Branch; readonly sum: Sum } => {
    const lane = `wf:${run.runId}`;
    const isLive = run.status === 'running' || run.status === 'waiting_approval';
    const sum = newSum();
    const inner: LaneEvent[] = [];
    const steps = new Map(run.steps.map((s) => [s.id, s]));
    const isOver = (s: WorkflowStepView): boolean => !isLive || s.status === 'done' || s.status === 'failed' || s.status === 'skipped';
    /** A step that waits for an answer on another machine, where its work and the card are, or to be stopped there. */
    const waitsElsewhere = (s: WorkflowStepView): boolean => s.waitsOn !== undefined;
    const hasLane = (s: WorkflowStepView): boolean =>
      s.kind !== 'approval' && !waitsElsewhere(s) && (s.startedAt !== undefined || s.status === 'done' || s.status === 'running');

    const afterFailed = new Map<string, boolean>();
    /** Whether a step before this one failed, also with others in between that could not run either. */
    const isAfterFailed = ({ id, dependsOn }: WorkflowStepView): boolean => {
      const known = afterFailed.get(id);
      if (known !== undefined) return known;
      afterFailed.set(id, false);
      const is = dependsOn.some((before) => {
        const step = steps.get(before);
        return step?.status === 'failed' || (step?.status === 'skipped' && isAfterFailed(step));
      });
      afterFailed.set(id, is);
      return is;
    };

    /** What a step that has not begun is waiting for, or why it never did. */
    const waitsFor = (step: WorkflowStepView): string => {
      if (step.status === 'skipped' && !isAfterFailed(step) && run.status !== 'cancelled') return 'skipped';
      if (!isLive || step.status !== 'pending') return 'not run';
      if (step.kind === 'approval') return 'will ask you';
      const open = step.dependsOn.flatMap((id) => { const s = steps.get(id); return s && !isOver(s) ? [s] : []; });
      if (open.some((s) => s.kind === 'approval')) return 'after your answer';
      if (open.length > 1) return `after ${open.length} steps`;
      return open[0] ? `after ${open[0].name}` : 'next';
    };

    /** A step with no work of its own to show takes one row. */
    const writeStepRow = (step: WorkflowStepView, on: string): void => {
      const row = { kind: 'bead', id: `step:${run.runId}:${step.id}`, lane: on, tool: step.name } as const;
      if (step.waitsOn && waitsElsewhere(step)) {
        inner.push({ ...row, status: 'running', result: [{ text: step.waitsOn, tone: 'live' }], ...timesOf(step.startedAt, undefined) });
      } else if (step.kind !== 'approval' || step.status === 'pending' || step.status === 'skipped' || (step.status === 'failed' && !step.answer)) {
        inner.push({ ...row, status: 'waiting',result: [{ text: waitsFor(step), tone: 'plain' }] });
      } else if (!isOver(step)) {
        inner.push({ ...row, status: 'running', result: [{ text: 'waiting for you', tone: 'live' }], ...timesOf(step.startedAt, undefined) });
      } else {
        const isYes = step.status === 'done';
        inner.push({
          ...row,
          status: isYes ? 'ok' : step.status === 'failed' ? 'error' : 'cancelled',
          result: [{ text: step.answer ?? (isYes ? 'approved' : 'not answered'), tone: isYes ? 'plain' : 'error' }],
          ...timesOf(step.startedAt, step.finishedAt),
        });
      }
    };

    /** `isQuiet`: it is done, and so are the steps on its lane. */
    const writeStep = (step: WorkflowStepView, on: string, isQuiet: boolean, hasFollowers: boolean): string | undefined => {
      if (!hasLane(step)) {
        writeStepRow(step, on);
        return undefined;
      }
      const stepLane = `step:${run.runId}:${step.id}`;
      const id = `spawn:${stepLane}`;
      const work: LaneEvent[] = [];
      const own = step.sessionId ? writeWork(work, step.sessionId, stepLane, id, depth + 1) : newSum();
      if (step.status === 'failed') writeError(work, stepLane, step.error, own);
      sum.tools += own.tools;
      addCost(sum, own.cost);
      const result: readonly ResultPart[] = step.status === 'done' ? RUN_RESULT.completed
        : step.status === 'failed' ? RUN_RESULT.failed
          : step.status === 'skipped' ? RUN_RESULT.cancelled
            : isLive ? RUN_RESULT.running
              : [{ text: run.status === 'cancelled' ? 'cancelled' : 'interrupted', tone: 'plain' }];
      const doing = step.status === 'failed' ? firstLine(step.error) : isOver(step) ? undefined : stepOn(stepLane, work);
      inner.push({
        kind: 'spawn',
        id,
        parent: on,
        lane: stepLane,
        label: step.name,
        note: step.where,
        closedNote: doing && [step.where, doing].filter(Boolean).join(' · '),
        ...(step.sessionId ? { agentId: step.sessionId } : {}),
        ...factsOf(own),
        ...timesOf(step.startedAt, isOver(step) ? step.finishedAt ?? run.finishedAt ?? step.startedAt : undefined),
        result,
        ...(step.status === 'failed' ? { problem: true } : {}),
        // The steps that wait for it show beside it as long as there is something to say of them.
        ...(!hasFollowers || (isQuiet && look.isPast) ? { foldsItself: true } : { ownEvents: work.length }),
      }, ...work);
      return stepLane;
    };

    /**
     * Steps in the order they can run. Those that can run at the same time stand together, each with
     * the steps that only wait for it, and end together before whatever waits for several of them.
     */
    const place = (from: readonly WorkflowStepView[], on: string): void => {
      let left = from;
      while (left.length > 0) {
        const ids = new Set(left.map((s) => s.id));
        const free = left.filter((s) => !s.dependsOn.some((id) => ids.has(id)));
        const together = free.length > 0 ? free : left;
        const placed = new Set<string>();
        const ended: string[] = [];
        for (const step of together) {
          const chain = new Set([step.id]);
          const followers = free.length < 2 ? [] : left.filter((s) => {
            const waits = s.dependsOn.filter((id) => ids.has(id));
            if (waits.length === 0 || waits.some((id) => !chain.has(id))) return false;
            chain.add(s.id);
            return true;
          });
          const stepLane = writeStep(step, on, [step, ...followers].every((s) => s.status === 'done'), followers.length > 0);
          place(followers, stepLane ?? on);
          if (stepLane && [step, ...followers].every(isOver)) ended.push(stepLane);
          for (const id of chain) placed.add(id);
        }
        if (ended.length > 0) inner.push(mergeOf(ended));
        left = left.filter((s) => !placed.has(s.id));
      }
    };
    place(run.steps, lane);

    const done = `${run.steps.filter((s) => s.status === 'done').length} of ${countOf(run.steps.length, 'step')}`;
    const results: Readonly<Record<WorkflowRunView['status'], readonly ResultPart[]>> = {
      running: [{ text: done, tone: 'live' }],
      waiting_approval: [{ text: 'waiting for you', tone: 'live' }],
      interrupted: [{ text: 'interrupted', tone: 'warn' }],
      completed: RUN_RESULT.completed,
      failed: [{ text: `✕ ${done}`, tone: 'error' }],
      cancelled: RUN_RESULT.cancelled,
    };
    const endedAt = isLive ? undefined
      : run.finishedAt ?? Math.max(run.startedAt, ...run.steps.map((s) => s.finishedAt ?? s.startedAt ?? 0));
    out.push({
      kind: 'spawn',
      id: `spawn:${lane}`,
      parent,
      lane,
      label: run.name,
      ...factsOf(sum),
      ...timesOf(run.startedAt, endedAt),
      result: results[run.status],
      ...(run.status === 'failed' ? { problem: true } : {}),
      ...(run.status === 'completed' && look.isPast ? { foldsItself: true } : {}),
    }, ...inner);
    return { branch: { lane, endedAt }, sum };
  };

  if (reply.isSummary) {
    const id = `summary:${reply.id}`;
    const row = cache.text(id, SPINE, reply.content, (): Bead => ({
      kind: 'bead', id, lane: SPINE, tool: shownMessage(reply), status: 'ok', unmarked: true, body: { kind: 'text', text: reply.content },
    }));
    return { events: [row], missing, uses };
  }

  const rows: LaneEvent[] = [];
  const sum = writeMessage(rows, reply, look.thinking, SPINE, 0);
  const isOver = reply.deliveryState !== 'streaming';
  const head: LaneEvent = {
    kind: 'head',
    id: `turn:${reply.id}`,
    ...(holdsOnlyStarted(reply) ? { label: `started by ${look.startedBy ?? 'you'}` } : {
      label: reply.model ?? look.model,
      // An imported reply has a single time when its program does not say how long it took.
      ...(isOver && reply.updatedAt === reply.createdAt ? {} : timesOf(reply.createdAt, isOver ? reply.updatedAt : undefined)),
    }),
    ...factsOf(sum),
    result: headResult(reply, sum),
  };
  return { events: [head, ...rows], missing, uses, agentsBefore };
}

/** How the turn went, in the few words its first row has room for. */
function headResult(reply: MessageRecord, sum: Sum): readonly ResultPart[] {
  if (reply.deliveryState === 'streaming') return [{ text: 'working', tone: 'live' }];
  const parts: ResultPart[] = [];
  const say = (text: string, tone: ResultPart['tone'] = 'plain'): void => {
    if (parts.length > 0) parts.push({ text: ' · ', tone: 'plain' });
    parts.push({ text, tone });
  };
  const end = endWord(reply);
  if (end) say(end, end === 'failed' ? 'error' : 'plain');
  if (sum.agents + sum.workflows > 0) {
    // The number of tools has a column of its own.
    if (sum.failedWorkflows > 0) say(`${countOf(sum.failedWorkflows, 'workflow')} failed`, 'error');
    if (sum.failedAgents > 0) say(`${countOf(sum.failedAgents, 'agent')} failed`, 'error');
    if (sum.failedWorkflows + sum.failedAgents === 0) {
      if (sum.agents > 0) say(countOf(sum.agents, 'agent'));
      if (sum.workflows > 0) say(countOf(sum.workflows, 'workflow'));
    }
  } else if (sum.tools > 0) {
    say(countOf(sum.tools, 'tool'));
  }
  const changed = changeParts(sum.added, sum.removed);
  if (sum.agents + sum.workflows > 0 || changed.length === 0) {
    if (sum.failed > 0) say(`${sum.failed} failed`, 'error');
    return parts;
  }
  if (sum.files.size > 0 && !sum.isUncounted) say(countOf(sum.files.size, 'file'));
  return [...parts, { text: ' ', tone: 'plain' }, ...changed];
}
