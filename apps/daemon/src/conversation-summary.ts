/**
 * What a summary made by hand does to the stored conversation, and how it is undone. The messages it takes the place of
 * leave the chat in the same step in which they are kept with the summary, so they are always in one of the two.
 */
import type { BranchSummaryRecord, MessageRecord, SessionEvent } from '@goodvibes/contracts';
import type { CompactableMessage, CompactionSnapshot, ConversationMessage } from '@goodvibes/driver-native';
import {
  addChatSummary,
  besideThatGoes,
  besideTogether,
  dropChatSummaries,
  dropSummaries,
  listChatSummaries,
  putBackBesideMessages,
  readKeptBesideMessages,
  readSummaryPieces,
  type EventSink,
  type KeptBesideMessages,
} from '@goodvibes/kernel';
import { isDiskFull, withReason } from '@goodvibes/sandbox';
import { messagesOfModel } from './messages-of-model.ts';
import { keepConversation } from './model-conversation.ts';

type SessionEntry = { readonly sessionId: string; readonly event: SessionEvent };

/** Messages of a session, on every branch, with all that belongs to them. */
interface Chat {
  readonly messages: readonly MessageRecord[];
  readonly activeLeafId?: string | undefined;
  readonly branchSummaries: readonly BranchSummaryRecord[];
  readonly beside: KeptBesideMessages;
}

/** What a message belongs to, which a summary changes for those that stay. */
type Links = Pick<MessageRecord, 'parentId' | 'branchId' | 'turnId'>;

interface Left {
  /** The messages that stand for those that left. Not said for a summary by version 4.4.0 or older; see `standInsOf`. */
  readonly standIns?: readonly string[] | undefined;
}

/** What left a chat for a summary. Version 4.4.0 kept the whole chat, without the rest of this. */
export interface LeftChat extends Chat, Left {
  /** The messages that stayed, each with its place among all of them. */
  readonly stayed?: ReadonlyArray<Links & { readonly id: string; readonly at: number }> | undefined;
  /** The message the chat ended with from then on. */
  readonly lastId?: string | undefined;
}

/** Of a summary by version 4.3.0 or older only what the model had before is kept. */
export interface LeftModel extends Left {
  readonly model: readonly CompactableMessage[];
}

/** The messages of a chat that stand for those that left it for a summary. */
export function standInsOf({ snapshotId, timestamp }: CompactionSnapshot, left: LeftChat | LeftModel, messages: readonly MessageRecord[]): readonly string[] {
  if (left.standIns) return left.standIns;
  const isOne = 'model' in left
    // They stored everything anew, under the time the summary was made at.
    ? (id: string): boolean => Number(/^cmp_(\d{13})_\d+$/.exec(id)?.[1] ?? NaN) <= timestamp
    : (id: string): boolean => id.startsWith(`${snapshotId}_`);
  return messages.flatMap(({ id }) => (isOne(id) ? [id] : []));
}

/** What a summary made of a chat is kept with, as it is stored. */
export const packLeft = (left: LeftChat | LeftModel): Uint8Array => Bun.zstdCompressSync(JSON.stringify(left));

/** Of a summary the agent made by itself there is nothing: it changed only what the model has. Nor is there of a damaged one. */
export function leftFor(sink: EventSink, summaryId: string): LeftChat | LeftModel | undefined {
  const [piece] = readSummaryPieces(sink.db, summaryId);
  try {
    return piece && JSON.parse(Bun.zstdDecompressSync(piece).toString('utf8')) as LeftChat | LeftModel;
  } catch {
    return undefined;
  }
}

/** Keep what is said about a summary, with what left the chat for it. */
export function addSummary(sink: EventSink, { snapshotId, sessionId, timestamp, ...about }: CompactionSnapshot, left?: Uint8Array): boolean {
  return addChatSummary(sink.db, { id: snapshotId, sessionId, createdAt: timestamp, about: JSON.stringify(about) }, left ? [left] : []);
}

