/**
 * A chat with its agents as a file, for another computer: one line of JSON for each message, tool output and note, so that
 * it is written and read piece by piece however long the chat is. The first line says what there is, the last one that
 * nothing is missing. The files of the chat go beside it, or in it when it is saved.
 */
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { appendFile, open, rm } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { z } from 'zod';
import {
  fileSizeText,
  HandoffContextEditSchema,
  HandoffSecurityStateSchema,
  MessageRecordSchema,
  noRoomFor,
  QueuedMessageRecordSchema,
  SessionNoteSchema,
  SessionRecordSchema,
  type MessageRecord,
  type SessionRecord,
  type ToolActivitySummary,
} from '@goodvibes/contracts';
import { LEFT_RUNNING, WENT_ON } from '@goodvibes/driver-core';
import { UNNAMED_SESSION } from '@goodvibes/kernel';
import { freeSpaceIn, Pace, parseLongJson, roomForGrowing } from '@goodvibes/sandbox';
import type { PackedHandoffRepository } from '@goodvibes/vcs-git';
import { summariesOf } from './conversation-summary.ts';
import type { DaemonContext } from './daemon-context.ts';
import {
  FileOfChatSchema,
  HandoffFoldersSchema,
  Sha256Schema,
  withPacked,
  type DescribedFolders,
  type FileHere,
  type HandoffFolders,
} from './handoff-folders.ts';
import { chosenFor, ChosenSchema, collectSecurityStateForSession, toHandoffContextEdits } from './handoff-security.ts';
import { filesOfPart, MovedPartSchema, partsToMove } from './model-conversation.ts';
import { memoryToMove, MovedMemorySchema } from './tool-memory-transfer.ts';
import { keptOfCalls, linesOfSummary, MovedSummarySchema } from './summary-transfer.ts';
import { heldFilePath } from './tool-output-files.ts';

const FORMAT = 'goodvibes-chat';
const VERSION = 1;
const WRITTEN_AT_ONCE = 1024 * 1024;
/** What a line holds of a file. */
const FILE_PIECE_BYTES = 1536 * 1024;
/** The notes about the move itself, which change while it goes on. They stay behind. */
export const MOVE_NOTE = 'handoff_to_';

const ChatSessionSchema = ChosenSchema.extend({
  /** A call could once empty the title of a chat, and such files are read too. */
  session: SessionRecordSchema.extend({ title: z.string().transform((title) => title.trim() || UNNAMED_SESSION) }),
  /** A reply of the session above it has started it. */
  isAgent: z.boolean().optional(),
  /** The highest number that a checkpoint of it has got, also when that one stays behind or is gone. */
  checkpointNumber: z.number().int().min(0).optional(),
  contextEdits: z.array(HandoffContextEditSchema),
  security: HandoffSecurityStateSchema,
  memory: MovedMemorySchema.optional(),
});

const ChatHeadSchema = z.object({
  format: z.literal(FORMAT),
  version: z.literal(VERSION),
  sourceNodeId: z.string().min(1).max(256).optional(),
  /** The chat itself, then its agents, each after the one that started it. */
  sessions: z.array(ChatSessionSchema).min(1),
  folders: HandoffFoldersSchema,
  targetProjectId: z.string().min(1).max(256).optional(),
});
export type ChatHead = z.infer<typeof ChatHeadSchema>;

const ChatEndSchema = z.object({
  kind: z.literal('end'),
  /** The same for the same chat with the same files, however often it is written. */
  id: z.string().min(1).max(256),
  /** The files of the chat. */
  files: z.array(FileOfChatSchema),
  /** They are in these lines. */
  holdsFiles: z.boolean().optional(),
  /** What did not go along, for the person. */
  warnings: z.array(z.string()),
});
export type ChatEnd = z.infer<typeof ChatEndSchema>;

