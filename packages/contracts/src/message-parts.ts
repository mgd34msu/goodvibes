import type { AttachmentRecord, MessageRecord, ToolActivitySummary } from './core-records.ts';
import type { SessionEvent } from './index.ts';
import { firstChars } from './text-truncation.ts';
import type { MessagePart, ReplyDivision } from './transcript.ts';

/**
 * How the daemon and its clients keep a message's parts as things happen. Apart from the schemas,
 * so the web app does not load those when it starts.
 */

type Parts = readonly MessagePart[];

/** Thinking ends when anything else begins. */
export function endThinking(parts: Parts, now: number): Parts {
  const last = parts.at(-1);
  if (last?.kind !== 'thinking' || last.endedAt !== undefined) return parts;
  return [...parts.slice(0, -1), { ...last, endedAt: now }];
}

/** Whether what is at a place of the text or the thinking has its part already: one begins there, or behind it. */
const beginsLater = (parts: Parts, kind: 'text' | 'thinking', at: number): boolean =>
  parts.some((p) => p.kind === kind && p.at >= at);

/** Text `delta` arrived when the content was `at` long. The same parts come back when it carries on the text before it. */
export function addTextPart(parts: Parts, at: number, delta: string, now: number): Parts {
  if (parts.at(-1)?.kind === 'text' || !delta.trim() || beginsLater(parts, 'text', at)) return parts;
  return [...endThinking(parts, now), { kind: 'text', at }];
}

export function addThinkingPart(parts: Parts, at: number, delta: string, now: number): Parts {
  if (parts.at(-1)?.kind === 'thinking' || !delta.trim() || beginsLater(parts, 'thinking', at)) return parts;
  return [...parts, { kind: 'thinking', at, startedAt: now }];
}

const partId = (part: MessagePart): string | undefined => {
  if (part.kind === 'tool') return `tool:${part.callId}`;
  if (part.kind === 'agent') return `agent:${part.sessionId}`;
  return part.kind === 'workflow' ? `workflow:${part.run.runId}` : undefined;
};

/** Add a call, agent or workflow, or replace what is known of one that is there already. */
export function putPart(parts: Parts, part: MessagePart, now: number): Parts {
  const id = partId(part);
  const at = parts.findIndex((p) => partId(p) === id);
  if (at < 0) return [...endThinking(parts, now), part];
  const known = parts[at]!;
  if (part.kind !== 'workflow' || known.kind !== 'workflow') return parts;
  // A run that goes on after a restart no longer knows where its earlier steps worked.
  const sessions = new Map(known.run.steps.map((s) => [s.id, s.sessionId]));
  const steps = part.run.steps.map((s) => {
    const sessionId = s.sessionId ?? sessions.get(s.id);
    return sessionId ? { ...s, sessionId } : s;
  });
  return parts.with(at, { kind: 'workflow', run: { ...part.run, steps } });
}

/** The parts of a reply when the service says how it is divided. That may be ahead of the text that is here, or behind it. */
export function withDivision(parts: Parts, division: ReplyDivision): Parts {
  const ids = new Set(division.parts.map(partId));
  const isLater = (p: MessagePart): boolean => {
    if (p.kind !== 'text' && p.kind !== 'thinking') return !ids.has(partId(p));
    return p.at >= division[p.kind] && !beginsLater(division.parts, p.kind, p.at);
  };
  return [...division.parts, ...parts.filter(isLater)];
}

/** The attachments of a reply with those a call brought, each once: a call can report its result again. */
export function withToolAttachments(
  earlier: readonly AttachmentRecord[] | undefined,
  brought: readonly AttachmentRecord[],
): AttachmentRecord[] {
  const again = new Set(brought.map((file) => file.id));
  return [...(earlier ?? []).filter((file) => !again.has(file.id)), ...brought];
}

/** A call with what it says of itself while it runs; without `progress` it says nothing more. */
export function withProgress(call: ToolActivitySummary, progress?: string, since?: number): ToolActivitySummary {
  const { progress: _before, progressSince: _since, ...rest } = call;
  return { ...rest, ...(progress ? { progress } : {}), ...(progress && since !== undefined ? { progressSince: since } : {}) };
}

const RULE_NOTE = 'rule_';
const MODEL_FAILURE_NOTE = 'decision_model_';

/** The id of the note that says what a rule of a pack or a hook has to say in a turn: one for each rule and turn. */
export const ruleNoteId = (turnId: string, ruleId: string): string => `${RULE_NOTE}${turnId}_${ruleId}`.slice(0, 128);

/** The id of the note after a message that says that the decision model fails, and what happens instead. With `*` it fits all of them. */
export const modelFailureNoteId = (messageId: string): string => `${MODEL_FAILURE_NOTE}${messageId}`.slice(0, 128);

