/**
 * The conversation as the model of GoodVibes' own agent has it: kept while a turn runs, and put together
 * again from what is stored whenever the agent opens the session anew.
 */
import { z } from 'zod';
import { isWaitRow, partsOf, partTexts, writtenOf, type AttachmentRecord, type MessagePart, type MessageRecord, type ToolActivitySummary } from '@goodvibes/contracts';
import { WRITTEN_UNASKED } from '@goodvibes/contracts/message-notes';
import { aboutElsewhere } from '@goodvibes/contracts/remote-agent-status';
import { boundToolImages, fillerBefore, type ContextEditEntry, type ConversationMessage } from '@goodvibes/driver-native';
import {
  addModelMessages,
  changeModelMessages,
  listContextEdits,
  listModelMessageParts,
  readModelMessages,
  setContextEdits,
  withMessageIds,
  type EventSink,
  type ModelMessage,
  type ModelMessagesPart,
} from '@goodvibes/kernel';
import { doInSteps } from '@goodvibes/sandbox';
import { goOnWithRun, imagesOfCall, type ReadImage } from '@goodvibes/tools-core';
import { withAttachedTexts } from './attachment-files.ts';
import { isCallAtWork, isWrittenElsewhere, WRITTEN_ELSEWHERE } from './unprompted-turns.ts';
import { keepSeenFile, readSeenFile, withContentsNow } from './tool-output-files.ts';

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
  /** The other pictures and PDFs of the result, kept with the files of the session. */
  readonly seen?: readonly SeenFile[] | undefined;
  /** It had others than `pictures`. Up to version 4.4.0 they were kept nowhere. */
  readonly hadImages?: boolean | undefined;
}

interface SeenFile extends Omit<ReadImage, 'dataBase64' | 'fileId'> {
  readonly hash: string;
  /** Its place among all pictures and PDFs of the result. */
  readonly at: number;
}

type MessageOf = (messageId: string) => MessageRecord | undefined;
/** The content of a file the model was given, in Base64. */
type ContentOf = (hash: string) => string | undefined;

interface Turn {
  readonly sessionId: string;
  readonly turnId: string;
}

function outputOf(sink: EventSink, turn: Turn, callId: string): string | undefined {
  return sink.getToolOutputs(turn.sessionId, turn.turnId, [callId])[0]?.text;
}

/**
 * What the agent said or called, with the message where that stands. It names the one it writes in, but its reply also goes
 * on in another one below what was written beside it.
 */
function whereItStands(parts: readonly MessageRecord[], message: ConversationMessage): ConversationMessage {
  const { id, role, turnMessageId, toolCallId, endsCall, toolCalls } = message;
  if (!parts.some((part) => part.id === turnMessageId)) return message;
  const callId = toolCallId ?? endsCall ?? toolCalls?.[0]?.id;
  const text = role === 'assistant' ? message.content.trim() : '';
  const at = callId !== undefined ? parts.find(({ tools }) => tools?.some((call) => call.callId === callId))
    : text ? parts.findLast(({ content }) => content.includes(text)) : undefined;
  return at ? { ...message, turnMessageId: at.id, ...(id === turnMessageId ? { id: at.id } : {}) } : message;
}

/** Keep what the model was given in a turn; with `summaryId` the whole conversation, as a summary left it. */
export function keepConversation(
  sink: EventSink,
  dataDir: string,
  turn: Turn,
  messages: readonly ConversationMessage[],
  options: { readonly startsTurn: boolean; readonly summaryId?: string | undefined },
): void {
  const storedText = (m: ConversationMessage): string | undefined => {
    if (options.summaryId !== undefined) return undefined;
    if (m.role === 'tool' && m.toolCallId) return outputOf(sink, turn, m.toolCallId);
    return m.role === 'user' && m.id ? sink.getMessage(m.id)?.content : undefined;
  };
  const reply = sink.hasSeveralParts(turn.sessionId, turn.turnId) ? sink.partsOfReply(turn.sessionId, turn.turnId) : [];
  addModelMessages(sink.db, turn.sessionId, turn.turnId, messages.map((message): KeptMessage => {
    const { content, written, attachments, images, ...rest } = whereItStands(reply, message);
    const text = storedText(message);
    const pictures = images?.flatMap((image) => image.fileId ?? []);
    const seen = images?.flatMap((image, at): SeenFile[] => {
      if (image.fileId !== undefined) return [];
      const { dataBase64: _data, fileId: _none, ...about } = image;
      return [{ ...about, hash: keepSeenFile(dataDir, turn.sessionId, image), at }];
    });
    return {
      ...rest,
      ...(content === text ? {} : { content }),
      ...(written === undefined || written === text ? {} : { written }),
      ...(attachments?.length ? { files: attachments.map((a) => a.id) } : {}),
      ...(pictures?.length ? { pictures } : {}),
      ...(seen?.length ? { seen, hadImages: true } : {}),
    };
  }), options);
}

