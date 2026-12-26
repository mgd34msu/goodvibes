/**
 * Which messages of a conversation in OpenCode GoodVibes knows. The user can write in the same conversation in OpenCode,
 * and what they wrote there stands nowhere else.
 */
type Fields = Readonly<Record<string, unknown>>;

const MARK = 'goodvibes';

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

/** What GoodVibes sends along with its messages. OpenCode keeps it and does not show it to the model. */
export const markOf = (sessionId: string): Fields => ({ [MARK]: sessionId });

/** Whether a message, or a part of one, was sent by GoodVibes for this session. */
export const isMarked = ({ metadata }: Fields, sessionId: string): boolean => record(metadata)[MARK] === sessionId;

/** Whether a part shows that OpenCode 1 wrote the message to shorten the conversation. */
export const isOfCompaction = ({ type, metadata }: Fields): boolean =>
  type === 'compaction' || record(metadata)['compaction_continue'] === true;

/** Whether a message is the one that tells the model in OpenCode 2 that its conversation is a copy. */
export const isCopyNotice = ({ type, text }: Fields): boolean =>
  type === 'synthetic' && typeof text === 'string' && text.startsWith('<fork-notice>');

/** Whether a part shows that OpenCode 1 wrote the message to tell what a helper has done. */
export const isHelperReport = ({ type, synthetic, text }: Fields): boolean =>
  type === 'text' && synthetic === true && typeof text === 'string' && text.startsWith('<task id="');
