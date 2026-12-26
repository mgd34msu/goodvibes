import type { AttachmentRecord, ToolActivitySummary } from './core-records.ts';
import type { MessagePart } from './transcript.ts';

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

/** Text `delta` arrived when the content was `at` long. The same parts come back when it carries on the text before it. */
export function addTextPart(parts: Parts, at: number, delta: string, now: number): Parts {
  if (parts.at(-1)?.kind === 'text' || !delta.trim()) return parts;
  return [...endThinking(parts, now), { kind: 'text', at }];
}

export function addThinkingPart(parts: Parts, at: number, delta: string, now: number): Parts {
  if (parts.at(-1)?.kind === 'thinking' || !delta.trim()) return parts;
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

/** The id of the note that says that the decision model failed, and what happens instead. */
export const modelFailureNoteId = (at: number): string => `${MODEL_FAILURE_NOTE}${at}`;

/** What GoodVibes says about a reply while it runs. It belongs to the reply, so it is shown with it. */
export const isReplyNote = ({ id }: { readonly id: string }): boolean => id.startsWith(RULE_NOTE) || id.startsWith(MODEL_FAILURE_NOTE);

const WAIT_ROW = 'wait_';

/** The id of the row that says what a turn waits for before its message goes to the model. */
export const waitRowId = (turnId: string, what: string): string => `${WAIT_ROW}${turnId}_${what}`;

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

/** Where the parts point once `clean` took secrets out of what they point into. */
export function movePartsForCleaning(parts: Parts, content: string, thinking: string, clean: (text: string) => string): Parts {
  const inThinking = cleanedPositions(parts.flatMap((p) => (p.kind === 'thinking' ? [p.at] : [])), thinking, clean);
  const inContent = cleanedPositions(parts.flatMap((p) => (p.kind === 'text' ? [p.at] : [])), content, clean);
  return parts.map((p) => {
    if (p.kind === 'thinking') return { ...p, at: inThinking(p.at) };
    if (p.kind !== 'text') return p;
    return { ...p, at: inContent(p.at), ...(p.text !== undefined ? { text: clean(p.text) } : {}) };
  });
}

/** The pieces of its text and thinking that `movePartsForCleaning` cleans on their own when something in the whole of it is hidden. */
export function piecesForCleaning(parts: Parts, content: string, thinking: string): readonly string[] {
  return (['text', 'thinking'] as const).flatMap((kind) => {
    const own = parts.filter((p): p is Extract<MessagePart, { at: number }> => p.kind === kind);
    const whole = kind === 'text' ? content : thinking;
    const cuts = cutsAt(own.map((p) => p.at));
    return [
      ...(cuts.length > 1 ? cuts.map((cut, i) => whole.slice(cut, cuts[i + 1])) : []),
      ...own.flatMap((p) => (p.kind === 'text' && p.text !== undefined ? [p.text] : [])),
    ];
  });
}

const cutsAt = (positions: readonly number[]): readonly number[] => [...new Set([0, ...positions])].sort((a, b) => a - b);

function cleanedPositions(positions: readonly number[], text: string, clean: (text: string) => string): (at: number) => number {
  if (!positions.some((at) => at > 0)) return (at) => at;
  const whole = clean(text);
  if (whole === text) return (at) => at;
  const cuts = cutsAt(positions);
  // Each piece begins where the one before it ends, unless something that is taken out crosses from one into the other:
  // then neither has its place at the cut, and the next piece begins where its own words do.
  const begins: number[] = [];
  let next = 0;
  let foundUpTo = 0;
  for (const [i, cut] of cuts.entries()) {
    const piece = clean(text.slice(cut, cuts[i + 1]));
    const found = findPiece(whole, piece, next, foundUpTo);
    begins.push(found?.start ?? next);
    if (found) foundUpTo = found.end;
    next = Math.min(whole.length, found ? found.next : next + piece.length);
  }
  for (let i = begins.length - 2; i >= 0; i -= 1) begins[i] = Math.min(begins[i]!, begins[i + 1]!);
  const moved = new Map(cuts.map((cut, i) => [cut, cut === 0 ? 0 : begins[i]!]));
  return (at) => moved.get(at) ?? at;
}

/** Fewer characters can stand anywhere in a text. */
const TELLING_CHARS = 6;

/** Of all the places from `from` on where the words stand, the one nearest to `expected`. */
function nearestIndexOf(whole: string, words: string, expected: number, from: number): number {
  const after = whole.indexOf(words, Math.max(expected, from));
  const inFront = whole.slice(from, expected + words.length).lastIndexOf(words);
  if (inFront < 0) return after;
  return after < 0 || expected - (from + inFront) <= after - expected ? from + inFront : after;
}

/** Where a piece is in `whole`, which it is not at `expected` when the cleaning changed one of its ends: then its middle or its other half is there. */
function findPiece(whole: string, piece: string, expected: number, from: number): { start: number; end: number; next: number } | undefined {
  const { length } = piece;
  if (whole.startsWith(piece, expected)) return { start: expected, end: expected + length, next: expected + length };
  const half = length >> 1;
  for (const [begin, end] of [[0, half], [half, length], [half >> 1, (half >> 1) + half]] as const) {
    const at = end - begin < TELLING_CHARS ? -1 : nearestIndexOf(whole, piece.slice(begin, end), expected + begin, from);
    if (at < 0) continue;
    let before = 0;
    while (before < begin && at - before > from && whole[at - before - 1] === piece[begin - before - 1]) before += 1;
    let after = end;
    while (after < length && whole[at + after - begin] === piece[after]) after += 1;
    return { start: at - before, end: at + after - begin, next: at + length - begin };
  }
  return undefined;
}

/** Parts for a copy of a session. A workflow under way goes on only in the session it was started in. */
export function endRunsInCopy(parts: Parts, now: number): Parts {
  return parts.map((p) => {
    if (p.kind !== 'workflow' || (p.run.status !== 'running' && p.run.status !== 'waiting_approval')) return p;
    const steps = p.run.steps.map((s) => (s.status === 'waiting_approval' ? { ...s, status: 'pending' as const } : s));
    return { ...p, run: { ...p.run, status: 'interrupted' as const, finishedAt: now, steps } };
  });
}

interface OrderedMessage {
  readonly content: string;
  readonly thinking?: string | undefined;
  readonly tools?: ReadonlyArray<{ readonly callId: string; readonly startedAt: number }> | undefined;
  readonly parts?: Parts | undefined;
}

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