/** `of` is the place of the session in the first line. */
const of = z.number().int().min(0);
/** It is not in the chat any more, but left it for the summary that was said last. */
const isLeft = z.boolean().optional();
export const ChatEntrySchema = z.discriminatedUnion('kind', [
  /** The summaries come before all else of a session, oldest first. */
  z.object({ kind: z.literal('summary'), of, summary: MovedSummarySchema }),
  /** What a tool gave back. It comes before the message with the call. */
  z.object({ kind: z.literal('output'), of, isLeft, turnId: z.string(), callId: z.string(), text: z.string() }),
  z.object({ kind: z.literal('message'), of, isLeft, message: MessageRecordSchema }),
  z.object({
    kind: z.literal('branch'), of, isLeft, id: z.string(), branchId: z.string(), leafMessageId: z.string(), summary: z.string(), createdAt: z.number().int(),
  }),
  z.object({ kind: z.literal('note'), of, isLeft, note: SessionNoteSchema }),
  z.object({ kind: z.literal('queued'), of, queued: QueuedMessageRecordSchema }),
  /** `seq`: its place among those of its turn, when it left the chat. */
  z.object({ kind: z.literal('model'), of, isLeft, seq: z.number().int().min(0).optional(), part: MovedPartSchema }),
  /** The next piece of a file. */
  z.object({ kind: z.literal('file'), sha256: Sha256Schema, dataBase64: z.string() }),
  ChatEndSchema,
]);
export type ChatEntry = z.infer<typeof ChatEntrySchema>;

class LineWriter {
  /** Of what says whether this is the same chat. */
  private readonly hash = createHash('sha256');
  private readonly written = createHash('sha256');
  private writtenBytes = 0;
  private waiting: string[] = [];
  private waitingChars = 0;
  private readonly pace = new Pace();

  constructor(private readonly path: string) {}

  /** `counted` is what of it says whether this is the same chat; nothing when left out. */
  async write(line: unknown, counted?: unknown): Promise<void> {
    const text = `${JSON.stringify(line)}\n`;
    if (counted !== undefined) this.hash.update(counted === line ? text : JSON.stringify(counted));
    this.waiting.push(text);
    this.waitingChars += text.length;
    if (this.waitingChars >= WRITTEN_AT_ONCE) await this.flush();
    if (this.pace.isDue()) await this.pace.rest();
  }

  private async flush(): Promise<void> {
    const bytes = Buffer.from(this.waiting.join(''));
    this.waiting = [];
    this.waitingChars = 0;
    this.written.update(bytes);
    this.writtenBytes += bytes.length;
    await appendFile(this.path, bytes, { mode: 0o600 });
  }

  id(): string {
    return `ho3_${this.hash.digest('hex').slice(0, 26)}`;
  }

  async end(): Promise<FileHere> {
    await this.flush();
    return { sha256: this.written.digest('hex'), sizeBytes: this.writtenBytes, path: this.path };
  }
}

export interface WrittenChat {
  readonly id: string;
  /** The lines. */
  readonly file: FileHere;
  /** What has to go along with the lines. Empty when it is in them. */
  readonly files: readonly FileHere[];
  readonly messageCount: number;
  readonly agentCount: number;
  readonly warnings: readonly string[];
}

export interface ChatToWrite {
  /** The chat first, then its agents, each after the one that started it. */
  readonly sessions: readonly SessionRecord[];
  readonly folders: HandoffFolders;
  /** The history and the files of the repositories. */
  readonly bundles: readonly FileHere[];
  readonly targetProjectId?: string | undefined;
  readonly warnings: readonly string[];
}

/** What the lines say of the folders, once the repositories are packed. `bundles` has the files of each, by its key. */
export const foldersToWrite = (
  described: DescribedFolders,
  packed: ReadonlyMap<string, PackedHandoffRepository>,
  bundles: ReadonlyMap<string, readonly FileHere[]>,
): Pick<ChatToWrite, 'folders' | 'bundles' | 'warnings'> => ({
  folders: withPacked(described, packed, Object.fromEntries([...bundles].map(
    ([key, files]) => [key, { bundles: files.map(({ sha256, sizeBytes }) => ({ sha256, sizeBytes })) }],
  ))),
  bundles: [...bundles.values()].flat(),
  warnings: [...described.warnings, ...[...packed.values()].flatMap(({ warnings }) => warnings)],
});

