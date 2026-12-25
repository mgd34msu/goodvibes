/**
 * The conversation as the model of GoodVibes' own agent has it: kept while a turn runs, and put together
 * again from what is stored whenever the agent opens the session anew.
 */
import { z } from 'zod';
import { partsOf, partTexts, type AttachmentRecord, type MessagePart, type MessageRecord, type ToolActivitySummary } from '@goodvibes/contracts';
import { boundToolImages, type ContextEditEntry, type ConversationMessage } from '@goodvibes/driver-native';
import {
  addModelMessages,
  listContextEdits,
  listModelMessageParts,
  readModelMessages,
  setContextEdits,
  withMessageIds,
  type EventSink,
  type ModelMessagesPart,
} from '@goodvibes/kernel';
import { imagesOfCall } from '@goodvibes/tools-core';
import { withAttachedTexts } from './attachment-files.ts';

/** A message for the model as it is kept: without what the store has in another place. */
interface KeptMessage extends Omit<ConversationMessage, 'content' | 'written' | 'attachments' | 'images'> {
  /** Missing when it is the text of the stored message, or of the stored output of the call. */
  readonly content?: string | undefined;
  /** Missing also when it is the text of the stored message and the content is more than that. */
  readonly written?: string | undefined;
  /** The files of the stored message that went along, by id. */
  readonly files?: readonly string[] | undefined;
  /** The pictures and PDFs of a tool's result that the reply keeps as attachments, by id. */
  readonly pictures?: readonly string[] | undefined;
  /** It had pictures that are kept nowhere. */
  readonly hadImages?: boolean | undefined;
}

type MessageOf = (messageId: string) => MessageRecord | undefined;

interface Turn {
  readonly sessionId: string;
  readonly turnId: string;
}

function outputOf(sink: EventSink, turn: Turn, callId: string): string | undefined {
  return sink.getToolOutputs(turn.sessionId, turn.turnId, [callId])[0]?.text;
}

/** Keep what the model was given in a turn; with `summaryId` the whole conversation, as a summary left it. */
export function keepConversation(
  sink: EventSink,
  turn: Turn,
  messages: readonly ConversationMessage[],
  options: { readonly startsTurn: boolean; readonly summaryId?: string | undefined },
): void {
  const storedText = (m: ConversationMessage): string | undefined => {
    if (options.summaryId !== undefined) return undefined;
    if (m.role === 'tool' && m.toolCallId) return outputOf(sink, turn, m.toolCallId);
    return m.role === 'user' && m.id ? sink.getMessage(m.id)?.content : undefined;
  };
  addModelMessages(sink.db, turn.sessionId, turn.turnId, messages.map((message): KeptMessage => {
    const { content, written, attachments, images, ...rest } = message;
    const text = storedText(message);
    const pictures = images?.flatMap((image) => image.fileId ?? []);
    return {
      ...rest,
      ...(content === text ? {} : { content }),
      ...(written === undefined || written === text ? {} : { written }),
      ...(attachments?.length ? { files: attachments.map((a) => a.id) } : {}),
      ...(pictures?.length ? { pictures } : {}),
      ...(images?.some((image) => image.fileId === undefined) ? { hadImages: true } : {}),
    };
  }), options);
}

/** What the model has of a session's conversation, without the instructions and without the turn `exceptTurnId`. */
export function storedConversation(sink: EventSink, sessionId: string, exceptTurnId?: string): ConversationMessage[] {
  const kept = listModelMessageParts(sink.db, sessionId);
  const all = sink.listMessages(sessionId);
  const byId = new Map(all.map((m) => [m.id, m]));
  const messageOf: MessageOf = (id) => byId.get(id) ?? sink.getMessage(id);
  const groups: Array<{ readonly turnId: string | undefined; readonly messages: MessageRecord[] }> = [];
  for (const m of all) {
    if (exceptTurnId !== undefined && m.turnId === exceptTurnId) continue;
    const last = groups.at(-1);
    if (last && m.turnId !== undefined && last.turnId === m.turnId) last.messages.push(m);
    else groups.push({ turnId: m.turnId, messages: [m] });
  }
  // A summary holds everything before it.
  const summary = groups.findLastIndex(({ turnId, messages }) =>
    turnId !== undefined && lastSummary(sink, { sessionId, turnId }, messages, kept.get(turnId) ?? []) !== undefined);
  const read = new Set<string>();
  return groups.slice(Math.max(0, summary)).flatMap(({ turnId, messages }) => {
    const parts = turnId === undefined || read.has(turnId) ? undefined : kept.get(turnId);
    if (turnId === undefined || !parts) return messages.flatMap((m) => fromStoredMessage(sink, m));
    read.add(turnId);
    return keptTurn(sink, { sessionId, turnId }, messages, parts, messageOf);
  });
}

