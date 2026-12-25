/** Replies Claude begins without a message: which frames are part of one, and what is kept of it until it is shown. */
import type { OwnTurnCause } from '@goodvibes/contracts';
import { asPlainRecord } from './approval-guard.ts';
import type { ReplyCost } from './reopened-total.ts';

type Frame = Readonly<Record<string, unknown>>;

/** How long Claude may take to begin the reply it was seen to go on for. */
export const BEGIN_WAIT_MS = 2 * 60_000;
/** How long a request waits for the reply it is part of to be shown, and for the first sign of one. */
export const SHOWN_WAIT_MS = 2 * 60_000;
export const SIGN_WAIT_MS = 5_000;

export interface KeptFrame {
  readonly frame: Frame;
  /** What the reply that ends with this result has cost. */
  readonly cost: ReplyCost;
}

/** What Claude has written by itself since its last reply that was shown. */
export interface OwnReply<Program> {
  readonly program: Program;
  readonly causes: OwnTurnCause[];
  readonly kept: KeptFrame[];
  hasBegun: boolean;
  /** Claude has read a message of the user since the last of it. */
  isOlderThanLastTurn: boolean;
}

/** Whether Claude is replying: only then does the main conversation, not a helper's, send one of these. */
export function isPartOfReply(frame: Frame): boolean {
  if (frame['parent_tool_use_id']) return false;
  const { type } = frame;
  return type === 'assistant' || type === 'user' || type === 'stream_event' || type === 'result'
    || (type === 'system' && frame['subtype'] === 'init');
}

/** Claude Code confirms that it has taken a report of a task. Nothing was replied and nothing ends with it. */
export function isReceipt(frame: Frame): boolean {
  return frame['type'] === 'result'
    && asPlainRecord(frame['origin'])?.['kind'] === 'task-notification'
    && frame['num_turns'] === 0
    && frame['is_error'] !== true
    && !(typeof frame['result'] === 'string' && frame['result'].trim());
}
