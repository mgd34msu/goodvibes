/** What a summary made by hand does to the stored conversation, and how it is undone. */
import type { BranchSummaryRecord, MessageRecord, SessionEvent } from '@goodvibes/contracts';
import type { CompactableMessage, CompactionSnapshot, ConversationMessage } from '@goodvibes/driver-native';
import { dropSummaries, listContextEdits, putBackBesideMessages, readKeptBesideMessages, type EventSink, type KeptBesideMessages } from '@goodvibes/kernel';
import { keepConversation } from './model-conversation.ts';

type SessionEntry = { readonly sessionId: string; readonly event: SessionEvent };

/** A session's messages, on every branch, with all that belongs to them. */
interface Transcript {
  readonly messages: readonly MessageRecord[];
  readonly activeLeafId?: string | undefined;
  readonly branchSummaries: readonly BranchSummaryRecord[];
  readonly beside: KeptBesideMessages;
}

/** The transcript as text, to be kept with the summary that takes its place. */
export function packTranscript(sink: EventSink, sessionId: string): string {
  const { nodes, activeLeafId, summaries } = sink.getSessionTree(sessionId);
  const transcript: Transcript = {
    messages: nodes.map((node) => node.message),
    activeLeafId,
    branchSummaries: summaries,
    beside: readKeptBesideMessages(sink.db, sessionId),
  };
  return Bun.zstdCompressSync(JSON.stringify(transcript)).toString('base64');
}

const unpackTranscript = (packed: string): Transcript =>
  JSON.parse(Bun.zstdDecompressSync(Buffer.from(packed, 'base64')).toString('utf8')) as Transcript;

/** Replace a session's messages; `then` runs in the same step. */
function replaceTranscript(sink: EventSink, sessionId: string, messages: readonly MessageRecord[], activeLeafId: string | undefined, then: () => void): void {
  const session = sink.getSession(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);
  const { activeLeafId: _before, ...rest } = session;
  const entries: SessionEntry[] = [
    { sessionId, event: { type: 'session.rewound', sessionId, clearAll: true, removedCount: sink.listMessages(sessionId).length } },
    ...messages.map((message): SessionEntry => ({ sessionId, event: { type: 'message.upserted', message } })),
    { sessionId, event: { type: 'session.updated', session: { ...rest, ...(activeLeafId ? { activeLeafId } : {}), updatedAt: Date.now() } } },
  ];
  sink.commit(entries, [], then);
}

function putBackTranscript(sink: EventSink, sessionId: string, packed: string): void {
  const { messages, activeLeafId, branchSummaries, beside } = unpackTranscript(packed);
  // For the messages the summary left standing, what the person left out or replaced since holds.
  const left = new Set(sink.getSessionTree(sessionId).nodes.map((node) => node.message.id));
  const contextEdits = [
    ...beside.contextEdits.filter(({ targetMessageId }) => targetMessageId === undefined || !left.has(targetMessageId)),
    ...listContextEdits(sink.db, sessionId),
  ];
  replaceTranscript(sink, sessionId, messages, activeLeafId, () => {
    putBackBesideMessages(sink.db, sessionId, { ...beside, contextEdits });
    for (const summary of branchSummaries) sink.saveBranchSummary(summary);
  });
}

/**
 * Undo a summary and those made after it, and give the number of messages the session has then. `all` are the
 * session's summaries, oldest first. Gives nothing when a summary by version 4.3.0 or older is in the way.
 */
export function undoSummary(sink: EventSink, sessionId: string, summary: CompactionSnapshot, all: readonly CompactionSnapshot[]): number | undefined {
  const since = all.slice(all.findIndex((s) => s.snapshotId === summary.snapshotId));
  // One the agent made by itself changed what the model has, and nothing on screen.
  const byHand = since.find((s) => s.trigger === 'manual');
  if (byHand) {
    if (byHand.transcript === undefined) return undefined;
    const isOnScreen = byHand === summary || sink.listMessages(sessionId).some((m) => m.id.startsWith(`${byHand.snapshotId}_`));
    if (isOnScreen) putBackTranscript(sink, sessionId, byHand.transcript);
  }
  if (summary.trigger === 'auto') dropSummaries(sink.db, sessionId, since.map((s) => s.snapshotId));
  return sink.listMessages(sessionId).length;
}

/** Make `messages` what the model has up to `last`, the newest stored message. */
function keepWhole(sink: EventSink, dataDir: string, last: MessageRecord, messages: readonly CompactableMessage[], summaryId: string): void {
  if (last.turnId === undefined) throw new Error(`Message ${last.id} belongs to no turn`);
  keepConversation(sink, dataDir, { sessionId: last.sessionId, turnId: last.turnId }, messages as ConversationMessage[], { startsTurn: false, summaryId });
}

/** The newest message holds the conversation of the model, by its turn. */
const withTurn = (messages: readonly MessageRecord[], summaryId: string): MessageRecord[] =>
  messages.map((m, i) => (i === messages.length - 1 && m.turnId === undefined ? { ...m, turnId: `summary_${summaryId}` } : m));

/** Store a transcript under messages of its own, for which the model has `conversation`. */
export function storeRestored(
  sink: EventSink,
  dataDir: string,
  sessionId: string,
  messages: readonly MessageRecord[],
  conversation: readonly CompactableMessage[],
  summaryId: string,
): void {
  const stored = withTurn(messages, summaryId);
  const last = stored.at(-1);
  replaceTranscript(sink, sessionId, stored, undefined, () => {
    if (last) keepWhole(sink, dataDir, last, conversation, summaryId);
  });
}

/**
 * Store the summary in the place of the messages it stands for. The messages the model still has, in whole or
 * in part, stay as they are with all that belongs to them.
 */
export function storeSummary(
  sink: EventSink,
  dataDir: string,
  sessionId: string,
  before: readonly MessageRecord[],
  compacted: readonly CompactableMessage[],
  summaryId: string,
): void {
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
  const beside = readKeptBesideMessages(sink.db, sessionId);
  replaceTranscript(sink, sessionId, rows, sink.getSession(sessionId)?.activeLeafId ? last.id : undefined, () => {
    putBackBesideMessages(sink.db, sessionId, beside);
    keepWhole(sink, dataDir, last, conversation, summaryId);
  });
}