/** With the text of the files attached to messages that no turn has given to the model yet. */
export async function withFileTexts(dataDir: string, sessionId: string, messages: readonly ConversationMessage[]): Promise<ConversationMessage[]> {
  return Promise.all(messages.map(async (message) => {
    const whole = await withAttachedTexts(dataDir, sessionId, message);
    return whole === message ? message : { ...whole, written: message.written ?? message.content };
  }));
}

const readPart = (sink: EventSink, turn: Turn, part: ModelMessagesPart): KeptMessage[] =>
  readModelMessages(sink.db, turn.sessionId, turn.turnId, part.seq) as KeptMessage[];

/** The summary a turn goes on from. When its reply is no longer shown, only one made before the reply counts. */
function lastSummary(sink: EventSink, turn: Turn, messages: readonly MessageRecord[], parts: readonly ModelMessagesPart[]): ModelMessagesPart | undefined {
  const summaries = parts.filter((p) => p.summaryId !== undefined);
  if (messages.some((m) => m.role === 'assistant')) return summaries.at(-1);
  const lastId = messages.at(-1)?.id;
  return summaries.findLast((p) => readPart(sink, turn, p).at(-1)?.id === lastId);
}

function keptTurn(
  sink: EventSink,
  turn: Turn,
  messages: readonly MessageRecord[],
  parts: readonly ModelMessagesPart[],
  messageOf: MessageOf,
): ConversationMessage[] {
  const user = messages.find((m) => m.role === 'user');
  const reply = messages.find((m) => m.role === 'assistant');
  const summary = lastSummary(sink, turn, messages, parts);
  const isWhole = summary !== undefined;
  const again = (entry: KeptMessage, message?: MessageRecord): ConversationMessage =>
    givenAgain(sink, turn, entry, message, entry.pictures && entry.turnMessageId ? messageOf(entry.turnMessageId) ?? reply : undefined);
  if (!reply) {
    if (summary) return readPart(sink, turn, summary).map((entry) => again(entry));
    // Only the user's message is left of the turn.
    const first = parts[0]?.summaryId === undefined && parts[0] ? readPart(sink, turn, parts[0])[0] : undefined;
    return messages.flatMap((m) => (m === user && first ? [again(first, m)] : fromStoredMessage(sink, m)));
  }
  const entries = parts.slice(summary ? parts.indexOf(summary) : 0).flatMap((p) => readPart(sink, turn, p));
  const given = entries.map((entry, i): ConversationMessage => {
    // A copy of the session has its messages under other ids.
    if (i === 0 && !isWhole && user) return again(entry, user);
    const isOfReply = !isWhole && entry.turnMessageId !== undefined;
    return again(isOfReply
      ? { ...entry, turnMessageId: reply.id, ...(entry.id === entry.turnMessageId ? { id: reply.id } : {}) }
      : entry);
  });
  const later = messages.filter((m) => m !== reply && m !== user && !given.some((g) => g.id === m.id || g.turnMessageId === m.id));
  return [...given, ...notKept(sink, reply, given), ...later.flatMap((m) => fromStoredMessage(sink, m))];
}