/** Changes the words of a chat before they are written. */
export interface WordsOfChat {
  readonly head: (head: ChatHead) => ChatHead;
  readonly entry: (entry: ChatEntry) => Promise<ChatEntry>;
}

interface HowWritten {
  /** The files of the chat are in the lines as well. */
  readonly isWhole: boolean;
  /** Without them, the words are as they are here: the model needs them on the other computer too, with the names, addresses and passwords in them. */
  readonly words?: WordsOfChat | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Writes the lines of a chat to `path`, in the place of what is there. */
export async function writeChat(daemon: DaemonContext, chat: ChatToWrite, path: string, how: HowWritten): Promise<WrittenChat> {
  const summaries = (): string => chat.sessions.map(({ id }) => summariesOf(daemon.sink, id).map(({ snapshotId }) => snapshotId).join(' ')).join('\n');
  for (;;) {
    await rm(path, { force: true });
    const before = summaries();
    const written = await writeLines(daemon, chat, path, how);
    // When messages have left it for a summary meanwhile, or come back into it, some of them may be missing in the lines.
    if (summaries() === before) return written;
  }
}

async function writeLines(
  daemon: DaemonContext,
  { sessions, folders, bundles, targetProjectId, warnings }: ChatToWrite,
  path: string,
  { isWhole, words, signal }: HowWritten,
): Promise<WrittenChat> {
  const { sink, dataDir } = daemon;
  const writer = new LineWriter(path);
  const asItIs: ChatHead = {
    format: FORMAT,
    version: VERSION,
    ...(daemon.live.clusterService ? { sourceNodeId: daemon.live.clusterService.group.nodeId } : {}),
    sessions: sessions.map((session): ChatHead['sessions'][number] => ({
      // The same for the same chat, so that the file is the same as well and need not be sent again.
      session: { ...movedRecord(daemon, session), status: 'idle', activeTurnId: null, updatedAt: session.createdAt },
      ...(sink.isAgentSession(session.id) ? { isAgent: true } : {}),
      checkpointNumber: sink.nextCheckpointNumber(session.id) - 1,
      contextEdits: toHandoffContextEdits(daemon.pendingContextEdits.get(session.id)),
      security: collectSecurityStateForSession(daemon, session.id),
      ...chosenFor(daemon, session.id),
      memory: memoryToMove(sink, session.id),
    })),
    folders,
    ...(targetProjectId ? { targetProjectId } : {}),
  };
  const head = words ? words.head(asItIs) : asItIs;
  await writer.write(head, [head.sessions, { ...head.folders, repositories: undefined }, targetProjectId]);

  const files = new Map<string, FileHere>(bundles.map((bundle) => [bundle.sha256, bundle]));
  const gone = new Set<string>();
  const goneWithoutName = new Set<string>();
  const goesAlong = (sessionId: string, sha256: string, name?: string, saidBytes = 0): void => {
    if (files.has(sha256)) return;
    const own = heldFilePath(dataDir, sessionId, sha256);
    const sizeBytes = own === undefined ? undefined : statSync(own, { throwIfNoEntry: false })?.size;
    if (own !== undefined && sizeBytes !== undefined) files.set(sha256, { sha256, sizeBytes, path: own });
    else if (name === undefined) goneWithoutName.add(sha256);
    else gone.add(isGone(name, saidBytes));
  };

  let messageCount = 0;
  for (const [index, { id: sessionId }] of sessions.entries()) {
    const entry = async (written: ChatEntry): Promise<void> => {
      signal?.throwIfAborted();
      if (written.kind === 'note' && written.note.id.startsWith(MOVE_NOTE)) return;
      const attachments = written.kind === 'message' ? written.message.attachments : written.kind === 'queued' ? written.queued.attachments : undefined;
      for (const { storedAs, name, sizeBytes } of attachments ?? []) if (storedAs !== undefined) goesAlong(sessionId, storedAs, name, sizeBytes);
      if (written.kind === 'model') for (const hash of filesOfPart(written.part)) goesAlong(sessionId, hash);
      const moved = written.kind === 'message' ? { ...written, message: withoutWork(written.message) } : written;
      const line = words ? await words.entry(moved) : moved;
      await writer.write(line, line);
    };
    for (const summary of summariesOf(sink, sessionId)) {
      for await (const line of linesOfSummary(sink, summary, index)) await entry(line);
    }
    const turnIds = new Set<string>();
    for (const messageId of sink.messageIds(sessionId)) {
      const message = sink.getMessage(messageId);
      if (!message) continue;
      const { turnId } = message;
      if (turnId !== undefined) {
        turnIds.add(turnId);
        for (const kept of keptOfCalls(message)) {
          for (const { callId, text } of sink.getToolOutputs(sessionId, turnId, [kept])) await entry({ kind: 'output', of: index, turnId, callId, text });
        }
      }
      await entry({ kind: 'message', of: index, message });
      if (index === 0) messageCount += 1;
    }
    for (const { id, branchId, leafMessageId, summary, createdAt } of sink.listBranchSummaries(sessionId)) {
      await entry({ kind: 'branch', of: index, id, branchId, leafMessageId, summary, createdAt });
    }
    for (const note of sink.listNotes(sessionId)) await entry({ kind: 'note', of: index, note });
    // What the program here goes on with by itself stays with it.
    for (const queued of sink.listQueued(sessionId)) if (!queued.ownTurn) await entry({ kind: 'queued', of: index, queued });
    for (const part of partsToMove(sink, sessionId, turnIds)) await entry({ kind: 'model', of: index, part });
  }

  const said = [
    ...warnings,
    ...gone,
    ...(goneWithoutName.size === 0 ? [] : [goneWithoutName.size === 1
      ? 'A picture or PDF the model has seen is not there any more.'
      : `${goneWithoutName.size} pictures or PDFs the model has seen are not there any more.`]),
  ];
  const all = [...files.values()];
  if (isWhole) {
    const needed = all.reduce((sum, { sizeBytes }) => sum + Math.ceil(sizeBytes / 3) * 4, 0);
    const free = freeSpaceIn(dirname(path)) ?? Infinity;
    if (needed > free) throw noRoomFor(head.sessions[0]!.session.title, needed, free);
    for (const { sha256, path: from } of all) await writeFileInto(writer, sha256, from, signal);
  }
  const id = writer.id();
  await writer.write({
    kind: 'end', id, files: all.map(({ sha256, sizeBytes }) => ({ sha256, sizeBytes })), ...(isWhole ? { holdsFiles: true } : {}), warnings: said,
  } satisfies ChatEnd);
  return { id, file: await writer.end(), files: isWhole ? [] : all, messageCount, agentCount: sessions.length - 1, warnings: said };
}

/** How a call ends that a program goes on with here is not told on the other computer. */
function withoutWork(message: MessageRecord): MessageRecord {
  const goesOn = ({ status, detail }: ToolActivitySummary): boolean => status === LEFT_RUNNING.status && detail === LEFT_RUNNING.detail;
  if (!message.tools?.some(goesOn)) return message;
  return { ...message, tools: message.tools.map((call) => (goesOn(call) ? { ...call, detail: WENT_ON.detail } : call)) };
}

/** What is said of a file that did not come along, in the same words on both computers. */
export const isGone = (name: string, sizeBytes: number): string => `"${name}" (${fileSizeText(sizeBytes)}) is not there any more.`;

/** Without the folders of this computer, which are said in `folders`. */
export function movedRecord(daemon: DaemonContext, session: SessionRecord): SessionRecord {
  const { worktreePath: _here, workspaceRoots: _all, ...rest } = session;
  const roots = daemon.sink.listSessionWorkspaces(session.id).map(({ worktreePath: _alsoHere, ...root }) => ({
    ...root,
    path: `[workspace]/${basename(root.path) || root.projectId || 'repo'}`,
  }));
  return { ...rest, ...(roots.length > 0 ? { workspaceRoots: roots } : {}) };
}

async function writeFileInto(writer: LineWriter, sha256: string, from: string, signal: AbortSignal | undefined): Promise<void> {
  let isEmpty = true;
  for await (const piece of createReadStream(from, { highWaterMark: FILE_PIECE_BYTES })) {
    signal?.throwIfAborted();
    isEmpty = false;
    await writer.write({ kind: 'file', sha256, dataBase64: (piece as Buffer).toString('base64') } satisfies ChatEntry);
  }
  if (isEmpty) await writer.write({ kind: 'file', sha256, dataBase64: '' } satisfies ChatEntry);
}

const NOT_WHOLE = 'The chat did not arrive as a whole.';

/** The lines of a file, each as it is written. */
async function* linesOf(path: string): AsyncGenerator<string> {
  let held: Buffer[] = [];
  let bytes = 0;
  let hasRoom = roomForGrowing();
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    let piece = chunk as Buffer;
    for (let end = piece.indexOf(10); end >= 0; end = piece.indexOf(10)) {
      yield Buffer.concat([...held, piece.subarray(0, end)]).toString('utf8');
      held = [];
      bytes = 0;
      hasRoom = roomForGrowing();
      piece = piece.subarray(end + 1);
    }
    if (piece.length === 0) continue;
    held.push(piece);
    bytes += piece.length;
    if (!hasRoom(bytes)) throw new Error('There is not enough memory free here for the longest message of the chat.');
  }
  if (bytes > 0) yield Buffer.concat(held).toString('utf8');
}