/** The summaries of a session, or of all, oldest first. */
export function summariesOf(sink: EventSink, sessionId?: string): CompactionSnapshot[] {
  return listChatSummaries(sink.db, sessionId).map((row) => ({
    ...(JSON.parse(row.about) as Omit<CompactionSnapshot, 'snapshotId' | 'sessionId' | 'timestamp'>),
    snapshotId: row.id,
    sessionId: row.sessionId,
    timestamp: row.createdAt,
  }));
}

/** By its id or a beginning only it has, by its number, or `latest`. */
export function summaryCalled(ref: string, all: readonly CompactionSnapshot[]): CompactionSnapshot | undefined {
  const called = ref.trim();
  if (called === '') return undefined;
  if (called === 'latest') return all.at(-1);
  const exact = all.find((s) => s.snapshotId === called);
  if (exact) return exact;
  const [, number] = /^#?(\d+)$/.exec(called) ?? [];
  if (number) return all[Number(number) - 1];
  const beginning = all.filter((s) => s.snapshotId.startsWith(called));
  return beginning.length === 1 ? beginning[0] : undefined;
}

function storedChat(sink: EventSink, sessionId: string): Chat {
  const { nodes, activeLeafId, summaries } = sink.getSessionTree(sessionId);
  return {
    messages: nodes.map((node) => node.message),
    activeLeafId,
    branchSummaries: summaries,
    beside: readKeptBesideMessages(sink.db, sessionId),
  };
}

