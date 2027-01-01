/**
 * The summaries a chat was made shorter with, on their way to another computer. What left the chat for one goes along in
 * lines like those of the chat, right after the one that says which summary it belongs to, so that it can be undone there too.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HandoffContextEditSchema, type AttachmentRecord, type BranchSummaryRecord, type MessageRecord, type SessionNote } from '@goodvibes/contracts';
import { generateCompactionSnapshotId, type CompactionSnapshot, type ContextEditEntry } from '@goodvibes/driver-native';
import { withMessageIds, type EventSink, type KeptModelMessages, type KeptToolOutput, type ModelMessage } from '@goodvibes/kernel';
import { copyNameOf } from './attachment-files.ts';
import type { ChatEntry } from './chat-file.ts';
import { addSummary } from './conversation-summary.ts';
import { fromHandoffContextEdits, toHandoffContextEdits } from './handoff-security.ts';
import { leftFor, packLeaving, packPiece, unpackPiece } from './compacted-messages.ts';
import { pageRecordOf } from './mcp-pages.ts';
import { partToMove, type MovedPart } from './model-conversation.ts';

export const MovedSummarySchema = z.object({
  id: z.string().min(1),
  createdAt: z.number().int(),
  trigger: z.enum(['auto', 'manual']),
  strategy: z.enum(['microcompact', 'collapse', 'autocompact', 'reactive']),
  messagesBefore: z.number(),
  messagesAfter: z.number(),
  tokensBeforeEstimate: z.number(),
  tokensAfterEstimate: z.number(),
  lineage: z.object({ originalTask: z.string().nullable(), entries: z.array(z.string()) }).optional(),
  /** Missing when no message left the chat for it, or when nothing is known of them any more. */
  left: z.object({
    standIns: z.array(z.string()),
    stayed: z.array(z.object({
      id: z.string(),
      at: z.number().int().min(0),
      parentId: z.string().optional(),
      branchId: z.string().optional(),
      turnId: z.string().optional(),
      createdAt: z.number().int(),
    })),
    lastId: z.string().optional(),
    activeLeafId: z.string().optional(),
    contextEdits: z.array(HandoffContextEditSchema),
  }).optional(),
});
type MovedSummary = z.infer<typeof MovedSummarySchema>;

/** What of the calls of a message is kept beside it, by the names it is kept under. */
export const keptOfCalls = ({ tools = [] }: Pick<MessageRecord, 'tools'>): string[] =>
  tools.flatMap(({ callId, output, page }) => [...(output ? [callId] : []), ...(page ? [pageRecordOf(callId)] : [])]);

const unpackBody = async (body: string): Promise<string> => (await Bun.zstdDecompress(Buffer.from(body, 'base64'))).toString('utf8');

const keyOf = (turnId: string, callId: string): string => `${turnId}\0${callId}`;

/** The lines of a summary. `of` is the place of its session in the first line of the chat. */
export async function* linesOfSummary(sink: EventSink, { snapshotId: id, sessionId, timestamp: createdAt, ...about }: CompactionSnapshot, of: number): AsyncGenerator<ChatEntry> {
  const kept = about.trigger === 'manual' ? await leftFor(sink, id) : undefined;
  const left = kept && 'messages' in kept && kept.standIns ? kept : undefined;
  yield {
    kind: 'summary',
    of,
    summary: {
      ...about,
      lineage: about.lineage && { ...about.lineage, entries: [...about.lineage.entries] },
      id,
      createdAt,
      left: left && {
        standIns: [...left.standIns ?? []],
        stayed: [...left.stayed ?? []],
        lastId: left.lastId,
        activeLeafId: left.activeLeafId,
        contextEdits: toHandoffContextEdits(left.beside.contextEdits as readonly ContextEditEntry[]),
      },
    },
  };
  if (!left) return;
  const isLeft = true;
  const outputs = new Map(left.beside.toolOutputs.map(([turnId, callId, body]) => [keyOf(turnId, callId), body]));
  for (const message of left.messages) {
    const { turnId } = message;
    for (const callId of turnId === undefined ? [] : keptOfCalls(message)) {
      const body = outputs.get(keyOf(turnId!, callId));
      // When another message of the turn is still in the chat, they stayed there.
      const text = body === undefined ? sink.getToolOutputs(sessionId, turnId!, [callId])[0]?.text : await unpackBody(body);
      if (text !== undefined) yield { kind: 'output', of, isLeft, turnId: turnId!, callId, text };
    }
    yield { kind: 'message', of, isLeft, message };
  }
  for (const { sessionId: _here, ...branch } of left.branchSummaries) yield { kind: 'branch', of, isLeft, ...branch };
  for (const row of left.beside.notes) {
    const [noteId, afterMessageId, tone, text, at] = JSON.parse(row) as [string, string | null, SessionNote['tone'], string, number];
    yield { kind: 'note', of, isLeft, note: { id: noteId, sessionId, ...(afterMessageId === null ? {} : { afterMessageId }), tone, text, createdAt: at } };
  }
  for (const [turnId, seq, summaryId, body] of left.beside.modelMessages) {
    yield { kind: 'model', of, isLeft, seq, part: partToMove(turnId, summaryId ?? undefined, JSON.parse(await unpackBody(body)) as ModelMessage[]) };
  }
}

