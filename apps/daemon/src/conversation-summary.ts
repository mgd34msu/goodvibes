/**
 * What a summary made by hand does to the stored conversation, and how it is undone. The messages it takes the place of
 * leave the chat in the same step in which they are kept with the summary, so they are always in one of the two. A chat can
 * have thousands of them, so all that takes time is done before that step, and everything else goes on meanwhile.
 */
import { isInConversation, noSuchChat, type BranchSummaryRecord, type MessageRecord, type SessionEvent } from '@goodvibes/contracts';
import type { CompactableMessage, CompactionSnapshot, ConversationMessage } from '@goodvibes/driver-native';
import {
  addChatSummary,
  dropChatSummaries,
  dropSummaries,
  keysOfTurns,
  listChatSummaries,
  ofChatThatGoes,
  ofChatTogether,
  putBackTurns,
  readKeptModelMessages,
  readKeptOfChat,
  readKeptToolOutput,
  type EventSink,
  type KeptModelMessages,
  type KeptOfChat,
  type KeptOfTurns,
  type KeptToolOutput,
  type MessagePlace,
} from '@goodvibes/kernel';
import { doAtOnce, isDiskFull, rest, withReason } from '@goodvibes/sandbox';
import type { ReadImage } from '@goodvibes/tools-core';
import { leftFor, packLeaving, packPiece, type LeftChat, type LeftModel } from './compacted-messages.ts';
import { messagesOfModel } from './legacy-summary-messages.ts';
import { keepConversation } from './model-conversation.ts';

/** Messages of a session, on every branch, in their order. */
interface Chat {
  readonly messages: readonly MessageRecord[];
  readonly activeLeafId?: string | undefined;
}

/** Whether a message is the one that stands in the chat for this summary. */
export const isSummaryOf = (messageId: string, snapshotId: string): boolean => messageId.startsWith(`${snapshotId}_`);

/** The messages of a chat that stand for those that left it for a summary. */
export function standInsOf({ snapshotId, timestamp }: CompactionSnapshot, left: LeftChat | LeftModel, messages: readonly MessageRecord[]): readonly string[] {
  if (left.standIns) return left.standIns;
  const isOne = 'model' in left
    // They stored everything anew, under the time the summary was made at.
    ? (id: string): boolean => Number(/^cmp_(\d{13})_\d+$/.exec(id)?.[1] ?? NaN) <= timestamp
    : (id: string): boolean => isSummaryOf(id, snapshotId);
  return messages.flatMap(({ id }) => (isOne(id) ? [id] : []));
}

/** Keep what is said about a summary, with what left the chat for it. */
export function addSummary(sink: EventSink, { snapshotId, sessionId, timestamp, ...about }: CompactionSnapshot, left: readonly Uint8Array[] = []): boolean {
  return addChatSummary(sink.db, { id: snapshotId, sessionId, createdAt: timestamp, about: JSON.stringify(about) }, left);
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
  const { nodes, activeLeafId } = sink.getSessionTree(sessionId);
  return { messages: nodes.map((node) => node.message), activeLeafId };
}

const idsOf = (messages: readonly MessageRecord[]): string[] => messages.map(({ id }) => id);
const stateIn = ({ messages, activeLeafId }: Chat): ChatState => ({ ids: idsOf(messages), activeLeafId });

/**
 * The messages with times that put them in this order. Of two with the same time the one that was stored first comes first,
 * and `stored` are those that are there already.
 */
function inOrder(messages: readonly MessageRecord[], stored: readonly MessageRecord[]): MessageRecord[] {
  const places = new Map(stored.map(({ id }, i) => [id, i]));
  const ordered = [...messages];
  let isNextMoved = false;
  for (let i = ordered.length - 2; i >= 0; i -= 1) {
    const [message, next] = [ordered[i]!, ordered[i + 1]!];
    const [place, nextPlace] = [places.get(message.id), places.get(next.id)];
    const isStoredBefore: boolean = nextPlace === undefined || (place !== undefined && place < nextPlace && !isNextMoved);
    const latest: number = isStoredBefore ? next.createdAt : next.createdAt - 1;
    isNextMoved = message.createdAt > latest;
    if (isNextMoved) ordered[i] = { ...message, createdAt: latest };
  }
  return ordered;
}

const isSamePlace = (a: MessagePlace, b: MessagePlace): boolean =>
  a.parentId === b.parentId && a.branchId === b.branchId && a.turnId === b.turnId && a.createdAt === b.createdAt;