const isModelFailureNote = (id: string): boolean => id.startsWith(MODEL_FAILURE_NOTE);

/** What GoodVibes says about a reply while it runs. It belongs to the reply, so it is shown with it. */
export const isReplyNote = ({ id }: { readonly id: string }): boolean => id.startsWith(RULE_NOTE) || isModelFailureNote(id);

const WAIT_ROW = 'wait_';

/** The id of the row that says what a turn waits for before its message goes to the model. */
export const waitRowId = (turnId: string, what: string): string => `${WAIT_ROW}${turnId}_${what}`;

/** What a turn waits for that began by itself while as many others as can run at once are at work. */
export const PLACE_WAIT = 'place';

/** Such a row stands among the calls of a reply without being one: the model made none, and nothing was done. */
export const isWaitRow = ({ callId }: { readonly callId: string }): boolean => callId.startsWith(WAIT_ROW);

/** How the note begins that stands in the terminal for an app of an MCP server. The web app shows the app itself. */
export const MCP_APP_NOTE = '[MCP App UI Fallback]';

/** The text of each text part, given the content they point into. */
export function partTexts(parts: Parts, content: string): ReadonlyMap<MessagePart, string> {
  return sliceParts(parts.filter((p) => p.kind === 'text'), content);
}

/** The thinking of each thinking part. */
export function partThinking(parts: Parts, thinking: string): ReadonlyMap<MessagePart, string> {
  return sliceParts(parts.filter((p) => p.kind === 'thinking'), thinking);
}

function sliceParts(parts: ReadonlyArray<Extract<MessagePart, { at: number }>>, whole: string): ReadonlyMap<MessagePart, string> {
  return new Map(parts.map((p, i) => [
    p,
    p.kind === 'text' && p.text !== undefined ? p.text : whole.slice(p.at, parts[i + 1]?.at),
  ]));
}

/**
 * The turn ended. What it streamed stays as it was shown: when the final content is not that
 * text, for one because an agent only reports its last words, the parts keep their own.
 * Without `final`, the turn failed and its content is no reply.
 */
export function settleParts(parts: Parts, streamed: string, final: string | undefined, now: number): Parts {
  const ended = endThinking(parts, now);
  if (!ended.some((p) => p.kind === 'text')) return final?.trim() ? [...ended, { kind: 'text', at: 0 }] : ended;
  if (streamed === final) return ended;
  const texts = partTexts(ended, streamed);
  return ended.map((p) => (p.kind === 'text' ? { ...p, text: texts.get(p) ?? '' } : p));
}

/**
 * A reply up to a message of the user's that it has taken in: it goes on in a message of its own below that one. Its calls
 * that still run stay above and go on with it.
 */
export function upToMessage(reply: MessageRecord, now: number): MessageRecord {
  const { content, tools, parts } = reply;
  return {
    ...reply,
    deliveryState: 'sent',
    ...(tools ? { tools: tools.map((call) => (call.status === 'running' ? { ...call, goesOn: true } : call)) } : {}),
    ...(parts ? { parts: [...settleParts(parts, content, content, now)] } : {}),
    updatedAt: now,
  };
}

/** Whether a reply that is being written has neither said nor done anything yet. */
export const isStillEmpty = ({ content, thinking, tools, parts, attachments }: MessageRecord): boolean =>
  !content && !thinking && !tools?.length && !parts?.length && !attachments?.length;

/** A reply that failed: the reason stands below what was written of it, and by itself. */
export function failedReply(written: string, error: string): Pick<MessageRecord, 'content' | 'error' | 'parts'> {
  const hasText = written.trim() !== '';
  return {
    content: hasText ? `${written}\n\n> **Error:** ${error}` : `Error: ${error}`,
    error,
    // The apps show this text, and the reason under it.
    parts: hasText ? [{ kind: 'text', at: 0, text: written }] : [],
  };
}

/** What was written of a reply, without the reason it failed for. */
export function writtenOf({ content, error, deliveryState }: MessageRecord): string {
  if (deliveryState !== 'failed' || !error) return content;
  if (content === `Error: ${error}`) return '';
  const reason = `\n\n> **Error:** ${error}`;
  return content.endsWith(reason) ? content.slice(0, -reason.length) : content;
}

/** The same up to a request that got no answer, while calls still go on: the reason stands there, and the reply goes on in a message of its own below. */
export function upToFailure(reply: MessageRecord, error: string, now: number): MessageRecord {
  const { content, parts } = reply;
  return {
    ...upToMessage(reply, now),
    ...failedReply(content, error),
    ...(parts ? { parts: [...settleParts(parts, content, undefined, now)] } : {}),
    deliveryState: 'failed',
  };
}

