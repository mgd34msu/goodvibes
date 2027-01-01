/**
 * The ids of tool calls, as a provider takes them. A chat keeps each call with the id its model gave it, and when the chat
 * goes on with another one, that provider can refuse the id for its characters or its length.
 */
import { createHash } from 'node:crypto';

interface TakenIds {
  readonly fit: RegExp;
  /** How long an id is that is made for it. */
  readonly length: number;
}

export const ANTHROPIC_IDS: TakenIds = { fit: /^[a-zA-Z0-9_-]{1,64}$/, length: 32 };
export const MISTRAL_IDS: TakenIds = { fit: /^[a-zA-Z0-9]{9}$/, length: 9 };
export const OPENAI_CHAT_IDS: TakenIds = { fit: /^.{1,40}$/s, length: 32 };
export const OPENAI_RESPONSES_IDS: TakenIds = { fit: /^.{1,64}$/s, length: 32 };

/** The id itself where it is taken, or else one made of it, which is the same for the call and its result. */
export const callIdFor = ({ fit, length }: TakenIds, id: string): string =>
  (fit.test(id) ? id : createHash('sha256').update(id).digest('hex').slice(0, length));