/** What became of a call that failed is only known now: the model reads this as its result, whatever was kept of it. */
function changeFailedResult(sink: EventSink, turn: Turn, callId: string, content: string): void {
  for (const part of listModelMessageParts(sink.db, turn.sessionId).get(turn.turnId) ?? []) {
    const messages = readPart(sink, turn, part);
    if (!messages.some((m) => m.toolCallId === callId)) continue;
    changeModelMessages(sink.db, turn.sessionId, turn.turnId, part.seq,
      messages.map((m) => (m.toolCallId === callId ? { ...m, content, isError: true } : m)));
  }
}

/** Gives the calls of the last reply that `isCutOff` names this text as their result, for the user and for the model. */
export function answerCutOffCalls(sink: EventSink, sessionId: string, isCutOff: (call: ToolActivitySummary) => boolean, text: string): void {
  const { turnId } = sink.lastMessage(sessionId, ({ role, isUnasked }) => role === 'assistant' && !isUnasked) ?? {};
  if (turnId === undefined) return;
  for (const { callId } of sink.callsOfTurn(sessionId, turnId).filter(isCutOff)) {
    sink.commit([{
      sessionId,
      event: { type: 'turn.tool_result', sessionId, turnId, callId, status: 'error', error: text, finishedAt: Date.now() },
    }]);
    changeFailedResult(sink, { sessionId, turnId }, callId, text);
  }
}

/** What the model has of a session's conversation, without the instructions and without the turn `exceptTurnId`. */
export const storedConversation = (sink: EventSink, dataDir: string, sessionId: string, exceptTurnId?: string): Promise<ConversationMessage[]> =>
  doInSteps(readConversation(sink, dataDir, sessionId, exceptTurnId));

/** One turn after the other: there can be thousands. */
function* readConversation(sink: EventSink, dataDir: string, sessionId: string, exceptTurnId: string | undefined): Generator<void, ConversationMessage[]> {
  const contents = new Map<string, string | undefined>();
  const contentOf: ContentOf = (hash) => {
    if (!contents.has(hash)) contents.set(hash, readSeenFile(dataDir, sessionId, hash));
    return contents.get(hash);
  };
  const kept = listModelMessageParts(sink.db, sessionId);
  const all = sink.listMessages(sessionId);
  const byId = new Map(all.map((m) => [m.id, m]));
  /** A reply with the pictures that its calls brought. The files of the user's messages are read when their texts are. */
  const whole = (m: MessageRecord): MessageRecord => {
    if (m.role !== 'assistant') return m;
    const known = replies.get(m.id) ?? withContentsNow(dataDir, sessionId, m);
    replies.set(m.id, known);
    return known;
  };
  const replies = new Map<string, MessageRecord>();
  const messageOf: MessageOf = (id) => {
    const m = byId.get(id) ?? sink.getMessage(id);
    return m && whole(m);
  };
  const groups: Array<{ readonly turnId: string | undefined; readonly messages: MessageRecord[] }> = [];
  const byTurn = new Map<string, MessageRecord[]>();
  const lastOf = new Map(all.map((m, i) => [m.turnId, i]));
  let turnId: string | undefined;
  for (const [i, m] of all.entries()) {
    // What the assistant wrote by itself stands in the reply that goes on below it. Of the turn that is about to be
    // answered it is all since the user's message, which the agent gets when it begins with that.
    const isWithin = m.unasked !== undefined && turnId !== undefined && (turnId === exceptTurnId || i < (lastOf.get(turnId) ?? 0));
    if (!isWithin) turnId = m.turnId;
    if (exceptTurnId !== undefined && turnId === exceptTurnId) continue;
    const ofTurn = turnId === undefined ? undefined : byTurn.get(turnId);
    if (ofTurn) {
      ofTurn.push(m);
      continue;
    }
    const messages = [m];
    groups.push({ turnId, messages });
    if (turnId !== undefined) byTurn.set(turnId, messages);
  }
  const keptOf = (turnId: string): PartInChat[] => partsInChat(sink, { sessionId, turnId }, kept.get(turnId) ?? [], (id) => byId.has(id));
  // A summary holds everything before it.
  const summary = groups.findLastIndex(({ turnId, messages }) =>
    turnId !== undefined && kept.get(turnId)?.some(({ summaryId }) => summaryId !== undefined) && lastSummary(messages, keptOf(turnId)) !== undefined);
  const conversation: ConversationMessage[] = [];
  const activeTurnId = sink.getSession(sessionId)?.activeTurnId ?? undefined;
  /** What the assistant wrote by itself while it was at work can stand below the reply that has taken it in. */
  const takenIn = new Set<string | undefined>();
  for (const { turnId, messages: stored } of groups.slice(Math.max(0, summary))) {
    yield;
    const messages = stored.filter(({ id }) => !takenIn.has(id)).map(whole);
    if (turnId === undefined || !kept.has(turnId)) {
      for (const m of messages) conversation.push(...fromStoredMessage(sink, m));
    } else {
      const parts = keptOf(turnId);
      for (const m of keptTurn(sink, { sessionId, turnId }, messages, parts, messageOf, contentOf)) conversation.push(m);
      for (const m of parts.flatMap((part) => part.messages)) if (m.takenIn) takenIn.add(m.id);
    }
    if (messages.some((m) => isWrittenElsewhere(m, activeTurnId))) conversation.push({ id: `${turnId}_elsewhere`, role: 'user', content: WRITTEN_ELSEWHERE, written: '' });
  }
  // The chat has no filler after a summary.
  return conversation.flatMap((m, i) => (m.id !== undefined && byId.get(m.id)?.isSummary ? [m, ...fillerBefore(conversation[i + 1])] : [m]));
}

