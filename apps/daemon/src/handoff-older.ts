/**
 * Chats in the form in which GoodVibes 4.4.0 and older send and take them: one piece of JSON that holds everything, of 64 MB
 * at most. What has no room or no place in it is named, for the person at either computer.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  fileSizeText,
  MAX_ATTACHMENT_BYTES,
  MAX_HANDOFF_SUBAGENT_DEPTH,
  MAX_SESSION_NOTES,
  MessageRecordSchema,
  QueuedMessageRecordSchema,
  SessionNoteSchema,
  SessionRecordSchema,
  ThreadHandoffBundleV2Schema,
  type HandoffContextEdit,
  type HandoffSecurityState,
  type MessageRecord,
  type QueuedMessageRecord,
  type SessionNote,
  type SessionRecord,
} from '@goodvibes/contracts';
import { redactExportText, type ExportRedactionContext } from '@goodvibes/redaction';
import { doInSteps, Pace } from '@goodvibes/sandbox';
import { execHardenedGit, packHandoffRepository, type PackedHandoffRepository } from '@goodvibes/vcs-git';
import { ChatEntrySchema, isGone, MOVE_NOTE, movedRecord, type ChatEntry, type ChatToRead } from './chat-file.ts';
import { putOnTheWay } from './chat-on-the-way.ts';
import { cleanMessageInSteps } from './clean-messages.ts';
import type { DaemonContext } from './daemon-context.ts';
import {
  containment,
  describeHandoffFolders,
  foldersSchema,
  handoffTree,
  staysBehind,
  withPacked,
  type DescribedFolders,
  type FileOfChat,
  type HandoffFolders,
} from './handoff-folders.ts';
import { collectSecurityStateForSession, toHandoffContextEdits } from './handoff-security.ts';
import { pageRecordOf } from './mcp-pages.ts';
import { filesOfPart, MovedFilesSchema, MovedPartSchema, partsToMove, type MovedPart } from './model-conversation.ts';
import { heldFilePath, readSeenFile } from './seen-files.ts';

const MAX_BYTES = 64 * 1024 * 1024;
/** What the parts need between them, and what is left for the files of the project at the least. */
const ROOM_BESIDE = 3 * 1024 * 1024;
const MAX_SHOWN_BYTES = 16 * 1024 * 1024;

const bySession = <T extends z.ZodType>(value: T) => z.record(z.string().min(1).max(256), value).optional();

const OlderEnvelopeSchema = z.object({
  bundle: ThreadHandoffBundleV2Schema,
  targetProjectId: z.string().min(1).max(256).optional(),
  folders: foldersSchema(z.object({ sha256: z.string(), bundleBase64: z.string() })).optional(),
  /** What tool calls gave back, by the session they were made in. */
  toolOutputs: bySession(z.array(z.object({ turnId: z.string(), callId: z.string(), text: z.string() }))),
  /** Text shown between messages. */
  notes: bySession(z.array(SessionNoteSchema).max(MAX_SESSION_NOTES)),
  /** What the model of GoodVibes' own agent was given. */
  modelMessages: bySession(z.array(MovedPartSchema)),
  modelFiles: MovedFilesSchema.optional(),
  warnings: z.array(z.string()).optional(),
});
type OlderEnvelope = z.infer<typeof OlderEnvelopeSchema>;

interface OlderNode {
  readonly session: SessionRecord;
  readonly messages: readonly MessageRecord[];
  readonly contextEdits: readonly HandoffContextEdit[];
  readonly queued: readonly QueuedMessageRecord[];
  readonly security: HandoffSecurityState;
  readonly subagents: readonly OlderNode[];
}

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** An older GoodVibes knows files only inside of their message. Those that are not in `contents` are left out. */
function withFilesInside(node: OlderNode, contents: ReadonlyMap<string, string>): OlderNode {
  const inside = <T extends Pick<MessageRecord, 'attachments'>>(message: T): T => (message.attachments
    ? {
        ...message,
        attachments: message.attachments.flatMap(({ storedAs, ...file }) => {
          if (storedAs === undefined) return [file];
          const dataBase64 = contents.get(storedAs);
          return dataBase64 === undefined ? [] : [{ ...file, dataBase64 }];
        }),
      }
    : message);
  return {
    ...node,
    messages: node.messages.map(inside),
    queued: node.queued.map(inside),
    subagents: node.subagents.map((child) => withFilesInside(child, contents)),
  };
}

