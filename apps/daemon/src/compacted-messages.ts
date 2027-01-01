/**
 * What left a chat when a person had it made shorter, as it is kept with the summary. It can be thousands of messages, so
 * it is packed and read in pieces, and everything else goes on in between.
 */
import type { BranchSummaryRecord, MessageRecord } from '@goodvibes/contracts';
import type { CompactableMessage } from '@goodvibes/driver-native';
import {
  readSummaryPieces,
  type EventSink,
  type KeptBesideMessages,
  type KeptModelMessages,
  type KeptToolOutput,
  type MessagePlace,
} from '@goodvibes/kernel';
import { Pace } from '@goodvibes/sandbox';

/** About so long is the text of a piece. */
const PIECE_CHARS = 250_000;

interface Left {
  /** The messages that stand for those that left. Not said for a summary by version 4.4.0 or older. */
  readonly standIns?: readonly string[] | undefined;
}

/** What left a chat for a summary. Version 4.4.0 kept the whole chat, without the rest of this. */
export interface LeftChat extends Left {
  readonly messages: readonly MessageRecord[];
  readonly activeLeafId?: string | undefined;
  readonly branchSummaries: readonly BranchSummaryRecord[];
  readonly beside: KeptBesideMessages;
  /** The messages that stayed, each with its place among all of them. */
  readonly stayed?: ReadonlyArray<MessagePlace & { readonly at: number }> | undefined;
  /** The message the chat ended with from then on. */
  readonly lastId?: string | undefined;
}

/** Of a summary by version 4.3.0 or older only what the model had before is kept. */
export interface LeftModel extends Left {
  readonly model: readonly CompactableMessage[];
}

/** Of what several pieces have, the last one counts. */
type Piece = Partial<Omit<LeftChat, 'beside'>> & Partial<LeftModel> & { readonly beside?: Partial<KeptBesideMessages> | undefined };

export const packPiece = (piece: Piece): Uint8Array => Bun.zstdCompressSync(JSON.stringify(piece));
export const unpackPiece = async (body: Uint8Array): Promise<Piece> => JSON.parse((await Bun.zstdDecompress(body)).toString('utf8')) as Piece;

/** The pieces of messages and of what belongs to their turns. */
export async function packLeaving(
  messages: Iterable<MessageRecord>,
  toolOutputs: Iterable<KeptToolOutput>,
  modelMessages: Iterable<KeptModelMessages>,
): Promise<Uint8Array[]> {
  const pace = new Pace();
  const pieces: Uint8Array[] = [];
  const packList = async (begin: string, items: Iterable<unknown>, end: string): Promise<void> => {
    let texts: string[] = [];
    let length = 0;
    const endPiece = async (): Promise<void> => {
      if (texts.length === 0) return;
      const piece = `${begin}${texts.join(',')}${end}`;
      texts = [];
      length = 0;
      pieces.push(await Bun.zstdCompress(piece));
    };
    for (const item of items) {
      const text = JSON.stringify(item);
      texts.push(text);
      length += text.length;
      if (length >= PIECE_CHARS) await endPiece();
      if (pace.isDue()) await pace.rest();
    }
    await endPiece();
  };
  await packList('{"messages":[', messages, ']}');
  await packList('{"beside":{"toolOutputs":[', toolOutputs, ']}}');
  await packList('{"beside":{"modelMessages":[', modelMessages, ']}}');
  return pieces;
}

const lastOfEach = <T>(items: readonly T[], keyOf: (item: T) => string): T[] => [...new Map(items.map((item) => [keyOf(item), item])).values()];

/** Of a summary the agent made by itself there is nothing: it changed only what the model has. Nor is there of a damaged one. */
export async function leftFor(sink: EventSink, summaryId: string): Promise<LeftChat | LeftModel | undefined> {
  const pace = new Pace();
  const pieces: Piece[] = [];
  try {
    for (const body of readSummaryPieces(sink.db, summaryId)) {
      pieces.push(await unpackPiece(body));
      await pace.rest();
    }
  } catch {
    return undefined;
  }
  const { model, standIns } = pieces[0] ?? {};
  if (model) return { model, standIns };
  const head = pieces.find(({ branchSummaries }) => branchSummaries !== undefined);
  if (!head) return undefined;
  return {
    ...head,
    branchSummaries: head.branchSummaries ?? [],
    messages: lastOfEach(pieces.flatMap(({ messages = [] }) => messages), ({ id }) => id),
    beside: {
      toolOutputs: lastOfEach(pieces.flatMap(({ beside }) => beside?.toolOutputs ?? []), ([turnId, callId]) => `${turnId}\0${callId}`),
      modelMessages: lastOfEach(pieces.flatMap(({ beside }) => beside?.modelMessages ?? []), ([turnId, seq]) => `${turnId}\0${seq}`),
      contextEdits: pieces.flatMap(({ beside }) => beside?.contextEdits ?? []),
      notes: pieces.flatMap(({ beside }) => beside?.notes ?? []),
    },
  };
}