/** A summary holds the message of this edit, or keeps it as the edit made it. So only undoing the summary changes what the model has of it. */
export async function isEditInSummary(sink: EventSink, dataDir: string, sessionId: string, { targetMessageId, operation, replacementContent }: ContextEditEntry): Promise<boolean> {
  const shown = targetMessageId === undefined ? undefined : sink.listMessages(sessionId).find((m) => m.id === targetMessageId);
  if (!shown || !(shown.content.trim() || shown.tools?.length || shown.attachments?.length)) return false;
  const given = (await storedConversation(sink, dataDir, sessionId)).filter((m) => m.id === shown.id || m.turnMessageId === shown.id);
  const isRewritten = operation === 'rewrite' && replacementContent && replacementContent !== shown.content;
  return given.length === 0 || (Boolean(isRewritten) && given.some((m) => m.content === replacementContent));
}

/** With the text of the files attached to messages that no turn has given to the model yet. `window` is how much the model takes, in tokens. */
export async function withFileTexts(dataDir: string, sessionId: string, messages: readonly ConversationMessage[], window?: number, signal?: AbortSignal): Promise<ConversationMessage[]> {
  return Promise.all(messages.map(async (message) => {
    const whole = await withAttachedTexts(dataDir, sessionId, message, window, signal);
    return whole === message ? message : { ...whole, written: message.written ?? message.content };
  }));
}

const readPart = (sink: EventSink, turn: Turn, part: ModelMessagesPart): KeptMessage[] =>
  readModelMessages(sink.db, turn.sessionId, turn.turnId, part.seq) as KeptMessage[];

interface PartInChat extends ModelMessagesPart {
  readonly messages: readonly KeptMessage[];
}

/**
 * What was kept of a turn, as far as the chat goes: when the user has taken out what was written into the reply, or a part
 * of the reply itself, all that came after it is out, too.
 */
function partsInChat(sink: EventSink, turn: Turn, parts: readonly ModelMessagesPart[], isShown: (messageId: string) => boolean): PartInChat[] {
  const inChat: PartInChat[] = [];
  /** A reply in one message has another id in a copy of the chat than what was kept of it says. */
  let hasShown = false;
  const isOut = ({ id, role, takenIn, turnMessageId }: KeptMessage): boolean => {
    if (takenIn !== undefined && id !== undefined) return !isShown(id);
    if (role !== 'assistant' || turnMessageId === undefined) return false;
    const isHere = isShown(turnMessageId);
    hasShown ||= isHere;
    return hasShown && !isHere;
  };
  for (const part of parts) {
    const messages = readPart(sink, turn, part);
    // What a summary left of the conversation was kept before it already.
    const end = part.summaryId !== undefined ? -1 : messages.findIndex(isOut);
    inChat.push({ ...part, messages: end < 0 ? messages : messages.slice(0, end) });
    if (end >= 0) break;
  }
  return inChat;
}