/** A summary of a chat that arrives, with what left the chat for it. */
export class ArrivingSummary {
  readonly id: string;
  private readonly pieces: Uint8Array[] = [];
  private messages: MessageRecord[] = [];
  private toolOutputs: KeptToolOutput[] = [];
  private modelMessages: KeptModelMessages[] = [];
  private readonly branchSummaries: BranchSummaryRecord[] = [];
  private readonly notes: string[] = [];

  constructor(
    readonly sent: MovedSummary,
    private readonly sessionId: string,
    /** The id a message has here, by the one it had there. */
    private readonly idHere: (sentId: string) => string,
  ) {
    this.id = generateCompactionSnapshotId(sent.createdAt);
  }

  addMessage(message: MessageRecord): void {
    this.messages.push(message);
  }

  async addOutput(turnId: string, callId: string, text: string): Promise<void> {
    this.toolOutputs.push([turnId, callId, (await Bun.zstdCompress(text)).toString('base64')]);
  }

  async addModelMessages({ turnId, summaryId = null, messages }: Omit<MovedPart, 'summaryId'> & { readonly summaryId?: string | null | undefined }, seq: number): Promise<void> {
    const body = await Bun.zstdCompress(JSON.stringify(withMessageIds(messages, { get: this.idHere })));
    this.modelMessages.push([turnId, seq, summaryId, body.toString('base64')]);
  }

  addBranch({ leafMessageId, ...branch }: Omit<BranchSummaryRecord, 'id' | 'sessionId'>): void {
    this.branchSummaries.push({ ...branch, id: `bs_${randomUUID().slice(0, 12)}`, sessionId: this.sessionId, leafMessageId: this.idHere(leafMessageId) });
  }

  addNote({ id, afterMessageId, tone, text, createdAt }: Omit<SessionNote, 'sessionId'>): void {
    this.notes.push(JSON.stringify([id, afterMessageId === undefined ? null : this.idHere(afterMessageId), tone, text, createdAt]));
  }

  /** Makes what has come so far small. */
  async pack(): Promise<void> {
    const { messages, toolOutputs, modelMessages } = this;
    [this.messages, this.toolOutputs, this.modelMessages] = [[], [], []];
    this.pieces.push(...await packLeaving(messages, toolOutputs, modelMessages));
  }

  /** An attached file of a message that left the chat, by the beginning of its hash. */
  async attachment(messageId: string, hash: string): Promise<AttachmentRecord | undefined> {
    for (const piece of this.pieces) {
      const message = (await unpackPiece(piece)).messages?.find(({ id }) => id === messageId);
      if (message) return message.attachments?.find((file) => copyNameOf(file)?.hash === hash);
    }
    return undefined;
  }

  /** In the step that adds its session, once all that has come is packed. */
  store(sink: EventSink): void {
    const { id, sessionId, sent: { id: _there, createdAt: timestamp, left, ...about }, pieces, branchSummaries, notes, idHere } = this;
    const placeHere = (sentId: string | undefined): string | undefined => (sentId === undefined ? undefined : idHere(sentId));
    addSummary(sink, { ...about, snapshotId: id, sessionId, timestamp }, left && [
      packPiece({
        standIns: left.standIns.map(idHere),
        stayed: left.stayed.map((place) => ({ ...place, id: idHere(place.id), parentId: placeHere(place.parentId) })),
        lastId: placeHere(left.lastId),
        activeLeafId: placeHere(left.activeLeafId),
        branchSummaries,
        beside: { contextEdits: fromHandoffContextEdits(left.contextEdits, idHere), notes },
      }),
      ...pieces,
    ]);
  }
}
