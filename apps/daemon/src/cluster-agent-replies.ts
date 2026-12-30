/**
 * The replies of an agent that works on another of the user's machines: how that machine tells of them, and how they stand
 * in the agent's chat here. Each has a message of its own here, with the steps in their places among the texts.
 */
import {
  addTextPart, MessagePartSchema, ToolActivitySummarySchema, withProgress,
  type MessagePart, type MessageRecord, type SessionEvent, type ToolActivitySummary,
} from '@goodvibes/contracts';
import { z } from 'zod';

/** The call with which the machine that shows an agent asks for what a step of it gave back. */
export const OUTPUTS_CALL = 'agent.outputs';
export const OutputsWantedSchema = z.object({
  /** The agent's session on the machine that asks. */
  agentId: z.string().min(1),
  turnId: z.string().min(1),
  callIds: z.array(z.string().min(1)),
});
export const OutputsSchema = z.array(z.object({ callId: z.string(), text: z.string() }));
export type KeptOutput = z.infer<typeof OutputsSchema>[number];

/** A machine with a later version may tell of things that are not known here. Those are left out. */
const knownOnly = <T extends z.ZodType>(schema: T) => z.array(z.unknown()).transform((items): z.output<T>[] => items.flatMap((item) => {
  const known = schema.safeParse(item);
  return known.success ? [known.data] : [];
}));

/** The agents and workflows that it has started are on its machine. */
const isTextOrStep = ({ kind }: MessagePart): boolean => kind === 'text' || kind === 'tool';

const ReplyThereSchema = z.object({
  /** Which one it is, counted from the first of the job. */
  reply: z.number().int().nonnegative(),
  parts: knownOnly(MessagePartSchema).transform((parts) => parts.filter(isTextOrStep)),
  tools: knownOnly(ToolActivitySummarySchema),
  /** How it ended, when it has no real end. */
  isCancelled: z.boolean().optional(),
  isCutOff: z.boolean().optional(),
  isSteered: z.boolean().optional(),
  /** What it failed with, when the agent went on after that with a message that had come for it. */
  error: z.string().optional(),
  /** When it began, and when it ended. It may only get to the other machine long after that. */
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
});
/** One reply with all its steps, as it is on the machine of the agent. Its text comes with those of the others. */
export type ReplyThere = z.infer<typeof ReplyThereSchema>;

const RepliesSchema = knownOnly(ReplyThereSchema);

const StepThereSchema = z.object({ reply: z.number().int().nonnegative(), tool: ToolActivitySummarySchema });
/** One step that has begun, has got further or has ended. */
export type StepThere = z.infer<typeof StepThereSchema>;

export function replyThere(reply: number, { parts = [], tools = [], deliveryState, error, isCutOff, isSteered, createdAt, updatedAt }: MessageRecord): ReplyThere {
  return {
    reply,
    parts: parts.filter(isTextOrStep),
    tools,
    startedAt: createdAt,
    ...(deliveryState === 'streaming' ? {} : { endedAt: updatedAt }),
    ...(deliveryState === 'cancelled' ? { isCancelled: true } : {}),
    ...(isCutOff ? { isCutOff } : {}),
    ...(isSteered ? { isSteered } : {}),
    ...(deliveryState === 'failed' && error ? { error } : {}),
  };
}

export const readReplies = (raw: unknown): readonly ReplyThere[] => RepliesSchema.safeParse(raw).data ?? [];

export const readStep = (raw: unknown): StepThere | undefined => StepThereSchema.safeParse(raw).data;

/**
 * A step as it is shown here: with its times by the clock of this machine, which is `ahead` of the one it runs on. When it
 * says that a server needs a sign-in, that is done there.
 */