/** The summary a turn goes on from. When its reply is no longer shown, only one made before the reply counts. */
function lastSummary(messages: readonly MessageRecord[], parts: readonly PartInChat[]): PartInChat | undefined {
  const summaries = parts.filter((p) => p.summaryId !== undefined);
  if (messages.some((m) => m.role === 'assistant' && !m.unasked)) return summaries.at(-1);
  const lastId = messages.at(-1)?.id;
  return summaries.findLast((p) => p.messages.at(-1)?.id === lastId);
}

function keptTurn(
  sink: EventSink,
  turn: Turn,
  messages: readonly MessageRecord[],
  parts: readonly PartInChat[],
  messageOf: MessageOf,
  contentOf: ContentOf,
): ConversationMessage[] {
  const user = messages.find((m) => m.role === 'user');
  /** Several when the user wrote something into it: it goes on below that in a message of its own. */
  const replies = messages.filter((m) => m.role === 'assistant' && !m.unasked);
  const [reply] = replies;
  const summary = lastSummary(messages, parts);
  const isWhole = summary !== undefined;
  const messageOfEntry = ({ turnMessageId }: KeptMessage): MessageRecord | undefined => (turnMessageId === undefined ? undefined : messageOf(turnMessageId));
  const again = (entry: KeptMessage, message?: MessageRecord): ConversationMessage =>
    givenAgain(sink, turn, entry, contentOf, message, entry.pictures ? messageOfEntry(entry) ?? reply : undefined);
  if (!reply) {
    if (summary) return summary.messages.map((entry) => again(entry));
    // Only the user's message is left of the turn.
    const first = parts[0]?.summaryId === undefined ? parts[0]?.messages[0] : undefined;
    return messages.flatMap((m) => (m === user && first ? [again(first, m)] : fromStoredMessage(sink, m)));
  }
  const entries = parts.slice(summary ? parts.indexOf(summary) : 0).flatMap((p) => p.messages);
  const ended = new Set(entries.flatMap(({ endsCall }) => endsCall ?? []));
  /** What became of a call that went on beside the conversation when its result never came there. */
  const withoutResult = (entry: KeptMessage): ConversationMessage | undefined => {
    if (!entry.goesOn || ended.has(entry.toolCallId ?? '')) return undefined;
    const at = messageOfEntry(entry);
    const call = at?.tools?.find(({ callId }) => callId === entry.toolCallId);
    return at && call && call.status !== 'running' ? resultOf(sink, at, call) : undefined;
  };
  const given = entries.map((entry, i): ConversationMessage => {
    // A copy of the session has its messages under other ids.
    if (i === 0 && !isWhole && user) return again(entry, user);
    if (entry.takenIn && entry.id !== undefined) return again(entry, messageOf(entry.id));
    const isOfReply = !isWhole && entry.turnMessageId !== undefined && !replies.some(({ id }) => id === entry.turnMessageId);
    return withoutResult(entry) ?? again(isOfReply
      ? { ...entry, turnMessageId: reply.id, ...(entry.id === entry.turnMessageId ? { id: reply.id } : {}) }
      : entry);
  });
  const known = new Set([...parts.flatMap((p) => p.messages), ...given].flatMap(({ id, turnMessageId }) => [id, turnMessageId]));
  const toAnswer = new Set(parts.flatMap((p) => p.messages.flatMap(({ id, takenIn }) => (takenIn === 'to-answer' ? [id] : []))));
  /** The last that was kept something of. A reply is over at the message it took in. */
  const last = replies.length === 1 ? reply
    : messages.findLast(({ id, role, unasked }) => known.has(id) && !unasked && (role === 'assistant' || toAnswer.has(id)));
  return [...given, ...messages.flatMap((m) => {
    if (m === last && m.role === 'assistant') return notKept(sink, m, given);
    return m === user || known.has(m.id) ? [] : fromStoredMessage(sink, m);
  })];
}