/** `reply` is the message that keeps the pictures of the entry. */
function givenAgain(sink: EventSink, turn: Turn, entry: KeptMessage, message?: MessageRecord, reply?: MessageRecord): ConversationMessage {
  const { content, files, pictures = [], hadImages, ...rest } = entry;
  const stored = message ?? (files && entry.id ? sink.getMessage(entry.id) : undefined);
  const text = content
    ?? (entry.role === 'tool' && entry.toolCallId ? outputOf(sink, turn, entry.toolCallId) ?? '[The output was not kept.]' : stored?.content ?? '');
  const attachments = files ? stored?.attachments?.filter((a: AttachmentRecord) => files.includes(a.id)) : undefined;
  const images = imagesOfCall(entry.toolCallId ?? '', reply?.attachments).filter(({ fileId }) => fileId !== undefined && pictures.includes(fileId));
  return {
    ...rest,
    ...(message ? { id: message.id } : {}),
    ...(message && content !== undefined && entry.written === undefined ? { written: message.content } : {}),
    content: [
      text,
      ...(hadImages ? ['[The image is not here any more. Read the file again to see it.]'] : []),
      ...(images.length < pictures.length ? ['[Not every picture or PDF of this result is here any more.]'] : []),
    ].join('\n'),
    ...(attachments?.length ? { attachments } : {}),
    ...(images.length > 0 ? { images } : {}),
  };
}

/** What the reply has after the last call that was kept: the service was ended before it kept the rest. */
function notKept(sink: EventSink, reply: MessageRecord, given: readonly ConversationMessage[]): ConversationMessage[] {
  const last = given.at(-1);
  if (!last || (last.role === 'assistant' && !last.toolCalls?.length)) return [];
  const calls = new Set(given.flatMap((m) => (m.toolCallId ? [m.toolCallId] : [])));
  const rest = fromReply(sink, reply, calls);
  // Version 4.3.0 had the whole text of a reply before its calls.
  return rest.length === 1 && rest[0]?.content === given.findLast((m) => m.role === 'assistant')?.content ? [] : rest;
}

/** A failed reply has its error in its text, which the model did not say. */
function saidText(m: MessageRecord): string {
  if (m.deliveryState !== 'failed' || !m.error) return m.content;
  if (m.content === `Error: ${m.error}`) return '';
  const error = `\n\n> **Error:** ${m.error}`;
  return m.content.endsWith(error) ? m.content.slice(0, -error.length) : m.content;
}

function fromStoredMessage(sink: EventSink, m: MessageRecord): ConversationMessage[] {
  if (m.role === 'assistant') {
    const reply = fromReply(sink, m);
    return m.attachments?.length && reply.length === 0 ? [{ id: m.id, role: 'assistant', content: '', attachments: m.attachments }] : reply;
  }
  if (!m.content.trim() && !m.attachments?.length) return [];
  // An outside program went on by itself. The model still needs something to stand between two replies.
  if (m.ownTurn) return [{ id: m.id, role: 'user', content: `[The user did not write this. ${m.content}]`, written: '' }];
  return [{ id: m.id, role: m.role, content: m.content, ...(m.attachments?.length ? { attachments: m.attachments } : {}) }];
}

/**
 * The text and the calls of a reply in the order they came, from after the last of `keptCalls`. The arguments
 * of the calls were not kept; what a call did is said with its output.
 */
function fromReply(sink: EventSink, reply: MessageRecord, keptCalls: ReadonlySet<string> = new Set()): ConversationMessage[] {
  const content = saidText(reply);
  const all: readonly MessagePart[] = partsOf({ ...reply, content });
  const texts = partTexts(all, content);
  const parts = all.slice(all.findLastIndex((p) => p.kind === 'tool' && keptCalls.has(p.callId)) + 1);
  const calls = new Map((reply.tools ?? []).map((t) => [t.callId, t]));
  const said: ConversationMessage[] = [];
  let text = '';
  let round: ToolActivitySummary[] = [];
  const endRound = (): void => {
    if (text.trim() || round.length > 0) {
      said.push({
        id: `${reply.id}_${said.length}`,
        turnMessageId: reply.id,
        role: 'assistant',
        content: text,
        ...(round.length > 0 ? { toolCalls: round.map((t) => ({ id: t.callId, name: t.toolName, arguments: '{}' })) } : {}),
      });
      for (const t of round) said.push(resultOf(sink, reply, t));
    }
    text = '';
    round = [];
  };
  for (const part of parts) {
    if (part.kind === 'text') {
      if (round.length > 0) endRound();
      text += texts.get(part) ?? '';
    } else if (part.kind === 'tool') {
      const call = calls.get(part.callId);
      if (call) round.push(call);
    }
  }
  endRound();
  const last = said.at(-1);
  if (last?.role === 'assistant') last.id = reply.id;
  return said;
}