/** The last line, looked for from the end. */
async function lastLineOf(path: string): Promise<string> {
  const file = await open(path, 'r');
  try {
    let { size: from } = await file.stat();
    let tail = Buffer.alloc(0);
    while (from > 0) {
      const length = Math.min(from, 256 * 1024);
      const { buffer, bytesRead } = await file.read(Buffer.allocUnsafe(length), 0, length, from - length);
      if (bytesRead < length) throw new Error(NOT_WHOLE);
      tail = Buffer.concat([buffer, tail]);
      from -= length;
      const before = tail.lastIndexOf(10, -2);
      if (before >= 0) return tail.subarray(before + 1).toString('utf8');
    }
    return tail.toString('utf8');
  } finally {
    await file.close();
  }
}

const beginsLikeChat = (start: string): boolean => new RegExp(`^\\s*\\{\\s*"format"\\s*:\\s*"${FORMAT}"`).test(start);

/** Whether a file holds a chat in this form. */
export async function isChatFile(path: string): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(256), 0, 256, 0);
    return beginsLikeChat(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}

export interface ChatToRead {
  /** Without `folders` nothing says where its sessions worked. */
  readonly head: Omit<ChatHead, 'folders'> & Partial<Pick<ChatHead, 'folders'>>;
  readonly end: ChatEnd;
  /** Everything between the first line and the last one. `change` can put something else in the place of a line before it is read. */
  readonly entriesWith: (change: (line: string) => string) => AsyncIterable<ChatEntry>;
}

