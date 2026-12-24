import { z } from 'zod';

/**
 * The order a reply happened in. A message keeps its whole text, thinking and tool calls; its parts
 * say where each of them, and each agent and workflow it started, came. The daemon and its clients
 * keep them with the same functions, so a session looks the same live and opened again.
 */

export const WorkflowStepViewSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  kind: z.enum(['prompt', 'tool', 'approval']),
  dependsOn: z.array(z.string()),
  status: z.enum(['pending', 'running', 'waiting_approval', 'done', 'failed', 'skipped']),
  attempts: z.number().int().nonnegative(),
  startedAt: z.number().int().optional(),
  finishedAt: z.number().int().optional(),
  error: z.string().optional(),
  /** What was answered, for a step that asked. */
  answer: z.string().optional(),
  /** The session the step's work happens in. */
  sessionId: z.string().min(1).optional(),
});
export type WorkflowStepView = z.infer<typeof WorkflowStepViewSchema>;

export const WorkflowRunViewSchema = z.object({
  runId: z.string().min(1),
  name: z.string(),
  status: z.enum(['running', 'waiting_approval', 'interrupted', 'completed', 'failed', 'cancelled']),
  startedAt: z.number().int(),
  finishedAt: z.number().int().optional(),
  /** Every step comes after the steps it depends on. */
  steps: z.array(WorkflowStepViewSchema),
});
export type WorkflowRunView = z.infer<typeof WorkflowRunViewSchema>;

export const MessagePartSchema = z.discriminatedUnion('kind', [
  /** Reply text from `at` in the message's content up to the next text; `text` when the content no longer has it. */
  z.object({ kind: z.literal('text'), at: z.number().int().nonnegative(), text: z.string().optional() }),
  /** Thinking from `at` in the message's thinking up to the next. */
  z.object({
    kind: z.literal('thinking'),
    at: z.number().int().nonnegative(),
    startedAt: z.number().int().optional(),
    endedAt: z.number().int().optional(),
  }),
  z.object({ kind: z.literal('tool'), callId: z.string().min(1) }),
  z.object({ kind: z.literal('agent'), sessionId: z.string().min(1) }),
  z.object({ kind: z.literal('workflow'), run: WorkflowRunViewSchema }),
]);
export type MessagePart = z.infer<typeof MessagePartSchema>;

/** Text the app showed in a session that no message holds: notices, errors and the output of `!` commands. */
export const SessionNoteSchema = z.object({
  id: z.string().min(1).max(128),
  sessionId: z.string().min(1),
  /** The message it was shown after; none when it came before the first. */
  afterMessageId: z.string().optional(),
  tone: z.enum(['plain', 'error']),
  text: z.string(),
  createdAt: z.number().int(),
});
export type SessionNote = z.infer<typeof SessionNoteSchema>;

export const MAX_SESSION_NOTES = 500;
export const MAX_SESSION_NOTE_CHARS = 64 * 1024;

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
  return parts.map((p) => {
    if (p.kind === 'thinking') return { ...p, at: clean(thinking.slice(0, p.at)).length };
    if (p.kind !== 'text') return p;
    return { ...p, at: clean(content.slice(0, p.at)).length, ...(p.text !== undefined ? { text: clean(p.text) } : {}) };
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