interface ChatChange extends Chat {
  /** The chat is made shorter, and otherwise what had left it for that is back. */
  readonly isShortened: boolean;
  /** Stores what belongs to messages that come into the chat, one small piece each time it is asked. */
  readonly ahead?: Iterable<void> | undefined;
  /** For the user: what is the case when there is no room for it on the disk. */
  readonly unchanged: string;
  /**
   * Asked right before the chat changes: the notes and edits it has then, if not only those of the messages that stay, and
   * what else is done in that step.
   */
  readonly atChange: (now: KeptOfChat) => { readonly ofChat?: KeptOfChat; readonly alongside: () => void };
}

/** For the user. */
const CHANGED_MEANWHILE = 'The chat changed meanwhile, so this was not done. Try again.';

/** What has to stay the same while a change of a chat is being prepared: the messages it has, and the branch it shows. */
export interface ChatState {
  readonly ids: readonly string[];
  readonly activeLeafId?: string | undefined;
}

export const stateOf = (sink: EventSink, sessionId: string): ChatState =>
  ({ ids: sink.messageIds(sessionId), activeLeafId: sink.getSession(sessionId)?.activeLeafId });

function expectSame(now: ChatState, before: ChatState): void {
  if (now.activeLeafId === before.activeLeafId && now.ids.length === before.ids.length && now.ids.every((id, i) => id === before.ids[i])) return;
  throw new Error(CHANGED_MEANWHILE);
}

/** Gives a session the messages of `change` in the place of those in `stored`. */
async function changeChat(sink: EventSink, dataDir: string, sessionId: string, stored: Chat, change: ChatChange): Promise<void> {
  const before = new Map(stored.messages.map((m) => [m.id, m]));
  const messages = inOrder(change.messages, stored.messages);
  const staying = new Set(idsOf(messages));
  try {
    await sink.chatChanges.store(sessionId, messages.filter(({ id }) => !before.has(id)), change.ahead);
    const session = sink.getSession(sessionId);
    if (!session) throw noSuchChat();
    if (session.status !== 'idle' || session.activeTurnId) throw new Error(CHANGED_MEANWHILE);
    expectSame(stateOf(sink, sessionId), stateIn(stored));
    const { ofChat, alongside } = change.atChange(readKeptOfChat(sink.db, sessionId));
    const { activeLeafId: _before, ...rest } = session;
    const event: SessionEvent = {
      type: 'session.updated',
      session: { ...rest, ...(change.activeLeafId ? { activeLeafId: change.activeLeafId } : {}), updatedAt: Date.now() },
      branchSwitched: true,
      isShortened: change.isShortened,
    };
    sink.commit([{ sessionId, event }], [], () => {
      sink.chatChanges.exchange(sessionId, {
        gone: idsOf(stored.messages).filter((id) => !staying.has(id)),
        placed: messages.filter((m) => before.has(m.id) && !isSamePlace(m, before.get(m.id)!)),
        ofChat,
      });
      alongside();
    });
  } catch (err) {
    throw isDiskFull(err) ? new Error(withReason(change.unchanged, err, dataDir)) : err;
  }
}

function movedTo(message: MessageRecord, { parentId, branchId, turnId, createdAt }: MessagePlace): MessageRecord {
  const { parentId: _parent, branchId: _branch, turnId: _turn, ...rest } = message;
  return {
    ...rest,
    ...(parentId === undefined ? {} : { parentId }),
    ...(branchId === undefined ? {} : { branchId }),
    ...(turnId === undefined ? {} : { turnId }),
    createdAt,
  };
}

/** A chat without some of its summaries, with what comes back into it. */
interface WholeAgain extends Chat, KeptOfTurns {
  readonly branchSummaries: readonly BranchSummaryRecord[];
  /** The notes and edits it has then, when it has these now. */
  readonly ofChat: (now: KeptOfChat) => KeptOfChat;
}

/** The chat without a summary: what left it for that is there again, with everything that was written since. */
function withoutSummary(chat: WholeAgain, summary: CompactionSnapshot, left: LeftChat): WholeAgain {
  const here = new Map(chat.messages.map((m) => [m.id, m]));
  const standIns = new Set(standInsOf(summary, left, chat.messages));
  // One that stayed and is not here any more was taken back since.
  const places: Array<{ readonly id: string; readonly message: MessageRecord | undefined }> =
    left.messages.map((m) => ({ id: m.id, message: here.has(m.id) ? movedTo(here.get(m.id)!, m) : m }));
  for (const { at, ...place } of left.stayed ?? []) {
    const message = here.get(place.id);
    places.splice(at, 0, { id: place.id, message: message && movedTo(message, place) });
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
    // Of what both have, the first one is put back: that is the later one.
    toolOutputs: [...chat.toolOutputs, ...left.beside.toolOutputs],
    modelMessages: [...chat.modelMessages, ...left.beside.modelMessages],
    ofChat: (now) => ofChatTogether(
      // For a message that stayed, what the person left out or replaced since holds.
      { ...left.beside, contextEdits: left.beside.contextEdits.filter(({ targetMessageId }) => targetMessageId === undefined || !here.has(targetMessageId)) },
      chat.ofChat(now),
      (id, createdAt) => (standIns.has(id) || (id === left.lastId && createdAt > summary.timestamp) ? end : id),
    ),
  };
}