/** Replace a session's messages; `then` runs in the same step. Without room on the disk nothing changes, and it says `what`. */
function replaceTranscript(
  sink: EventSink,
  dataDir: string,
  sessionId: string,
  messages: readonly MessageRecord[],
  activeLeafId: string | undefined,
  what: string,
  then: () => void,
): void {
  const session = sink.getSession(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  const { activeLeafId: _before, ...rest } = session;
  const entries: SessionEntry[] = [
    { sessionId, event: { type: 'session.rewound', sessionId, clearAll: true, removedCount: sink.listMessages(sessionId).length } },
    ...messages.map((message): SessionEntry => ({ sessionId, event: { type: 'message.upserted', message } })),
    { sessionId, event: { type: 'session.updated', session: { ...rest, ...(activeLeafId ? { activeLeafId } : {}), updatedAt: Date.now() } } },
  ];
  try {
    sink.commit(entries, [], then);
  } catch (err) {
    throw isDiskFull(err) ? new Error(withReason(what, err, dataDir)) : err;
  }
}

const withLinks = ({ parentId: _parent, branchId: _branch, turnId: _turn, ...message }: MessageRecord, { parentId, branchId, turnId }: Links): MessageRecord => ({
  ...message,
  ...(parentId === undefined ? {} : { parentId }),
  ...(branchId === undefined ? {} : { branchId }),
  ...(turnId === undefined ? {} : { turnId }),
});

/** The chat without a summary: what left it for that is there again, with everything that was written since. */
function withoutSummary(chat: Chat, summary: CompactionSnapshot, left: LeftChat): Chat {
  const here = new Map(chat.messages.map((m) => [m.id, m]));
  const standIns = new Set(standInsOf(summary, left, chat.messages));
  const before = left.messages.map((m) => ({ id: m.id, message: here.has(m.id) ? withLinks(here.get(m.id)!, m) : m }));
  // One that stayed and is not here any more was taken back since.
  const places: Array<{ readonly id: string; readonly message: MessageRecord | undefined }> = before;
  for (const { id, at, ...links } of left.stayed ?? []) {
    const message = here.get(id);
    places.splice(at, 0, { id, message: message && withLinks(message, links) });
  }
  const known = new Set(places.map(({ id }) => id));
  const since = chat.messages.filter(({ id }) => !known.has(id) && !standIns.has(id));
  // With version 4.4.0 a summary could be undone while a later one was kept. The messages it stood for are here then.
  const isUndone = (m: MessageRecord): boolean =>
    /^cmp_[a-z0-9]+_[a-z0-9]+_\d+$/.test(m.id) && !here.has(m.id) && since.some(({ createdAt }) => createdAt < m.createdAt);
  const again = places.flatMap(({ message }) => (message && !isUndone(message) ? [message] : []));
  const end = again.some(({ id }) => id === left.activeLeafId) ? left.activeLeafId : again.at(-1)?.id;
  const wasEnd = (id: string): boolean => standIns.has(id) || id === left.lastId;
  const { activeLeafId } = chat;
  return {
    messages: [...again, ...since.map((m) => (m.parentId !== undefined && end !== undefined && wasEnd(m.parentId) ? { ...m, parentId: end } : m))]
      .sort((a, b) => a.createdAt - b.createdAt),
    activeLeafId: activeLeafId !== undefined && !wasEnd(activeLeafId) ? activeLeafId : left.activeLeafId && end,
    branchSummaries: [...left.branchSummaries, ...chat.branchSummaries],
    beside: besideTogether(
      // For a message that stayed, what the person left out or replaced since holds.
      { ...left.beside, contextEdits: left.beside.contextEdits.filter(({ targetMessageId }) => targetMessageId === undefined || !here.has(targetMessageId)) },
      chat.beside,
      (id, createdAt) => (standIns.has(id) || (id === left.lastId && createdAt > summary.timestamp) ? end : id),
    ),
  };
}

const NOTHING_BESIDE: KeptBesideMessages = { toolOutputs: [], modelMessages: [], contextEdits: [], notes: [] };

/**
 * Undo a summary and those made after it, and give the number of messages the session has then. `since` are these
 * summaries, oldest first.
 */
export function undoSummaries(sink: EventSink, dataDir: string, sessionId: string, since: readonly CompactionSnapshot[]): number {
  const undone = since.map(({ snapshotId }) => snapshotId);
  // One the agent made by itself changed what the model has, and nothing on screen.
  const byHand = since.filter(({ trigger }) => trigger === 'manual');
  if (byHand.length === 0) {
    sink.db.transaction(() => {
      dropSummaries(sink.db, sessionId, undone);
      dropChatSummaries(sink.db, undone);
    })();
    return sink.listMessages(sessionId).length;
  }
  let chat = storedChat(sink, sessionId);
  let whole: { readonly last: MessageRecord; readonly messages: readonly CompactableMessage[]; readonly summaryId: string } | undefined;
  for (const summary of byHand.reverse()) {
    const { snapshotId } = summary;
    const left = leftFor(sink, snapshotId);
    if (!left) {
      if (snapshotId === undone[0]) throw new Error(NOT_KEPT);
    } else if ('model' in left) {
      const messages = withTurn(messagesOfModel(summary, left.model, chat.messages), snapshotId);
      const standIns = standInsOf(summary, left, chat.messages);
      chat = withoutSummary(chat, summary, { messages, standIns, branchSummaries: [], beside: NOTHING_BESIDE });
      const last = messages.at(-1);
      whole = last && { last, messages: left.model.filter((m) => m.role !== 'system'), summaryId: snapshotId };
    } else {
      chat = withoutSummary(chat, summary, left);
    }
  }
  const { messages, activeLeafId, branchSummaries, beside } = chat;
  const ids = new Set(messages.map(({ id }) => id));
  replaceTranscript(sink, dataDir, sessionId, messages, activeLeafId, 'The summary stays', () => {
    putBackBesideMessages(sink.db, sessionId, {
      ...beside,
      modelMessages: beside.modelMessages.filter(([, , summaryId]) => summaryId === null || !undone.includes(summaryId)),
    });
    for (const summary of branchSummaries) if (ids.has(summary.leafMessageId)) sink.saveBranchSummary(summary);
    if (whole) keepWhole(sink, dataDir, whole.last, whole.messages, whole.summaryId);
    dropChatSummaries(sink.db, undone);
  });
  return sink.listMessages(sessionId).length;
}

/** For the user: the summary is not known, or what it took the place of is not there. */
export const NOT_KEPT = "The messages from before the chat was shortened are not kept any more, so they can't be brought back.";

/** Make `messages` what the model has up to `last`, a message of the session. */
function keepWhole(sink: EventSink, dataDir: string, last: MessageRecord, messages: readonly CompactableMessage[], summaryId: string): void {
  if (last.turnId === undefined) throw new Error(`Message ${last.id} belongs to no turn`);
  keepConversation(sink, dataDir, { sessionId: last.sessionId, turnId: last.turnId }, messages as ConversationMessage[], { startsTurn: false, summaryId });
}

/** The newest message holds the conversation of the model, by its turn. */
const withTurn = (messages: readonly MessageRecord[], summaryId: string): MessageRecord[] =>
  messages.map((m, i) => (i === messages.length - 1 && m.turnId === undefined ? { ...m, turnId: `summary_${summaryId}` } : m));

/**
 * Store the summary in the place of the messages it stands for, and keep those with it. The messages the model still has,
 * in whole or in part, stay as they are with all that belongs to them.
 */
export function storeSummary(
  sink: EventSink,
  dataDir: string,
  made: CompactionSnapshot,
  before: readonly MessageRecord[],
  compacted: readonly CompactableMessage[],
): void {
  const { sessionId, snapshotId: summaryId } = made;
  const now = Date.now();
  const byId = new Map(before.map((m) => [m.id, m]));
  const storedOf = (m: CompactableMessage): MessageRecord | undefined => byId.get(m.turnMessageId ?? '') ?? byId.get(m.id ?? '');
  const keptIds = new Set(compacted.flatMap((m) => storedOf(m)?.id ?? []));
  const kept = before.filter((m) => keptIds.has(m.id));
  const firstKept = kept.findIndex((m) => m.role !== 'system');
  const at = firstKept < 0 ? kept.length : firstKept;
  const firstKeptId = kept[firstKept]?.id;
  const summary: MessageRecord[] = [];
  let isBeforeKept = true;
  const conversation = compacted.map((m, i) => {
    const stored = storedOf(m);
    if (stored) {
      if (stored.id === firstKeptId) isBeforeKept = false;
      return m;
    }
    if (!isBeforeKept) return m;
    const id = `${summaryId}_${i}`;
    summary.push({
      id,
      sessionId,
      role: m.role === 'tool' ? 'system' : m.role,
      content: m.role === 'tool' ? `[Tool result (${m.toolName ?? 'tool'})]: ${m.content}` : m.content,
      deliveryState: 'sent',
      createdAt: kept[at]?.createdAt ?? now,
      updatedAt: now,
    });
    return { ...m, id };
  });
  const rows = withTurn([...kept.slice(0, at), ...summary, ...kept.slice(at)], summaryId)
    .map(({ parentId: _before, ...m }, i, all): MessageRecord => (i === 0 ? m : { ...m, parentId: all[i - 1]!.id }));
  const last = rows.at(-1);
  if (!last) throw new Error('The summary is empty');
  const chat = storedChat(sink, sessionId);
  const left = packLeft({
    ...chat,
    messages: chat.messages.filter((m) => !keptIds.has(m.id)),
    beside: besideThatGoes(chat.beside, rows),
    stayed: chat.messages.flatMap(({ id, parentId, branchId, turnId }, place) => (keptIds.has(id) ? [{ id, at: place, parentId, branchId, turnId }] : [])),
    standIns: summary.map(({ id }) => id),
    lastId: last.id,
  });
  replaceTranscript(sink, dataDir, sessionId, rows, sink.getSession(sessionId)?.activeLeafId ? last.id : undefined, 'The chat was not shortened', () => {
    putBackBesideMessages(sink.db, sessionId, chat.beside);
    keepWhole(sink, dataDir, last, conversation, summaryId);
    addSummary(sink, made, left);
  });
}