export function stepHere({ server, startedAt, finishedAt, progressSince, ...step }: ToolActivitySummary, ahead: number, machine: string): ToolActivitySummary {
  return {
    ...step,
    ...(server ? { label: `${step.label} Sign in on ${machine}.` } : {}),
    startedAt: startedAt + ahead,
    ...(finishedAt === undefined ? {} : { finishedAt: finishedAt + ahead }),
    ...(progressSince === undefined ? {} : { progressSince: progressSince + ahead }),
  };
}

/** Begins the ids of the messages here that show what an agent on another machine writes. */
export const FROM_AGENT = 'rmsg_';
/** Up to 4.5.0 they said nothing of the job, and one message could hold several replies. */
const OLDER_REPLY = /^rmsg_[0-9a-f]{8}-[0-9a-f]{3}$/;

/** The message here for one reply of a job. A restart finds it again by this. */
export const replyId = (jobId: string, reply: number): string => `${FROM_AGENT}${jobId}_${reply}`;

/** The job and the reply that a message shows; undefined for any other message. */
export function replyOf(messageId: string | undefined): { readonly jobId: string; readonly reply: number } | undefined {
  const [, jobId, reply] = /^rmsg_(.+)_(\d+)$/.exec(messageId ?? '') ?? [];
  return jobId === undefined ? undefined : { jobId, reply: Number(reply) };
}

/** The turns of these messages that another machine has worked on. */
export const turnsElsewhere = (messages: readonly MessageRecord[]): ReadonlySet<string> =>
  new Set(messages.flatMap(({ id, turnId }) => (turnId !== undefined && id.startsWith(FROM_AGENT) ? [turnId] : [])));

/** The messages of a session that show what the agent has written for this job, which was given away at `since`. */
export function repliesOf(messages: readonly MessageRecord[], jobId: string, since: number): readonly MessageRecord[] {
  const own = messages.filter(({ id }) => replyOf(id)?.jobId === jobId);
  return own.length > 0 ? own : messages.filter(({ id, createdAt }) => OLDER_REPLY.test(id) && createdAt >= since);
}

/**
 * The end of a turn here whose reply was written on another machine, as it is now. `goesOn`: the agent goes on with it in
 * another turn, as after a pause.
 */
export function endOfTurn(turnId: string, { id, sessionId, content, deliveryState, error = '' }: MessageRecord, goesOn: boolean): SessionEvent {
  const turn = { sessionId, turnId, assistantMessageId: id };
  if (deliveryState === 'failed') return { type: 'turn.failed', ...turn, error };
  if (deliveryState === 'cancelled') return { type: 'turn.cancelled', ...turn, partialContent: content, ...(goesOn ? { isPaused: true } : {}) };
  return { type: 'turn.completed', ...turn, content };
}

/** The parts of a reply that is being written. Those of one that has ended can hold their own text, and what is written next would not show. */
export const underway = (parts: readonly MessagePart[]): MessagePart[] => parts.map((part) => (part.kind === 'text' ? { kind: 'text', at: part.at } : part));

/** The parts of a reply whose text was `before` and is `content` now. */
export function partsFor(parts: readonly MessagePart[], before: string, content: string, now: number): readonly MessagePart[] {
  if (content === before) return parts;
  const open = underway(parts);
  if (content.startsWith(before)) return addTextPart(open, before.length, content.slice(before.length), now);
  if (before.startsWith(content)) return open.filter((part) => part.kind !== 'text' || part.at < content.length);
  return [...open.filter(({ kind }) => kind !== 'text'), ...(content.trim() ? [{ kind: 'text', at: 0 } as const] : [])];
}

/** The steps of an agent that is over: what still runs then never gets a result. */
export const endedSteps = (tools: readonly ToolActivitySummary[], now: number): ToolActivitySummary[] => tools.map((step) => (
  step.status === 'running' ? { ...withProgress(step), status: 'cancelled', finishedAt: now } : step));

/** The steps of one that goes on without being followed from here. */
export const stepsGoingOn = (tools: readonly ToolActivitySummary[]): ToolActivitySummary[] => tools.map((step) => (
  step.status === 'running' ? { ...step, goesOn: true } : step));