const NOTHING_BESIDE = { toolOutputs: [], modelMessages: [], contextEdits: [], notes: [] };

/** Undoes `byHand`, newest first. `undone` are the ids of all summaries that go, oldest first, and `dropAll` lets go of them. */
async function undoByHand(
  sink: EventSink,
  dataDir: string,
  sessionId: string,
  byHand: readonly CompactionSnapshot[],
  undone: readonly string[],
  dropAll: () => void,
): Promise<void> {
  const stored = storedChat(sink, sessionId);
  let chat: WholeAgain = { ...stored, toolOutputs: [], modelMessages: [], branchSummaries: [], ofChat: (now) => now };
  let whole: { readonly last: MessageRecord; readonly messages: readonly CompactableMessage[]; readonly summaryId: string } | undefined;
  for (const summary of byHand) {
    const { snapshotId } = summary;
    const left = await leftFor(sink, snapshotId);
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
    await rest();
  }
  const { messages, activeLeafId, branchSummaries, toolOutputs, ofChat } = chat;
  const modelMessages = chat.modelMessages.filter(([, , summaryId]) => summaryId === null || !undone.includes(summaryId));
  // What belongs to a turn the chat has already would be seen at once.
  const turnsHere = new Set(stored.messages.map(({ turnId }) => turnId));
  const ofTurns = (isHere: boolean): KeptOfTurns => ({
    toolOutputs: toolOutputs.filter(([turnId]) => turnsHere.has(turnId) === isHere),
    modelMessages: modelMessages.filter(([turnId]) => turnsHere.has(turnId) === isHere),
  });
  await changeChat(sink, dataDir, sessionId, stored, {
    messages,
    activeLeafId,
    isShortened: false,
    ahead: putBackTurns(sink.db, sessionId, ofTurns(false)),
    unchanged: 'The summary stays',
    atChange: (now) => ({
      ofChat: ofChat(now),
      alongside: () => {
        doAtOnce(putBackTurns(sink.db, sessionId, ofTurns(true)));
        const ids = new Set(idsOf(messages));
        for (const summary of branchSummaries) if (ids.has(summary.leafMessageId)) sink.saveBranchSummary(summary);
        dropAll();
        if (whole) keepWhole(sink, dataDir, whole.last, whole.messages, whole.summaryId);
      },
    }),
  });
}

/**
 * Undo a summary and those made after it, and give the number of messages the session has then. `since` are these
 * summaries, oldest first.
 */