// --- To an older GoodVibes --------------------------------------------------------------------------------

export interface OlderChat {
  readonly id: string;
  readonly body: string;
  readonly messageCount: number;
  readonly agentCount: number;
  /** Whether the files in the folder of the chat go along. */
  readonly filesWent: boolean;
  /** What does not go along. */
  readonly warnings: readonly string[];
}

export async function chatForOlder(
  daemon: DaemonContext,
  { sessionId, targetProjectId, includeGit, signal }: {
    readonly sessionId: string;
    readonly targetProjectId?: string | undefined;
    readonly includeGit: boolean;
    readonly signal?: AbortSignal | undefined;
  },
  ctx: ExportRedactionContext,
): Promise<OlderChat> {
  const { sink, dataDir } = daemon;
  const clean = (text: string): string => redactExportText(text, ctx);
  const all = sink.listSessions();
  const sessions = handoffTree(all, sessionId, MAX_HANDOFF_SUBAGENT_DEPTH);
  const [root] = sessions;
  if (!root) throw new Error(`Session not found: ${sessionId}`);

  const hash = createHash('sha256');
  let left = MAX_BYTES - ROOM_BESIDE;
  const take = (bytes: number, most = left): boolean => {
    if (bytes > Math.min(left, most)) return false;
    left -= bytes;
    return true;
  };
  const pace = new Pace();
  const goOn = async (): Promise<void> => {
    signal?.throwIfAborted();
    if (pace.isDue()) await pace.rest();
  };

  const nodes = new Map<string, OlderNode & { readonly subagents: OlderNode[] }>();
  const messagesOf = new Map<string, readonly MessageRecord[]>();
  /** Files that came in pieces, by their hashes. `times` says how many messages they are in. */
  const attached = new Map<string, { readonly sessionId: string; readonly name: string; readonly sizeBytes: number; times: number }>();
  /** What the model has seen, with the session that has it. */
  const seenIn = new Map<string, string>();
  let otherBranches = 0;
  for (const session of sessions) {
    const written = sink.listMessages(session.id);
    messagesOf.set(session.id, written);
    otherBranches += sink.messageIds(session.id).length - written.length;
    // What the program here goes on with by itself stays with it.
    const waiting = sink.listQueued(session.id).filter((q) => !q.ownTurn);
    for (const { storedAs, name, sizeBytes } of [...written, ...waiting].flatMap((m) => m.attachments ?? [])) {
      if (storedAs === undefined) continue;
      const known = attached.get(storedAs);
      if (known) known.times += 1;
      else attached.set(storedAs, { sessionId: session.id, name, sizeBytes, times: 1 });
    }
    const messages: MessageRecord[] = [];
    for (const message of written) {
      const cleaned = await doInSteps(cleanMessageInSteps(message, ctx));
      if (!take(bytesOf(cleaned) + 1)) {
        throw new Error('This chat is too long for GoodVibes on the other computer, which is older and takes 64 MB at most. Update it there, then move the chat again.');
      }
      messages.push(cleaned);
      await goOn();
    }
    const node = {
      session: movedRecord(daemon, session, ctx),
      messages,
      contextEdits: toHandoffContextEdits(daemon.pendingContextEdits.get(session.id), ctx),
      queued: waiting.map((q) => ({ ...q, content: clean(q.content) })),
      security: collectSecurityStateForSession(daemon, session.id),
      subagents: [],
    };
    left -= bytesOf({ ...node, messages: [] });
    hash.update(JSON.stringify({ ...node, session: { ...node.session, status: undefined, updatedAt: undefined } }));
    nodes.set(session.id, node);
    if (session !== root) nodes.get(session.parentSessionId!)!.subagents.push(node);
  }

  const behind: string[] = [];
  const deeper = handoffTree(all, sessionId).length - sessions.length;
  if (deeper > 0) behind.push(`${deeper} ${deeper === 1 ? 'agent' : 'agents'} that other agents have started`);
  if (otherBranches > 0) behind.push(`${otherBranches} ${otherBranches === 1 ? 'message' : 'messages'} of other branches`);

  const shownFrom = left;
  const fitsShown = (bytes: number): boolean => take(bytes, Math.min(MAX_SHOWN_BYTES, shownFrom / 2) - (shownFrom - left));
  const notes: NonNullable<OlderEnvelope['notes']> = {};
  const toolOutputs: NonNullable<OlderEnvelope['toolOutputs']> = {};
  let notesLeft = 0;
  let outputsLeft = 0;
  for (const { id } of sessions) {
    const keptNotes: SessionNote[] = [];
    for (const note of sink.listNotes(id).filter((one) => !one.id.startsWith(MOVE_NOTE)).reverse()) {
      const kept = { ...note, text: clean(note.text) };
      if (fitsShown(bytesOf(kept) + 1)) keptNotes.unshift(kept);
      else notesLeft += 1;
    }
    if (keptNotes.length > 0) notes[id] = keptNotes;
    const outputs: { turnId: string; callId: string; text: string }[] = [];
    for (const { turnId, tools } of [...messagesOf.get(id)!].reverse()) {
      if (turnId === undefined) continue;
      for (const { callId, output, page } of tools ?? []) {
        for (const kept of sink.getToolOutputs(id, turnId, [...(output ? [callId] : []), ...(page ? [pageRecordOf(callId)] : [])])) {
          const one = { turnId, callId: kept.callId, text: clean(kept.text) };
          if (fitsShown(bytesOf(one) + 1)) outputs.push(one);
          else outputsLeft += 1;
        }
        await goOn();
      }
    }
    if (outputs.length > 0) toolOutputs[id] = outputs;
  }
  if (notesLeft > 0) behind.push(`${notesLeft} ${notesLeft === 1 ? 'note' : 'notes'} between the messages`);
  if (outputsLeft > 0) behind.push(`what ${outputsLeft} ${outputsLeft === 1 ? 'tool call' : 'tool calls'} gave back`);

  const modelMessages: NonNullable<OlderEnvelope['modelMessages']> = {};
  const roomForModel = left / 2;
  let modelBytes = 0;
  readParts: for (const { id } of sessions) {
    const turnIds = new Set(messagesOf.get(id)!.map((m) => m.turnId));
    const moved: MovedPart[] = [];
    for (const part of partsToMove(sink, id, turnIds, clean)) {
      modelBytes += bytesOf(part) + 1;
      if (modelBytes > roomForModel) break readParts;
      moved.push(part);
      for (const seen of filesOfPart(part)) if (!seenIn.has(seen)) seenIn.set(seen, id);
      await goOn();
    }
    if (moved.length > 0) modelMessages[id] = moved;
  }
  const hasModel = take(modelBytes, roomForModel);
  if (!hasModel) behind.push('what the model was given besides the messages');

  const described = await describeHandoffFolders(daemon, sessions, { includeGit, cleanText: clean });
  const { folders, packed, bytes: gitBytes } = await packForOlder(daemon, described, { maxBytes: Math.floor(left * 3 / 4), at: root.createdAt });
  left -= gitBytes;
  const warnings = [...new Set([...described.warnings, ...[...packed.values()].flatMap((one) => one.warnings)])];
  const contents = [...packed.values()].flatMap(({ worktrees }) => worktrees.map(({ id, contentKey }) => `${id} ${contentKey}`)).sort();
  hash.update(JSON.stringify([folders.projects, folders.sessions, contents, targetProjectId ?? '']));

  const sizeOf = (holder: string, sha256: string): number | undefined => {
    const path = heldFilePath(dataDir, holder, sha256);
    return path === undefined ? undefined : statSync(path, { throwIfNoEntry: false })?.size;
  };
  const contentOf = (holder: string, sha256: string, sizeBytes: number, times = 1): string | undefined =>
    (take(times * (Math.ceil(sizeBytes / 3) * 4 + 100)) ? readSeenFile(dataDir, holder, sha256) : undefined);

  const inMessages = new Map<string, string>();
  for (const [sha256, { sessionId: holder, name, sizeBytes: said, times }] of attached) {
    const sizeBytes = sizeOf(holder, sha256);
    const content = sizeBytes === undefined || sizeBytes > MAX_ATTACHMENT_BYTES ? undefined : contentOf(holder, sha256, sizeBytes, times);
    if (content !== undefined) inMessages.set(sha256, content);
    else if (sizeBytes === undefined) warnings.push(isGone(name, said));
    else behind.push(`"${name}" (${fileSizeText(sizeBytes)})`);
    await goOn();
  }
  const modelFiles: NonNullable<OlderEnvelope['modelFiles']> = {};
  let seenLeft = 0;
  for (const [sha256, holder] of hasModel ? seenIn : []) {
    const sizeBytes = sizeOf(holder, sha256);
    if (sizeBytes === undefined) continue;
    const content = contentOf(holder, sha256, sizeBytes);
    if (content === undefined) seenLeft += 1;
    else modelFiles[sha256] = content;
    await goOn();
  }
  if (seenLeft > 0) behind.push(`${seenLeft} ${seenLeft === 1 ? 'picture or PDF' : 'pictures or PDFs'} the model has seen`);
  if (behind.length > 0) {
    warnings.push(`One of the two computers has an older GoodVibes, which moves at most 64 MB of a chat, and no file of more than 16 MB. This stayed behind: ${behind.join(', ')}. With the same version on both, all of it goes along.`);
  }

  const id = `ho2_${hash.digest('hex').slice(0, 26)}`;
  const own = folders.worktrees[folders.sessions[sessionId]!.place.worktree ?? ''];
  const envelope = {
    bundle: {
      version: 2 as const,
      handoffId: id,
      ...(daemon.live.clusterService ? { sourceNodeId: daemon.live.clusterService.group.nodeId } : {}),
      ...withFilesInside(nodes.get(sessionId)!, inMessages),
      ...(own ? {
        git: {
          baseSha: own.filesSha,
          headSha: own.filesSha,
          branchName: 'HEAD',
          bundleSha256: folders.repositories[own.repository]!.sha256,
          bundleByteLength: 0,
          checkpoints: [],
          untrackedFiles: [],
        },
      } : {}),
      exportedAt: daemon.clockNow(),
    },
    ...(targetProjectId ? { targetProjectId } : {}),
    folders,
    ...(Object.keys(toolOutputs).length > 0 ? { toolOutputs } : {}),
    ...(Object.keys(notes).length > 0 ? { notes } : {}),
    ...(hasModel && Object.keys(modelMessages).length > 0 ? { modelMessages } : {}),
    ...(Object.keys(modelFiles).length > 0 ? { modelFiles } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
  return {
    id,
    body: JSON.stringify(envelope),
    messageCount: messagesOf.get(sessionId)!.length,
    agentCount: sessions.length - 1,
    filesWent: own !== undefined,
    warnings,
  };
}

type OlderFolders = NonNullable<OlderEnvelope['folders']>;

async function packForOlder(
  daemon: DaemonContext,
  described: DescribedFolders,
  { maxBytes, at }: { readonly maxBytes: number; readonly at: number },
): Promise<{ readonly folders: OlderFolders; readonly packed: ReadonlyMap<string, PackedHandoffRepository>; readonly bytes: number }> {
  const c = containment(daemon);
  const sized: { readonly repository: DescribedFolders['repositories'][number]; readonly kilobytes: number }[] = [];
  for (const repository of described.repositories) {
    const counted = (await execHardenedGit(repository.worktrees[0]!.worktree, ['count-objects', '-v'], c)).stdout;
    sized.push({ repository, kilobytes: [...counted.matchAll(/^size(?:-pack)?: (\d+)$/gm)].reduce((sum, match) => sum + Number(match[1]), 0) });
  }
  const packed = new Map<string, PackedHandoffRepository>();
  const sent: OlderFolders['repositories'] = {};
  let left = maxBytes;
  let bytes = 0;
  const tmpDir = join(daemon.dataDir, 'tmp');
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  // The small ones first, so that a long history shortens only itself.
  for (const { repository: { key, worktrees } } of sized.sort((a, b) => a.kilobytes - b.kilobytes)) {
    const outFile = join(tmpDir, `handoff-export-${randomUUID()}.bundle`);
    try {
      const one = await packHandoffRepository(worktrees, { ...c, outFile, maxBytes: left, leaveOut: staysBehind(daemon), at });
      const bundleBase64 = one.bundleSha256 === undefined ? '' : readFileSync(outFile).toString('base64');
      packed.set(key, one);
      sent[key] = { sha256: one.bundleSha256 ?? '', bundleBase64 };
      left -= one.bundleByteLength;
      bytes += bundleBase64.length;
    } finally {
      rmSync(outFile, { force: true });
    }
  }
  return { folders: withPacked(described, packed, sent), packed, bytes };
}

// --- From an older GoodVibes, or from a chat that was exported as JSON -------------------------------------

/** What the app writes as "JSON" when a chat is exported: its messages, without files and outputs of tools. */
const ExportedChatSchema = z.object({
  session: SessionRecordSchema,
  messages: z.array(MessageRecordSchema),
  queued: z.array(QueuedMessageRecordSchema).optional(),
  notes: z.array(SessionNoteSchema).optional(),
});

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

function chatIn<T extends z.ZodType>(schema: T, sent: unknown): z.infer<T> {
  const { data, error } = schema.safeParse(sent);
  const [wrong] = error?.issues ?? [];
  if (wrong) throw new Error(`This chat can't be read: ${wrong.path.join('.')}: ${wrong.message}`);
  return data as z.infer<T>;
}

/** Its files are put with those on the way, so that it is taken in like any other. */
export async function chatFromOlder(dataDir: string, sent: unknown): Promise<ChatToRead> {
  if (!isObject(sent) || !['bundle', 'version', 'session'].some((name) => name in sent)) throw new Error('This file holds no chat.');
  if ('session' in sent && 'messages' in sent && !('version' in sent)) return exportedChat(sent);
  const envelope = chatIn(OlderEnvelopeSchema, 'bundle' in sent ? sent : { bundle: sent });
  const { bundle, targetProjectId, folders: sentFolders, warnings = [] } = envelope;
  if (bundle.git && !sentFolders) {
    throw new Error('GoodVibes on the computer the session comes from is too old to send files along. Update it there, then send the session again.');
  }
  const files: FileOfChat[] = [];
  let folders: HandoffFolders | undefined;
  if (sentFolders) {
    const repositories: HandoffFolders['repositories'] = {};
    for (const [key, { sha256, bundleBase64 }] of Object.entries(sentFolders.repositories)) {
      const file = await putOnTheWay(dataDir, bundleBase64);
      if (file.sha256 !== sha256.toLowerCase()) throw new Error(`Bundle SHA-256 mismatch (expected ${sha256 || '<empty>'}, got ${file.sha256})`);
      files.push(file);
      repositories[key] = { bundles: [file] };
    }
    folders = { ...sentFolders, repositories };
  }
  for (const [sha256, dataBase64] of Object.entries(envelope.modelFiles ?? {})) {
    const file = await putOnTheWay(dataDir, dataBase64);
    if (file.sha256 === sha256) files.push(file);
  }

  const walk = (node: OlderNode, parentSessionId?: string): { readonly node: OlderNode; readonly parentSessionId?: string | undefined }[] =>
    [{ node, parentSessionId }, ...node.subagents.flatMap((child) => walk(child, node.session.id))];
  const nodes = walk(bundle);
  const started = new Set(nodes.flatMap(({ node }) => node.messages.flatMap((m) => (m.parts ?? []).flatMap((part) =>
    (part.kind === 'agent' ? [part.sessionId] : part.kind === 'workflow' ? part.run.steps.flatMap((step) => step.sessionId ?? []) : [])))));
  return {
    head: {
      format: 'goodvibes-chat',
      version: 1,
      ...(bundle.sourceNodeId ? { sourceNodeId: bundle.sourceNodeId } : {}),
      sessions: nodes.map(({ node: { session: { parentSessionId: _said, activeLeafId: _one, ...session }, contextEdits, security }, parentSessionId }) => ({
        session: { ...session, ...(parentSessionId ? { parentSessionId } : {}) },
        ...(started.has(session.id) ? { isAgent: true } : {}),
        contextEdits: [...contextEdits],
        security,
      })),
      ...(folders ? { folders } : {}),
      ...(targetProjectId ? { targetProjectId } : {}),
    },
    end: { kind: 'end', id: bundle.handoffId, files, warnings },
    entriesWith: (change) => changedEntries(nodes.flatMap(({ node: { session: { id }, messages, queued } }, of) => [
      ...(envelope.toolOutputs?.[id] ?? []).map((output) => ({ kind: 'output' as const, of, ...output })),
      ...messagesOnly(messages, of),
      ...(envelope.notes?.[id] ?? []).map((note) => ({ kind: 'note' as const, of, note })),
      ...queued.map((item) => ({ kind: 'queued' as const, of, queued: item })),
      ...(envelope.modelMessages?.[id] ?? []).map((part) => ({ kind: 'model' as const, of, part })),
    ]), change),
  };
}

function exportedChat(sent: Record<string, unknown>): ChatToRead {
  const { session: { parentSessionId: _above, activeLeafId: _one, ...session }, messages, queued = [], notes = [] } = chatIn(ExportedChatSchema, sent);
  const id = `ho2_${createHash('sha256').update(JSON.stringify([session.id, messages.map((m) => [m.id, m.content]), queued, notes])).digest('hex').slice(0, 26)}`;
  return {
    head: {
      format: 'goodvibes-chat',
      version: 1,
      sessions: [{
        session,
        contextEdits: [],
        // The file doesn't say what the model has read, so it counts as text from outside.
        security: { exposure: [{ surface: 'mcp', origin: 'exported chat', at: session.updatedAt }], tainted: true, taintIncomplete: true, turnInputParty: { party: 'owner' } },
      }],
    },
    end: { kind: 'end', id, files: [], warnings: [] },
    entriesWith: (change) => changedEntries([
      ...messagesOnly(messages, 0),
      ...notes.map((note) => ({ kind: 'note' as const, of: 0, note })),
      ...queued.map((item) => ({ kind: 'queued' as const, of: 0, queued: item })),
    ], change),
  };
}

/** Only the messages of one branch are there, so nothing says which one comes after which other. */
const messagesOnly = (messages: readonly MessageRecord[], of: number): ChatEntry[] =>
  messages.map(({ parentId: _before, branchId: _branch, ...message }) => ({ kind: 'message', of, message }));

async function* changedEntries(entries: readonly ChatEntry[], change: (line: string) => string): AsyncGenerator<ChatEntry> {
  const pace = new Pace();
  for (const entry of entries) {
    const line = JSON.stringify(entry);
    const changed = change(line);
    yield changed === line ? entry : ChatEntrySchema.parse(JSON.parse(changed));
    if (pace.isDue()) await pace.rest();
  }
}