function resultOf(sink: EventSink, reply: MessageRecord, call: ToolActivitySummary): ConversationMessage {
  const output = reply.turnId === undefined ? undefined : outputOf(sink, { sessionId: reply.sessionId, turnId: reply.turnId }, call.callId);
  const failed = call.status !== 'done' || call.error !== undefined;
  const result = output || call.error || call.detail || (failed ? 'It did not finish.' : '');
  const { images, droppedCount } = boundToolImages(imagesOfCall(call.callId, reply.attachments));
  return {
    id: `tool_${call.callId}`,
    turnMessageId: reply.id,
    role: 'tool',
    toolCallId: call.callId,
    toolName: call.toolName,
    content: [
      call.label ? `[${call.label}]` : '',
      result === call.label ? '' : result,
      droppedCount > 0 ? '[Not every picture or PDF of this result is here: they are too many or too large.]' : '',
    ].filter(Boolean).join('\n'),
    ...(images.length > 0 ? { images } : {}),
    ...(failed ? { isError: true } : {}),
  };
}

const MovedMessageSchema = z.object({
  id: z.string().optional(),
  turnMessageId: z.string().optional(),
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.string().optional(),
  written: z.string().optional(),
  isError: z.boolean().optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  toolCalls: z.array(z.object({
    id: z.string(),
    name: z.string(),
    arguments: z.string(),
    thoughtSignature: z.string().optional(),
  })).optional(),
  files: z.array(z.string()).optional(),
  pictures: z.array(z.string()).optional(),
  hadImages: z.boolean().optional(),
}) satisfies z.ZodType<KeptMessage>;

/** What the model was given in the turns of a session that moves to another machine. */
export const MovedConversationSchema = z.array(z.object({
  turnId: z.string(),
  summaryId: z.string().optional(),
  messages: z.array(MovedMessageSchema),
}));
export type MovedConversation = z.infer<typeof MovedConversationSchema>;

/** The thinking stays here: it is signed, and `clean` could change it. */
export function conversationToMove(sink: EventSink, sessionId: string, clean: (text: string) => string): MovedConversation {
  const turnIds = new Set(sink.listMessages(sessionId).map((m) => m.turnId));
  return [...listModelMessageParts(sink.db, sessionId)].flatMap(([turnId, parts]) => (!turnIds.has(turnId) ? [] : parts.map((part) => ({
    turnId,
    ...(part.summaryId === undefined ? {} : { summaryId: part.summaryId }),
    messages: readPart(sink, { sessionId, turnId }, part).map(({ thinkingBlocks: _signed, content, written, toolCalls, ...rest }) => MovedMessageSchema.parse({
      ...rest,
      ...(content === undefined ? {} : { content: clean(content) }),
      ...(written === undefined ? {} : { written: clean(written) }),
      ...(toolCalls ? { toolCalls: toolCalls.map((call) => ({ ...call, arguments: clean(call.arguments) })) } : {}),
    })),
  }))));
}

export function keepMovedConversation(sink: EventSink, sessionId: string, moved: MovedConversation, messageIds: ReadonlyMap<string, string>): void {
  for (const { turnId, summaryId, messages } of moved) {
    addModelMessages(sink.db, sessionId, turnId, withMessageIds(messages, messageIds), { startsTurn: false, summaryId });
  }
}

/** The messages the user left out of what the model gets, or gave it in other words, by session. */
export interface ContextEdits {
  get(sessionId: string): ContextEditEntry[] | undefined;
  set(sessionId: string, edits: ContextEditEntry[]): unknown;
  delete(sessionId: string): boolean;
}

export function storedContextEdits(sink: EventSink): ContextEdits {
  const get = (sessionId: string): ContextEditEntry[] | undefined => {
    const edits = listContextEdits(sink.db, sessionId) as ContextEditEntry[];
    return edits.length > 0 ? edits : undefined;
  };
  return {
    get,
    set: (sessionId, edits) => setContextEdits(sink.db, sessionId, edits),
    delete(sessionId) {
      const had = get(sessionId) !== undefined;
      if (had) setContextEdits(sink.db, sessionId, []);
      return had;
    },
  };
}
