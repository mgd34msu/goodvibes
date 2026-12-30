/** What the user does in the chat of the assistant is done on the machine it works on, wherever they do it. */
import { createHash } from 'node:crypto';
import { ASSISTANT_CHAT_ID, type AssistantMachines, type RpcCall } from '@goodvibes/contracts';
import type { EventSink, PlaceOfCall } from '@goodvibes/kernel';
import { addPiece, FilePieceSchema } from './arriving-files.ts';
import { requestPrincipalStorage } from './auth-principals.ts';
import { messageIn } from './passed-messages.ts';
import { isRestrictedDevicePrincipal } from './principal-isolation.ts';

/** Those that change the chat they name, or what it does. */
const CHANGES_CHAT: ReadonlySet<string> = new Set([
  'turn.send', 'turn.resend', 'turn.cancel', 'turn.steer', 'turn.ahead', 'queue.edit', 'queue.delete',
  'session.addFile', 'session.update', 'session.setOverrides', 'session.rewind', 'session.delete', 'session.note', 'session.tightenCeiling',
  'session.compact', 'session.contextEdit', 'session.branch.switch', 'session.branch.summarize', 'session.restoreCheckpoint', 'compaction.restore',
  'autonomy.set', 'permissions.setMode', 'permissions.rules.add', 'exposure.clear',
]);
/** Those that answer something it has asked. */
const ANSWERS: ReadonlySet<string> = new Set(['approval.resolve', 'secretPrompt.submit', 'secretPrompt.cancel']);

type Asked = Pick<EventSink, 'getApproval' | 'listSecretPrompts'>;

const textIn = (params: object, name: string): string | undefined => {
  const value = (params as Readonly<Record<string, unknown>>)[name];
  return typeof value === 'string' ? value : undefined;
};

/** The card or the request for a password that a call answers. */
export function answeredCard(method: string, params: unknown): string | undefined {
  if (!ANSWERS.has(method) || params === null || typeof params !== 'object') return undefined;
  return textIn(params, 'approvalId') ?? textIn(params, 'promptId') ?? textIn(params, 'id');
}

/** Whether a call changes the chat of the assistant, or answers something it has asked in it. */
export function isForAssistant(sink: Asked, method: string, params: unknown): boolean {
  if (params === null || typeof params !== 'object') return false;
  // A copy of the chat is a chat of its own, on the machine where the user makes it.
  if (CHANGES_CHAT.has(method)) return textIn(params, 'sessionId') === ASSISTANT_CHAT_ID && !('inCopy' in params && params.inCopy === true);
  const id = answeredCard(method, params);
  return id !== undefined
    && (sink.getApproval(id)?.sessionId === ASSISTANT_CHAT_ID || sink.listSecretPrompts().some((prompt) => prompt.id === id && prompt.sessionId === ASSISTANT_CHAT_ID));
}

/**
 * A message gets its id from the call that sends it. When a machine goes off before it has said that it took the message,
 * the app sends it to another one, and the chat has it once.
 */
function withId(method: string, given: unknown, key: string | undefined): unknown {
  if (key === undefined) return given;
  const content = given !== null && typeof given === 'object' ? textIn(given, 'content') ?? '' : '';
  return messageIn(method, given, () => createHash('sha256').update(`${key}\0${content}`).digest('hex').slice(0, 32))?.params ?? given;
}

/**
 * A file for a message stays here too, as the message does until all machines have it: it couldn't go to the next one
 * without its file.
 */
async function keepPiece(dataDir: string, params: unknown): Promise<void> {
  const piece = FilePieceSchema.safeParse(params).data;
  if (piece) await addPiece(dataDir, ASSISTANT_CHAT_ID, piece);
}

export function placeOfAssistantCall(
  sink: Asked, machines: Pick<AssistantMachines, 'isHere' | 'passOn'>, method: string, given: unknown, call: RpcCall, key: string | undefined, dataDir: string,
): PlaceOfCall | undefined {
  if (!isForAssistant(sink, method, given)) return undefined;
  const params = withId(method, given, key);
  // What a device may do in this chat is known here. Its message waits in the chat, and goes along with it.
  if (machines.isHere() || isRestrictedDevicePrincipal(requestPrincipalStorage.getStore())) return { params };
  if (method === 'session.addFile') {
    // It comes from the other machine as well, only later.
    keepPiece(dataDir, params).catch((err: unknown) => console.warn('[goodvibes-daemon] A file for the assistant could not be kept here as well:', err));
  }
  return { answer: machines.passOn(method, params, call.signal) };
}