/** The calls of such a message when the whole reply is over: what still runs then never gets a result. The same come back when there are none. */
export function withoutOpenCalls(tools: MessageRecord['tools'], now: number, isCutOff: boolean): MessageRecord['tools'] {
  if (!tools?.some(({ status, goesOn }) => goesOn && status === 'running')) return tools;
  return tools.map((call) => (call.goesOn && call.status === 'running'
    ? { ...withProgress(call), status: 'cancelled', finishedAt: now, ...(isCutOff ? { isCutOff } : {}) } : call));
}

/** Whether the end of a reply came because GoodVibes ended or the agent was paused. */
export const isEndCutOff = (event: SessionEvent): boolean => event.type === 'turn.cancelled' && (event.isCutOff === true || event.isPaused === true);

function endRuns(parts: Parts, now: number): MessagePart[] {
  return parts.map((p) => {
    if (p.kind !== 'workflow' || (p.run.status !== 'running' && p.run.status !== 'waiting_approval')) return p;
    const steps = p.run.steps.map((s) => (s.status === 'waiting_approval' ? { ...s, status: 'pending' as const } : s));
    return { ...p, run: { ...p.run, status: 'interrupted' as const, finishedAt: now, steps } };
  });
}

/** What of a message says how far it is. */
type Underway = Pick<MessageRecord, 'content' | 'deliveryState' | 'tools' | 'parts'>;

/** The same of the message in a copy of its session: a reply, its calls and its workflows go on only where they were started. */
export function endedInCopy({ content, deliveryState, tools, parts }: Underway, now: number): Omit<Underway, 'content'> {
  const isWritten = deliveryState === 'streaming';
  return {
    deliveryState: isWritten ? 'cancelled' : deliveryState,
    ...(tools ? { tools: tools.map((call) => (call.status === 'running' ? { ...withProgress(call), status: 'cancelled', finishedAt: now } : call)) } : {}),
    ...(parts ? { parts: endRuns(isWritten ? settleParts(parts, content, content, now) : parts, now) } : {}),
  };
}

interface OrderedMessage {
  readonly content: string;
  readonly thinking?: string | undefined;
  readonly tools?: ReadonlyArray<{ readonly callId: string; readonly startedAt: number }> | undefined;
  readonly parts?: Parts | undefined;
}

/** The agents and workflow steps that a message has started, by their sessions. */
export const startedSessions = ({ parts = [] }: { readonly parts?: Parts | undefined }): string[] => parts.flatMap((part) => {
  if (part.kind === 'agent') return [part.sessionId];
  return part.kind === 'workflow' ? part.run.steps.flatMap(({ sessionId }) => (sessionId ? [sessionId] : [])) : [];
});

const STARTING_TOOLS: Readonly<Record<string, 'agent' | 'workflow'>> = { delegate: 'agent', workflows_run: 'workflow' };

/** The calls that did no more than start an agent or a workflow the reply also lists, by id. */
export function startingCalls(message: {
  readonly tools?: ReadonlyArray<{ readonly callId: string; readonly toolName: string; readonly status: string }> | undefined;
  readonly parts?: Parts | undefined;
}): ReadonlySet<string> {
  const calls = new Set<string>();
  for (const kind of ['agent', 'workflow'] as const) {
    let started = message.parts?.filter((p) => p.kind === kind).length ?? 0;
    const starting = (message.tools ?? []).filter((t) => STARTING_TOOLS[t.toolName] === kind);
    // A call reports the failure of the workflow it ran, which the workflow says itself.
    const failed = kind === 'workflow' ? starting.filter((t) => t.status === 'error') : [];
    for (const call of [...starting.filter((t) => t.status === 'done' || t.status === 'running'), ...failed]) {
      if (started === 0) break;
      started -= 1;
      calls.add(call.callId);
    }
  }
  return calls;
}

/** How a reply that has no real end came to it, in the word beside it. The one that was stopped for an instruction has that below it. */
export function endWord(reply: Pick<MessageRecord, 'deliveryState' | 'isSteered' | 'isCutOff'>): 'failed' | 'cancelled' | 'cut off' | undefined {
  const { deliveryState, isSteered, isCutOff } = reply;
  if (deliveryState === 'failed') return 'failed';
  if (deliveryState !== 'cancelled' || isSteered) return undefined;
  return isCutOff ? 'cut off' : 'cancelled';
}