export async function undoSummaries(sink: EventSink, dataDir: string, sessionId: string, since: readonly CompactionSnapshot[]): Promise<number> {
  const undone = since.map(({ snapshotId }) => snapshotId);
  const dropAll = (): void => {
    dropSummaries(sink.db, sessionId, undone);
    dropChatSummaries(sink.db, undone);
  };
  // One the agent made by itself changed what the model has, and nothing on screen.
  const byHand = since.filter(({ trigger }) => trigger === 'manual').reverse();
  if (byHand.length === 0) sink.db.transaction(dropAll)();
  else await sink.chatChanges.during(sessionId, () => undoByHand(sink, dataDir, sessionId, byHand, undone, dropAll));
  await rest();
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

function* readEach<Key, Row>(keys: readonly Key[], read: (key: Key) => Row | undefined): Generator<Row> {
  for (const key of keys) {
    const row = read(key);
    if (row !== undefined) yield row;
  }
}

/** What belongs to some turns of a session, read one after the other. */
function besideTurns(sink: EventSink, sessionId: string, turnIds: ReadonlySet<string | undefined>): {
  readonly toolOutputs: Iterable<KeptToolOutput>;
  readonly modelMessages: Iterable<KeptModelMessages>;
} {
  const { toolOutputs, modelMessages } = keysOfTurns(sink.db, sessionId, turnIds);
  return {
    toolOutputs: readEach(toolOutputs, (key) => readKeptToolOutput(sink.db, sessionId, key)),
    modelMessages: readEach(modelMessages, (key) => readKeptModelMessages(sink.db, sessionId, key)),
  };
}

/** What of these messages was written after they were read, such as how far a workflow is. */
function changedSince(sink: EventSink, sessionId: string, messages: readonly MessageRecord[]): Uint8Array[] {
  const now = new Map(storedChat(sink, sessionId).messages.map((m) => [m.id, m]));
  const changed = messages.flatMap((m) => {
    const message = now.get(m.id);
    return message && JSON.stringify(message) !== JSON.stringify(m) ? [message] : [];
  });
  if (changed.length === 0) return [];
  const { toolOutputs, modelMessages } = besideTurns(sink, sessionId, new Set(changed.map(({ turnId }) => turnId)));
  return [packPiece({ messages: changed, beside: { toolOutputs: [...toolOutputs], modelMessages: [...modelMessages] } })];
}

/**
 * Store the summary in the place of the messages it stands for, and keep those with it. The messages the model still has,
 * in whole or in part, stay as they are with all that belongs to them, and so does what the model never had of the chat from
 * there on, such as a reply that failed at once. `before` are those the chat showed when the summary was made, `state` is what
 * it was like then, and `source` what the model had. Gives the id of the message that is the summary.
 */
export async function storeSummary(
  sink: EventSink,
  dataDir: string,
  made: CompactionSnapshot,
  before: readonly MessageRecord[],
  state: ChatState,
  { source, compacted }: { readonly source: readonly CompactableMessage[]; readonly compacted: readonly CompactableMessage[] },
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { sessionId, snapshotId: summaryId } = made;
  const now = Date.now();
  const byId = new Map(before.map((m) => [m.id, m]));
  const storedOf = (m: CompactableMessage): MessageRecord | undefined => byId.get(m.turnMessageId ?? '') ?? byId.get(m.id ?? '');
  // The result of a call that went on beside the conversation can stay where the message with the call leaves.
  const stillHad = new Set(compacted.flatMap((m) => (m.endsCall === undefined ? storedOf(m)?.id ?? [] : [])));
  const had = new Set(source.flatMap((m) => storedOf(m)?.id ?? []));
  const from = before.findIndex((m) => stillHad.has(m.id) && isInConversation(m));
  const kept = before.filter(({ id }, i) => stillHad.has(id) || (from >= 0 && i > from && !had.has(id)));
  const keptIds = new Set(idsOf(kept));
  const firstKept = kept.findIndex(isInConversation);
  const at = firstKept < 0 ? kept.length : firstKept;
  const firstKeptId = kept[firstKept]?.id;
  const summary: MessageRecord[] = [];
  let isBeforeKept = true;
  const conversation = compacted.map((m, i) => {
    const stored = storedOf(m);
    if (stored) {
      if (stored.id === firstKeptId) isBeforeKept = false;
      return keptIds.has(stored.id) || !m.images ? m : { ...m, images: (m.images as readonly ReadImage[]).map(({ fileId: _ofMessage, ...image }) => image) };
    }
    // What else only the model has is said by nobody, and stays out of the chat.
    if (!isBeforeKept || m.isFiller || summary.length > 0) return m;
    const id = `${summaryId}_${i}`;
    summary.push({
      id,
      sessionId,
      role: 'system',
      content: m.content,
      isSummary: true,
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
  const rowIds = new Set(idsOf(rows));
  await rest();
  await sink.chatChanges.during(sessionId, async () => {
    const stored = storedChat(sink, sessionId);
    expectSame(stateIn(stored), state);
    let isWritten = false;
    const stopLooking = sink.subscribe((said) => {
      if (said.sessionId === sessionId) isWritten = true;
    });
    try {
      const leaving = stored.messages.filter(({ id }) => !keptIds.has(id));
      const turnsStaying = new Set(rows.map(({ turnId }) => turnId));
      const turnsLeaving = new Set(leaving.map(({ turnId }) => turnId).filter((turnId) => !turnsStaying.has(turnId)));
      const { toolOutputs, modelMessages } = besideTurns(sink, sessionId, turnsLeaving);
      const pieces = await packLeaving(leaving, toolOutputs, modelMessages);
      await changeChat(sink, dataDir, sessionId, stored, {
        messages: rows,
        activeLeafId: stored.activeLeafId ? last.id : undefined,
        isShortened: true,
        unchanged: 'The chat was not shortened',
        atChange: (ofChat) => {
          signal?.throwIfAborted();
          const head = packPiece({
            activeLeafId: stored.activeLeafId,
            branchSummaries: sink.listBranchSummaries(sessionId).filter(({ leafMessageId }) => !rowIds.has(leafMessageId)),
            beside: ofChatThatGoes(ofChat, rowIds),
            stayed: stored.messages.flatMap(({ id, parentId, branchId, turnId, createdAt }, place) =>
              (keptIds.has(id) ? [{ id, at: place, parentId, branchId, turnId, createdAt }] : [])),
            standIns: idsOf(summary),
            lastId: last.id,
          });
          const left = [head, ...pieces, ...(isWritten ? changedSince(sink, sessionId, leaving) : [])];
          return {
            alongside: () => {
              keepWhole(sink, dataDir, last, conversation, summaryId);
              addSummary(sink, made, left);
            },
          };
        },
      });
    } finally {
      stopLooking();
    }
  });
  return summary[0]?.id;
}