/** `reply` is the message that keeps the pictures of the entry. */
function givenAgain(sink: EventSink, turn: Turn, entry: KeptMessage, contentOf: ContentOf, message?: MessageRecord, reply?: MessageRecord): ConversationMessage {
  const { content, files, pictures = [], seen = [], hadImages, ...rest } = entry;
  const stored = message ?? (files && entry.id ? sink.getMessage(entry.id) : undefined);
  const text = content
    ?? (entry.role === 'tool' && entry.toolCallId ? outputOf(sink, turn, entry.toolCallId) ?? '[The output was not kept.]' : stored?.content ?? '');
  const attachments = files ? stored?.attachments?.filter((a: AttachmentRecord) => files.includes(a.id)) : undefined;
  const images = imagesOfCall(entry.toolCallId ?? entry.endsCall ?? '', reply?.attachments).filter(({ fileId }) => fileId !== undefined && pictures.includes(fileId));
  for (const { hash, at, ...about } of seen) {
    const dataBase64 = contentOf(hash);
    if (dataBase64 !== undefined) images.splice(at, 0, { ...about, dataBase64 });
  }
  return {
    ...rest,
    ...(message ? { id: message.id } : {}),
    ...(message && content !== undefined && entry.written === undefined ? { written: message.content } : {}),
    content: [
      text,
      ...(hadImages && seen.length === 0 ? ['[The image is not here any more. Read the file again to see it.]'] : []),
      ...(images.length < pictures.length + seen.length ? ['[Not every picture or PDF of this result is here any more.]'] : []),
    ].join('\n'),
    ...(attachments?.length ? { attachments } : {}),
    ...(images.length > 0 ? { images } : {}),
  };
}

/** What the reply has after the last call that was kept: the service was ended before it kept the rest. */
function notKept(sink: EventSink, reply: MessageRecord, given: readonly ConversationMessage[]): ConversationMessage[] {
  // Beside the conversation the result of a call can come after its end, and so can what was answered already.
  const last = given.findLast(({ endsCall, takenIn }) => endsCall === undefined && takenIn !== 'answered');
  if (!last || (last.role === 'assistant' && !last.toolCalls?.length)) return [];
  const calls = new Set(given.flatMap((m) => (m.toolCallId ? [m.toolCallId] : [])));
  const rest = fromReply(sink, reply, calls);
  // Version 4.3.0 had the whole text of a reply before its calls.
  return rest.length === 1 && rest[0]?.content === given.findLast((m) => m.role === 'assistant')?.content ? [] : rest;
}

function fromStoredMessage(sink: EventSink, m: MessageRecord): ConversationMessage[] {
  if (m.role === 'assistant') {
    // Whoever goes on here has to know that this was done on another computer, and that it may still go on there.
    if (m.deliveryState === 'failed' && m.error && aboutElsewhere(m.error)) {
      return [{ id: m.id, turnMessageId: m.id, role: 'assistant', content: [writtenOf(m), `[${m.error}]`].filter(Boolean).join('\n\n') }];
    }
    const reply = fromReply(sink, m);
    // It stands between two replies, or first of all.
    if (m.unasked) return [{ id: `${m.id}_unasked`, role: 'user', content: WRITTEN_UNASKED, written: '' }, ...reply];
    return m.attachments?.length && reply.length === 0 ? [{ id: m.id, role: 'assistant', content: '', attachments: m.attachments }] : reply;
  }
  if (!m.content.trim() && !m.attachments?.length) return [];
  // An outside program went on by itself. The model still needs something to stand between two replies.
  if (m.ownTurn) return [{ id: m.id, role: 'user', content: `[The user did not write this. ${m.content}]`, written: '' }];
  // Its text says so itself.
  if (m.happened) return [{ id: m.id, role: 'user', content: m.content, written: '' }];
  return [{ id: m.id, role: m.isSummary ? 'user' : m.role, content: m.content, ...(m.attachments?.length ? { attachments: m.attachments } : {}) }];
}

/**
 * The text and the calls of a reply in the order they came, from after the last of `keptCalls`. The arguments
 * of the calls were not kept; what a call did is said with its output.
 */