/** How the reason of a call begins that was not allowed, in the words of GoodVibes and of the programs. */
const DENIED = /^(?:You denied this[.:]|Denied\b|The user (?:denied|doesn't want to proceed))/;

/** Whether a call never ran because it was not allowed. */
export const wasDenied = ({ status, error }: Pick<ToolActivitySummary, 'status' | 'error'>): boolean =>
  (status === 'cancelled' || status === 'error') && DENIED.test(error ?? '');

/** The state of a call in the word beside it. Nobody has cancelled what was cut off, by itself or with its reply. */
export const callWord = <S extends ToolActivitySummary['status']>(
  call: { readonly status: S; readonly error?: string | undefined },
  isCutOff: boolean | undefined,
): S | 'cut off' | 'denied' => (wasDenied(call) ? 'denied' : call.status === 'cancelled' && isCutOff ? 'cut off' : call.status);

/** Up to 4.5.0 a look at an agent that was not done yet was kept as a failure, with this as its reason. */
const NOT_DONE_YET = 'The agent still works.';

/** A call as it stands in its message now: one still running in a reply that has ended never gets a result. */
export function callIn({ deliveryState }: Pick<MessageRecord, 'deliveryState'>, call: ToolActivitySummary): ToolActivitySummary {
  if (call.status === 'running' && deliveryState !== 'streaming' && !call.goesOn) return { ...call, status: 'cancelled' };
  if (call.status !== 'error' || call.error !== NOT_DONE_YET) return call;
  const { error: _notDone, ...rest } = call;
  return { ...rest, status: 'done' };
}

/** The most of an agent's name that the row of a call says. */
const MAX_AGENT_NAME = 64;

/** What the row of a call says that starts an agent. */
export const startsAgentLabel = (name: string): string => `Delegating subagent: ${firstChars(name, MAX_AGENT_NAME)}`;

/** The same for a call that waits for one. */
export const waitsForAgentLabel = (name: string | undefined): string =>
  (name ? `Waiting for the agent "${firstChars(name, MAX_AGENT_NAME)}"` : 'Waiting for an agent');

/** The same for a call that looks after the agents that were started before. */
export function managesAgentLabel(action: 'list' | 'look' | 'tell' | 'stop' | 'bring', name: string | undefined): string {
  const agent = name ? `the agent "${firstChars(name, MAX_AGENT_NAME)}"` : 'an agent';
  switch (action) {
    case 'list': return 'Checking the agents';
    case 'look': return `Checking ${agent}`;
    case 'tell': return `Telling ${agent} something`;
    case 'stop': return `Stopping ${agent}`;
    case 'bring': return `Bringing in the work of ${agent}`;
  }
}

/** Whether a call waits for an agent, by what its row says. */
export const isWaitForAgent = (label: string): boolean => /^(?:Waiting for (?:the agent "|an agent$)|Awaiting subagent )/.test(label.trim());

/** The name in the row of a call that starts an agent or waits for one, with no more than its first characters. */
export function agentNameIn(label: string): string | undefined {
  const [, waitedFor, started] = /^(?:Waiting for the agent "(.+)"|Delegating subagent: (.+))$/s.exec(label.trim()) ?? [];
  return waitedFor ?? started;
}

/** The first of `agents` that the row of such a call names. */
export function agentOfCall<T extends { readonly id: string; readonly title: string }>(label: string, agents: readonly T[]): T | undefined {
  const name = agentNameIn(label);
  if (name !== undefined) return agents.find(({ title }) => firstChars(title.trim(), MAX_AGENT_NAME).trim() === name);
  // Earlier versions said how its id begins.
  const start = /^Awaiting subagent (\S+)$/.exec(label.trim())?.[1];
  return start === undefined ? undefined : agents.find(({ id }) => id.startsWith(start));
}

/** Whether a call looks at a command in the background, by what its row says. The agent can do that every few seconds. */
export const isBackgroundCheck = (label: string): boolean => /^Background process: (?:list|output)$/.test(label.trim());

/** Whether a message is no reply, and only holds what was started in a session that had none yet. */
export const holdsOnlyStarted = (message: {
  readonly role: string;
  readonly turnId?: string | undefined;
  readonly content: string;
  readonly tools?: readonly unknown[] | undefined;
}): boolean => message.role === 'assistant' && message.turnId === undefined && !message.content && !message.tools?.length;

/** A message's parts. For one from before they were kept: thinking, then calls and agents by time, then the text. */
export function partsOf(message: OrderedMessage, agents: ReadonlyArray<{ readonly sessionId: string; readonly createdAt: number }> = []): Parts {
  if (message.parts) return message.parts;
  const work = [
    ...(message.tools ?? []).map((t) => ({ at: t.startedAt, part: { kind: 'tool', callId: t.callId } as const })),
    ...agents.map((a) => ({ at: a.createdAt, part: { kind: 'agent', sessionId: a.sessionId } as const })),
  ].sort((a, b) => a.at - b.at);
  return [
    ...(message.thinking?.trim() ? [{ kind: 'thinking', at: 0 } as const] : []),
    ...work.map((w) => w.part),
    ...(message.content.trim() ? [{ kind: 'text', at: 0 } as const] : []),
  ];
}
