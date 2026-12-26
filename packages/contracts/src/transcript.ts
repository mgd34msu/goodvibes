import { z } from 'zod';

/**
 * The order a reply happened in. A message keeps its whole text, thinking and tool calls; its parts
 * say where each of them, and each agent and workflow it started, came. The daemon and its clients
 * keep them with the same functions, in `message-parts.ts`, so a session looks the same live and
 * opened again.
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
  /** The notice of a step that waits for something on another machine: an answer, or its Stop. */
  waitsOn: z.string().optional(),
  /** The other machine it runs on, or why it runs here although it was meant for one. */
  where: z.string().optional(),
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

/** What everything that waits for a run says while the run has a question for the user. */
export const waitsForAnswer = (workflowName: string): string => `Waits for your answer in the workflow "${workflowName}"`;

/** Of a step that a restart cut off while its tool may have been at work. Another machine that did the step says it with the same words. */
export const MAY_HAVE_BEEN_DONE = 'It is not known whether this was done.';

/** A run that starts, waits, goes on or ends says so with a node of the fleet that has this before its id. */
export const WORKFLOW_NODE_PREFIX = 'svc_workflow_';
/** The same for the checks of a commit or pull request that are watched. */
export const CI_WATCH_NODE_PREFIX = 'svc_ci_watch_';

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

/**
 * How a reply that is being written is divided (`withDivision`). It goes to a device that can't tell that from the pieces: some
 * of the text goes out later, because it might have been the beginning of something that is hidden from the device.
 */
export const ReplyDivisionSchema = z.object({
  parts: z.array(MessagePartSchema),
  /** Up to where in the text, and in the thinking, that holds. */
  text: z.number().int().nonnegative(),
  thinking: z.number().int().nonnegative(),
});
export type ReplyDivision = z.infer<typeof ReplyDivisionSchema>;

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