function fromReply(sink: EventSink, reply: MessageRecord, keptCalls: ReadonlySet<string> = new Set()): ConversationMessage[] {
  // The model did not say what the reply failed for.
  const content = writtenOf(reply);
  const all: readonly MessagePart[] = partsOf({ ...reply, content });
  const texts = partTexts(all, content);
  const parts = all.slice(all.findLastIndex((p) => p.kind === 'tool' && keptCalls.has(p.callId)) + 1);
  const calls = new Map((reply.tools ?? []).filter((t) => !isWaitRow(t)).map((t) => [t.callId, t]));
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

/** How the agent goes on with a script that a restart cut off, unless the reply went on by itself or `result` says it. */
function howScriptGoesOn(sink: EventSink, { sessionId, isCutOff, updatedAt }: MessageRecord, call: ToolActivitySummary, result: string): string[] {
  if (call.toolName !== 'codemode' || !(call.isCutOff ?? isCutOff)) return [];
  return sink.cutOffCodemodeRuns(sessionId, call.startedAt, call.finishedAt ?? updatedAt)
    .filter(({ id }) => !result.includes(id))
    .map(({ id, code }) => `${goOnWithRun(id)}\n\n${code}`);
}

function resultOf(sink: EventSink, reply: MessageRecord, call: ToolActivitySummary): ConversationMessage {
  const output = reply.turnId === undefined ? undefined : outputOf(sink, { sessionId: reply.sessionId, turnId: reply.turnId }, call.callId);
  const isAtWork = isCallAtWork(reply, call);
  const failed = !isAtWork && (call.status !== 'done' || call.error !== undefined);
  // Without a result or an error the details of a call only say what it was to do.
  const result = output || call.error || (isAtWork ? 'It is still at work.' : failed ? 'It did not finish.' : call.detail ?? '');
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
      ...(failed ? howScriptGoesOn(sink, reply, call, result) : []),
      droppedCount > 0 ? '[Not every picture or PDF of this result is here: they are too many or too large.]' : '',
    ].filter(Boolean).join('\n'),
    ...(images.length > 0 ? { images } : {}),
    ...(failed ? { isError: true } : {}),
  };
}

/** It becomes the name of a file. */
const SeenHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** The contents of the files a moving session's model was given, in Base64, by their hashes. */
export const MovedFilesSchema = z.record(SeenHashSchema, z.string());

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
  seen: z.array(z.object({
    hash: SeenHashSchema,
    at: z.number().int().min(0),
    mimeType: z.string(),
    path: z.string().optional(),
    pages: z.object({ first: z.number(), last: z.number().optional() }).optional(),
    partOf: z.number().optional(),
  })).optional(),
  hadImages: z.boolean().optional(),
  isFiller: z.boolean().optional(),
  goesOn: z.literal(true).optional(),
  endsCall: z.string().optional(),
  takenIn: z.enum(['to-answer', 'answered']).optional(),
}) satisfies z.ZodType<KeptMessage>;

/** What the model was given in a turn of a session that moves to another machine, or a part of it. */
export const MovedPartSchema = z.object({
  turnId: z.string(),
  summaryId: z.string().optional(),
  messages: z.array(MovedMessageSchema),
});
export type MovedPart = z.infer<typeof MovedPartSchema>;

/** `kept` as it is stored. The thinking stays here: it is signed, which may count for the account here only. */
export const partToMove = (turnId: string, summaryId: string | undefined, kept: readonly ModelMessage[]): MovedPart => ({
  turnId,
  ...(summaryId === undefined ? {} : { summaryId }),
  messages: (kept as readonly KeptMessage[]).map(({ thinkingBlocks: _signed, ...message }) => MovedMessageSchema.parse(message)),
});

/** One part after the other of what the model was given in these turns. */
export function* partsToMove(sink: EventSink, sessionId: string, turnIds: ReadonlySet<string | undefined>): Generator<MovedPart> {
  for (const [turnId, parts] of listModelMessageParts(sink.db, sessionId)) {
    if (!turnIds.has(turnId)) continue;
    for (const part of parts) yield partToMove(turnId, part.summaryId, readPart(sink, { sessionId, turnId }, part));
  }
}

/** The files the model was given with a part, by their hashes. */
export const filesOfPart = ({ messages }: MovedPart): string[] => messages.flatMap((m) => (m.seen ?? []).map(({ hash }) => hash));

export function keepMovedPart(sink: EventSink, sessionId: string, { turnId, summaryId, messages }: MovedPart, messageIds: ReadonlyMap<string, string>): void {
  addModelMessages(sink.db, sessionId, turnId, withMessageIds(messages, messageIds), { startsTurn: false, summaryId });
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