export async function readChat(path: string): Promise<ChatToRead> {
  const first = await linesOf(path).next();
  const start = first.done ? undefined : await parseLongJson(first.value).catch(() => undefined);
  if (start && typeof start === 'object' && 'format' in start && start.format === FORMAT && 'version' in start && start.version !== VERSION) {
    throw new Error('This chat comes from a newer version of GoodVibes. Update GoodVibes here, then take it in.');
  }
  const head = ChatHeadSchema.safeParse(start);
  if (!head.success) throw new Error('This file holds no chat.');
  const last = ChatEndSchema.safeParse(await parseLongJson(await lastLineOf(path)).catch(() => undefined));
  if (!last.success) throw new Error(NOT_WHOLE);

  const entriesWith = async function* (change: (line: string) => string): AsyncGenerator<ChatEntry> {
    let isFirst = true;
    for await (const line of linesOf(path)) {
      if (isFirst) {
        isFirst = false;
        continue;
      }
      if (line.trim() === '') continue;
      const entry = ChatEntrySchema.safeParse(await parseLongJson(change(line)).catch(() => undefined));
      if (!entry.success || ('of' in entry.data && entry.data.of >= head.data.sessions.length)) throw new Error('The chat is damaged: a line of it can not be read.');
      if (entry.data.kind === 'end') return;
      yield entry.data;
    }
  };
  return { head: head.data, end: last.data, entriesWith };
}
