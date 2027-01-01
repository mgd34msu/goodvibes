/** What the user does in the chat of the assistant is done on the machine that is at work in it, wherever they do it. */
import { createHash } from 'node:crypto';
import { ASSISTANT_CHAT_ID, type AssistantMachines, type RpcCall } from '@goodvibes/contracts';
import type { EventSink, PlaceOfCall } from '@goodvibes/kernel';
import { addPiece, FilePieceSchema } from './file-upload-chunks.ts';
import { messageIn } from './assistant-message-relay.ts';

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
  if (CHANGES_CHAT.has(method)) return textIn(params, 'sessionId') === ASSISTANT_CHAT_ID;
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
  sink: Asked, machines: Pick<AssistantMachines, 'isDoneHere' | 'passOn'>, method: string, given: unknown, call: RpcCall, key: string | undefined, dataDir: string,
): PlaceOfCall | undefined {
  if (!isForAssistant(sink, method, given)) return undefined;
  const params = withId(method, given, key);
  if (machines.isDoneHere(method, params)) return { params };
  if (method === 'session.addFile') {
    // It comes from the other machine as well, only later.
    keepPiece(dataDir, params).catch((err: unknown) => console.warn('[goodvibes-daemon] A file for the assistant could not be kept here as well:', err));
  }
  return { answer: machines.passOn(method, params, call.signal) };
}

/** After something was stored for a chat that no event tells of. In the chat of the assistant it goes to the user's other machines with this one. */
export function noteStored(sink: Pick<EventSink, 'getSession' | 'commit'>, sessionId: string): void {
  const session = sink.getSession(sessionId);
  if (session?.assistant) sink.commit([{ event: { type: 'session.updated', session }, sessionId }]);
}

interface PlaceOfChat {
  readonly sink: Pick<EventSink, 'getSession'>;
  readonly assistantMachines: Pick<AssistantMachines, 'isChatHere'>;
}

/** The chat has gone to another machine while a call in it waited here. */
class GoneElsewhereError extends Error {
  constructor() {
    super('Your assistant works on another computer now, and this can only be done there.');
  }
}

export const hasGoneElsewhere = ({ sink, assistantMachines }: PlaceOfChat, sessionId: string): boolean => (
  sink.getSession(sessionId)?.assistant === true && !assistantMachines.isChatHere());

/**
 * To be called right before a chat is held, and right before it is changed after that. The chat of the assistant is held
 * here once it has gone, until it is back, and the call would then change what is there by that time.
 */
export function assertStillHere(place: PlaceOfChat, sessionId: string): void {
  if (hasGoneElsewhere(place, sessionId)) throw new GoneElsewhereError();
}

/** Does what a call asks for here, or on the machine to which the chat of the assistant has gone meanwhile. Not to be called with the lock of the chat. */
export async function whereItIs(
  { assistantMachines }: { readonly assistantMachines: Pick<AssistantMachines, 'passOn'> },
  method: string,
  params: unknown,
  signal: AbortSignal | undefined,
  work: () => Promise<unknown>,
): Promise<unknown> {
  try {
    return await work();
  } catch (err) {
    if (!(err instanceof GoneElsewhereError)) throw err;
    return assistantMachines.passOn(method, params, signal);
  }
}
