/**
 * Takes in a chat from another computer, with its agents, files, history and folders. Its messages are stored one after
 * the other while other work goes on; nobody sees them before all of it is here. Then the chat is there at once, or
 * nothing of it is.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import {
  boundToolOutput,
  endedInCopy,
  firstChars,
  MAX_SESSION_NOTE_CHARS,
  RefusedError,
  type AttachmentRecord,
  type MessagePart,
  type MessageRecord,
  type RpcCall,
  type SessionEvent,
  type SessionRecord,
} from '@goodvibes/contracts';
import { BEFORE_FIRST_MESSAGE } from '@goodvibes/kernel';
import { hasRoomForText, LONGEST_TEXT, parseLongJson, shareSessionFolder } from '@goodvibes/sandbox';
import { newCheckpointId, setCommitNames } from '@goodvibes/vcs-git';
import { removeGivenUpFiles } from './file-upload-chunks.ts';
import { copyForCommands, copyNameOf, removeAttachmentFiles } from './attachment-files.ts';
import { deleteSessionCeiling, shouldStripHostPathsForPrincipal, type AuthPrincipal } from './auth-principals.ts';
import { isChatFile, isGone, readChat, type ChatEntry, type ChatToRead } from './chat-file.ts';
import { addOnTheWay, dropOnTheWay, giveToSession, pathOnTheWay, removeGivenUpChats } from './chat-transfer-files.ts';
import type { DaemonContext } from './daemon-context.ts';
import { arriveHandoffFolders, containment, dropCutOffArrivals, type ArrivedHandoffFolders, type ArrivedPlace } from './handoff-folders.ts';
import { chatFromOlder } from './handoff-legacy-format.ts';
import { applyArrivedSecurity, choose, fromHandoffContextEdits } from './handoff-security.ts';
import { isPageRecord } from './mcp-pages.ts';
import { filesOfPart, keepMovedPart, type MovedPart } from './model-conversation.ts';
import { keepMovedMemory } from './tool-memory-transfer.ts';
import { ArrivingSummary } from './summary-transfer.ts';
import { moveCopyPaths, removeWorkingCopies } from './working-copies.ts';

/** Sessions that arrived, by the hand-over that brought them, so that one sent twice is there once. */
const ARRIVED_KEY = 'handoff.arrived';
const MAX_ARRIVED = 200;
/** Sessions whose messages are being stored. When the service ends in between, the next start takes them away. */
const STORING_KEY = 'handoff.storing';
const STORED_AT_ONCE = 1024 * 1024;

export interface HandoffCommitResult {
  readonly ok: true;
  readonly handoffId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly importedMessages: number;
  readonly importedSubagents: number;
  readonly importedCheckpoints: number;
  readonly quarantineBranch?: string | undefined;
  readonly quarantineWorktreePath?: string | undefined;
  readonly subagentSessionIds: readonly string[];
  readonly warnings?: readonly string[] | undefined;
}

interface Arrived extends HandoffCommitResult {
  /** The file it came in, for a sender that didn't get the answer. */
  readonly file?: string | undefined;
}

export interface ArrivalOptions {
  readonly caller: AuthPrincipal | undefined;
  /** The project it goes to, when the chat itself doesn't say so. */
  readonly targetProjectId?: string | undefined;
  /** Lets the person stop it. */
  readonly call?: RpcCall | undefined;
}

export interface ChatArrivals {
  /** Takes in the chat that is in a file on the way, in any of its forms. */
  readonly takeInFile: (sha256: string, opts: ArrivalOptions) => Promise<HandoffCommitResult>;
  /** The same for a chat from GoodVibes 4.4.0 or older, or one that was exported as JSON. */
  readonly takeInOlder: (sent: unknown, opts: ArrivalOptions) => Promise<HandoffCommitResult>;
  /** Removes what came of chats and files whose rest has not come for long. */
  readonly removeGivenUp: () => Promise<void>;
}

/** Parts that arrived, naming only sessions that arrived with them: any other id could be one of this host's own. */
function linkParts(parts: readonly MessagePart[], sessionIds: ReadonlyMap<string, string>): MessagePart[] {
  return parts.flatMap((p): MessagePart[] => {
    if (p.kind === 'agent') {
      const sessionId = sessionIds.get(p.sessionId);
      return sessionId ? [{ kind: 'agent', sessionId }] : [];
    }
    if (p.kind !== 'workflow') return [p];
    const steps = p.run.steps.map(({ sessionId: sentId, ...step }) => {
      const sessionId = sentId ? sessionIds.get(sentId) : undefined;
      return sessionId ? { ...step, sessionId } : step;
    });
    return [{ kind: 'workflow', run: { ...p.run, runId: `ho3_${randomUUID()}`, steps } }];
  });
}

const callKey = (turnId: string, callId: string): string => `${turnId}\0${callId}`;

/** One of the sessions of a chat that arrives. */
class ArrivingSession {
  readonly id: string = randomUUID();
  /** By the ids they had. */
  readonly messageIds = new Map<string, string>();
  /** What came of the tools whose message is still to come. */
  readonly outputs = new Set<string>();
  /** The files it needs, with what is known of them. */
  readonly files = new Map<string, Pick<AttachmentRecord, 'name' | 'sizeBytes'> | undefined>();
  /** The attached files by the beginning of their hashes, and the message each of them is in. */
  readonly attached = new Map<string, { readonly name: string; readonly messageId: string }>();
  /** Those whose copies the model was told of. */
  readonly copies = new Set<string>();
  readonly queued: SessionEvent[] = [];
  /** Oldest first. */
  readonly summaries: ArrivingSummary[] = [];

  constructor(
    readonly sent: ChatToRead['head']['sessions'][number],
    /** 0 for the chat itself. */
    readonly depth: number,
    readonly parentId: string | undefined,
    readonly place: ArrivedPlace,
  ) {}

  /** The same whenever it is asked for. */
  messageId(sentId: string): string {
    return `ho3_${createHash('sha256').update(`${this.id}\n${sentId}`).digest('hex').slice(0, 26)}`;
  }

  /** What the model has from a summary names it. */
  withSummaryHere(part: MovedPart): MovedPart {
    const { summaryId } = part;
    return summaryId === undefined ? part : { ...part, summaryId: this.summaries.find(({ sent }) => sent.id === summaryId)?.id ?? summaryId };
  }

  message(sent: MessageRecord, sessionIds: ReadonlyMap<string, string>, now: number): MessageRecord {
    const { id: sentId, role, content, tools, parts, deliveryState, parentId: sentParent, thinking, ...rest } = { ...sent, ...endedInCopy(sent, now) };
    const id = this.messageId(sentId);
    this.messageIds.set(sentId, id);
    for (const file of rest.attachments ?? []) {
      if (file.storedAs !== undefined) this.files.set(file.storedAs, file);
      const copy = copyNameOf(file);
      if (copy) this.attached.set(copy.hash, { name: copy.name, messageId: id });
    }
    return {
      ...rest,
      id,
      sessionId: this.id,
      ...(sentParent !== undefined ? { parentId: this.messageId(sentParent) } : {}),
      // The model gets a summary as a message of the user's here too, not as an instruction.
      role: role === 'assistant' ? 'assistant' : rest.isSummary ? 'system' : 'user',
      content: role === 'system' && !rest.isSummary ? `[Transferred system note] ${content}` : content,
      ...(thinking ? { thinking } : {}),
      deliveryState: deliveryState === 'failed' || deliveryState === 'cancelled' ? deliveryState : 'sent',
      ...(tools ? {
        tools: tools.map(({ output, ...call }) => ({
          ...call,
          ...(output && rest.turnId !== undefined && this.outputs.delete(callKey(rest.turnId, call.callId)) ? { output } : {}),
        })),
      } : {}),
      ...(role === 'assistant' && parts ? { parts: linkParts(parts, sessionIds) } : {}),
    };
  }

  record(now: number, attached: SessionRecord['workspaceRoots']): SessionRecord {
    const { session: { title, pinned, archived, driverId, model, options, lastUsage, createdAt, activeLeafId: sentLeaf } } = this.sent;
    const activeLeafId = sentLeaf === undefined || sentLeaf === BEFORE_FIRST_MESSAGE ? sentLeaf : this.messageIds.get(sentLeaf);
    const { projectId, worktreePath, branchName } = this.place;
    return {
      id: this.id,
      projectId: projectId!,
      ...(this.parentId ? { parentSessionId: this.parentId } : {}),
      title,
      ...(pinned ? { pinned } : {}),
      ...(archived ? { archived } : {}),
      driverId,
      ...(model ? { model } : {}),
      ...(options ? { options } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(branchName ? { branchName } : {}),
      ...(attached?.length ? { workspaceRoots: attached } : {}),
      ...(activeLeafId ? { activeLeafId } : {}),
      status: 'idle',
      activeTurnId: null,
      ...(lastUsage ? { lastUsage } : {}),
      createdAt,
      updatedAt: now,
    };
  }
}

export function createChatArrivals(daemon: DaemonContext): ChatArrivals {
  const { sink, dataDir } = daemon;

  const setStoring = (change: (sessionIds: readonly string[]) => readonly string[]): void => {
    const storing = change(sink.getSetting<readonly string[]>(STORING_KEY, []));
    if (storing.length > 0) sink.setSetting(STORING_KEY, storing);
    else sink.deleteSetting(STORING_KEY);
  };
  /** Takes away what was stored for sessions that did not arrive. */
  const clear = async (sessionIds: readonly string[]): Promise<void> => {
    for (const id of sessionIds) {
      await sink.clearImport(id);
      await removeAttachmentFiles(dataDir, id);
      await removeWorkingCopies(dataDir, id);
    }
    setStoring((all) => all.filter((id) => !sessionIds.includes(id)));
  };

  void dropCutOffArrivals(daemon);
  // What can't be cleared now is tried again at the next start.
  void clear(sink.getSetting<readonly string[]>(STORING_KEY, []).filter((id) => !sink.getSession(id))).catch(() => {});

  /** What a chat became here before, unless it was deleted since. */
  const arrivedBefore = (is: (arrived: Arrived) => boolean): HandoffCommitResult | undefined => {
    const known = sink.getSetting<readonly Arrived[]>(ARRIVED_KEY, []).findLast(is);
    if (!known || !sink.getSession(known.sessionId)) return undefined;
    const { file: _file, ...result } = known;
    return result;
  };

  const arriving = new Map<string, Promise<HandoffCommitResult>>();
  /**
   * One whose answer got lost is sent again: it joins the first one, or gets the same answer. A file that a person takes in
   * once more gives another chat.
   */
  const once = (chat: ChatToRead, file: string | undefined, opts: ArrivalOptions): Promise<HandoffCommitResult> => {
    const { id, files, holdsFiles } = chat.end;
    const pending = arriving.get(id);
    if (pending) return pending;
    const known = holdsFiles ? undefined : arrivedBefore(({ handoffId }) => handoffId === id);
    const arrival = (known ? Promise.resolve(known) : takeIn(chat, file, opts))
      .then(async (result) => {
        await dropOnTheWay(dataDir, [...files.map(({ sha256 }) => sha256), ...(file ? [file] : [])]).catch(() => {});
        return result;
      })
      .finally(() => arriving.delete(id));
    arriving.set(id, arrival);
    return arrival;
  };

  /** Takes the files of a chat out of its lines. */
  const unpackFiles = async ({ end, entriesWith }: ChatToRead): Promise<void> => {
    const sizes = new Map(end.files.map(({ sha256, sizeBytes }) => [sha256, sizeBytes]));
    const received = new Map<string, number>();
    for await (const entry of entriesWith((line) => line)) {
      const sizeBytes = entry.kind === 'file' ? sizes.get(entry.sha256) : undefined;
      if (entry.kind !== 'file' || sizeBytes === undefined) continue;
      const { sha256, dataBase64 } = entry;
      const offset = received.get(sha256) ?? 0;
      await addOnTheWay(dataDir, { file: sha256, sizeBytes, offset, dataBase64 });
      received.set(sha256, offset + Buffer.byteLength(dataBase64, 'base64'));
    }
  };

  const takeIn = async (
    chat: ChatToRead,
    file: string | undefined,
    { caller, targetProjectId = chat.head.targetProjectId, call }: ArrivalOptions,
  ): Promise<HandoffCommitResult> => {
    const signal = call?.signal;
    const goOn = (): void => {
      if (daemon.live.daemonStopped || sink.isClosed()) throw new Error('GoodVibes is stopping there.');
      signal?.throwIfAborted();
    };
    const { head, end, entriesWith } = chat;
    for (const { session } of head.sessions) daemon.assertDriverAllowedByManagedPolicy(session.driverId);
    const isHere = ({ sha256 }: { readonly sha256: string }): boolean => pathOnTheWay(dataDir, sha256) !== undefined;
    if (end.holdsFiles && !end.files.every(isHere)) await unpackFiles(chat);
    const missing = end.files.filter((one) => !isHere(one)).length;
    if (missing > 0) throw new RefusedError('CHAT_FILES_MISSING', `${missing} of the ${end.files.length} files of the chat did not arrive.`);

    const now = daemon.clockNow();
    const warnings = new Set<string>();
    const isFromFile = end.holdsFiles === true;
    const rootSent = head.sessions[0]!.session;
    let folders: ArrivedHandoffFolders | undefined;
    let placeOf: (sentId: string) => ArrivedPlace;
    if (head.folders) {
      const sent = head.folders;
      folders = await arriveHandoffFolders(daemon, sent, {
        handoffId: end.id,
        rootSessionId: rootSent.id,
        rootProject: targetProjectId ? daemon.resolveTargetProject(targetProjectId, 'receive a session') : undefined,
        caller,
        fileOf: (sha256) => {
          const path = pathOnTheWay(dataDir, sha256);
          if (path === undefined) throw new Error('The files of the chat did not arrive as a whole.');
          return path;
        },
        isFromFile,
        signal,
      });
      for (const warning of folders.warnings) warnings.add(warning);
      const { at } = folders;
      placeOf = (sentId) => {
        const place = sent.sessions[sentId]?.place;
        const here = place && (at(place) ?? at({ ...place, inside: '' }));
        if (!here) throw new Error('The chat did not arrive as a whole.');
        return here;
      };
    } else {
      // Nothing says which folders it worked in.
      const project = daemon.resolveTargetProject(targetProjectId, 'receive a session');
      placeOf = () => ({ projectId: project.id, path: project.path, repoRoot: null });
    }

    const sessions: ArrivingSession[] = [];
    const bySentId = new Map<string, ArrivingSession>();
    const isThere = (): boolean => sink.getSession(sessions[0]!.id) !== undefined;
    try {
      for (const sent of head.sessions) {
        const { id, parentSessionId } = sent.session;
        const parent = sessions.length > 0 && parentSessionId !== undefined ? bySentId.get(parentSessionId) : undefined;
        if (bySentId.has(id) || (sessions.length > 0 && !parent)) throw new Error('The chat did not arrive as a whole.');
        const session = new ArrivingSession(sent, parent ? parent.depth + 1 : 0, parent?.id, placeOf(id));
        sessions.push(session);
        bySentId.set(id, session);
      }
      const tellHookWarnings: (() => void)[] = [];
      for (const { id, place: { projectId, path }, sent: { session: { title, driverId, model } } } of sessions) {
        const tell = await daemon.runPreSessionHooks({ projectId: projectId!, title, cwd: path, driverId, ...(model ? { model } : {}), source: 'handoff-v2' });
        tellHookWarnings.push(() => tell(id));
      }

      const ids = sessions.map(({ id }) => id);
      setStoring((all) => [...all, ...ids]);
      const messages = await store(sessions, bySentId, entriesWith, now, goOn);
      for (const { name, sizeBytes } of (await Promise.all(sessions.map(giveFiles))).flat()) {
        // The other computer has told why most of them stay there.
        if (!end.warnings.some((warning) => warning.includes(`"${name}"`))) warnings.add(isGone(name, sizeBytes));
      }
      goOn();

      const checkpoints = sessions.flatMap((session) =>
        (head.folders?.sessions[session.sent.session.id]?.checkpoints ?? []).flatMap(({ place, messageId: sentMessageId, keptByHand, ...checkpoint }) => {
          const { repoRoot, projectId, worktreePath } = folders!.at(place) ?? {};
          if (!repoRoot || !worktreePath) return [];
          const { id: sessionId } = session;
          const within = sentMessageId === undefined ? {} : { messageId: session.messageId(sentMessageId) };
          const id = newCheckpointId({ ...within, keptByHand });
          return [{
            repoRoot,
            checkpoint: { ...checkpoint, ...within, id, sessionId, refName: `refs/goodvibes/checkpoints/${sessionId}/${id}`, repoPath: worktreePath, ...(projectId ? { projectId } : {}) },
          }];
        }));
      const root = sessions[0]!;
      const result: HandoffCommitResult = {
        ok: true,
        handoffId: end.id,
        sessionId: root.id,
        projectId: root.place.projectId!,
        importedMessages: messages,
        importedSubagents: sessions.length - 1,
        importedCheckpoints: checkpoints.length,
        ...(root.place.branchName ? { quarantineBranch: root.place.branchName } : {}),
        ...(root.place.branchName && root.place.worktreePath && !shouldStripHostPathsForPrincipal(caller) ? { quarantineWorktreePath: root.place.worktreePath } : {}),
        subagentSessionIds: ids.slice(1),
        ...(warnings.size > 0 ? { warnings: [...warnings] } : {}),
      };
      const attachedTo = ({ sent }: ArrivingSession): NonNullable<SessionRecord['workspaceRoots']> =>
        (head.folders?.sessions[sent.session.id]?.attached ?? []).flatMap(({ place, readOnly }) => {
          const here = folders!.at(place);
          if (!here) return [];
          const { path, projectId, worktreePath, branchName } = here;
          return [{
            path,
            role: 'attached' as const,
            ...(projectId ? { projectId } : {}),
            ...(worktreePath && worktreePath !== path ? { worktreePath } : {}),
            ...(branchName ? { branchName } : {}),
            ...(readOnly !== undefined ? { readOnly } : {}),
            attachedAt: now,
          }];
        });
      // From here to the limits of each session nothing else runs in between.
      call?.goesThrough();
      sink.importSessions({
        sessions: sessions.map((session) => {
          const { isAgent, checkpointNumber } = session.sent;
          return {
            session: session.record(now, attachedTo(session)),
            isAgent,
            checkpointNumber: checkpointNumber ?? highestNumber(head.folders?.sessions[session.sent.session.id]?.checkpoints ?? []),
          };
        }),
        events: [
          ...sessions.flatMap(({ id, queued }) => queued.map((event) => ({ sessionId: id, event }))),
          // They came with the newest first.
          ...checkpoints.toReversed().map(({ checkpoint }) => ({ sessionId: checkpoint.sessionId, event: { type: 'checkpoint.created' as const, checkpoint } })),
        ],
      }, () => {
        const before = sink.getSetting<readonly Arrived[]>(ARRIVED_KEY, []);
        sink.setSetting(ARRIVED_KEY, [...before.slice(1 - MAX_ARRIVED), { ...result, ...(file ? { file } : {}) }]);
        setStoring((all) => all.filter((id) => !ids.includes(id)));
        for (const { summaries } of sessions) for (const summary of summaries) summary.store(sink);
      });
      for (const session of sessions) settle(session, caller);
      for (const tell of tellHookWarnings) tell();
      const leftBehind = [...new Set([...end.warnings, ...warnings])];
      if (leftBehind.length > 0) {
        daemon.engine.addNote({
          sessionId: root.id,
          id: `handoff_${end.id}`,
          text: `${isFromFile ? 'This chat was taken in from a file.' : 'This chat moved here from another computer.'}\n${leftBehind.join('\n')}`,
          tone: 'plain',
        });
      }
      folders?.arrived();

      try {
        for (const repoRoot of new Set(checkpoints.map((one) => one.repoRoot))) {
          await setCommitNames(repoRoot, checkpoints.flatMap((one) => (one.repoRoot === repoRoot ? [[one.checkpoint.refName, one.checkpoint.commitSha] as const] : [])), containment(daemon));
        }
        await folders?.settle();
      } catch {
        // Until each checkpoint has its own name, what brought it here keeps Git from clearing it away.
      }
      return result;
    } catch (err) {
      if (sessions.length > 0 && !sink.isClosed() && isThere()) for (const { id } of [...sessions].reverse()) forget(id);
      else await clear(sessions.map(({ id }) => id)).catch(() => {});
      // What can't be undone now is undone at the next start.
      await folders?.undo().catch(() => {});
      throw err;
    }
  };

  /** Stores everything between the first line of a chat and the last one, and says how many messages there were. */
  const store = async (
    sessions: readonly ArrivingSession[],
    bySentId: ReadonlyMap<string, ArrivingSession>,
    entriesWith: ChatToRead['entriesWith'],
    now: number,
    /** Throws when it has to end. */
    goOn: () => void,
  ): Promise<number> => {
    const sessionIds = new Map([...bySentId].map(([sentId, { id }]) => [sentId, id]));
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const moveCopies = (line: string): string => moveCopyPaths(dataDir, line, (idThere) => sessionIds.get(idThere), (sessionId, hash) => {
      const session = byId.get(sessionId);
      session?.copies.add(hash);
      return session?.attached.get(hash)?.name;
    });

    let count = 0;
    let of = 0;
    let chars = 0;
    let messages: MessageRecord[] = [];
    let outputs: { readonly turnId: string; readonly callId: string; readonly text: string }[] = [];
    let writes: (() => void)[] = [];
    const flush = async (): Promise<void> => {
      const { id, summaries } = sessions[of]!;
      const ready = { id, messages, outputs, writes };
      chars = 0;
      messages = [];
      outputs = [];
      writes = [];
      goOn();
      await summaries.at(-1)?.pack();
      if (ready.messages.length + ready.outputs.length > 0) {
        const bodies = await Promise.all(ready.outputs.map(async ({ text, ...call }) => ({ ...call, body: await Bun.zstdCompress(text) })));
        await sink.storeAhead(ready.id, ready.messages, bodies);
      }
      if (ready.writes.length === 0) return;
      await sink.writeInSteps((function* () {
        for (const write of ready.writes) {
          write();
          yield;
        }
      })());
    };

    for await (const entry of entriesWith(moveCopies)) {
      if (entry.kind === 'file' || entry.kind === 'end') continue;
      if (entry.of !== of) await flush();
      of = entry.of;
      const session = sessions[of]!;
      const { id: sessionId } = session;
      /** What it left the chat for, when it is not in it any more. */
      const summary = 'isLeft' in entry && entry.isLeft ? session.summaries.at(-1) : undefined;
      if ('isLeft' in entry && entry.isLeft && !summary) throw new Error('The chat is damaged: nothing says which summary some messages left it for.');
      switch (entry.kind) {
        case 'summary':
          await flush();
          session.summaries.push(new ArrivingSummary(entry.summary, sessionId, (sentId) => session.messageId(sentId)));
          break;
        case 'output': {
          const { turnId, callId } = entry;
          // Without its middle, what is kept for a page could not be read any more.
          const text = isPageRecord(callId) ? entry.text : boundToolOutput({ kind: 'text', text: entry.text }).text;
          session.outputs.add(callKey(turnId, callId));
          if (summary) await summary.addOutput(turnId, callId, text);
          else outputs.push({ turnId, callId, text });
          chars += text.length;
          break;
        }
        case 'message': {
          const message = session.message(entry.message, sessionIds, now);
          chars += sizeOf(entry);
          if (summary) {
            summary.addMessage(message);
          } else {
            messages.push(message);
            count += 1;
          }
          break;
        }
        case 'branch': {
          const { branchId, summary: text, createdAt } = entry;
          if (summary) {
            summary.addBranch({ branchId, leafMessageId: entry.leafMessageId, summary: text, createdAt });
            break;
          }
          const leafMessageId = session.messageIds.get(entry.leafMessageId);
          if (leafMessageId !== undefined) writes.push(() => { sink.saveBranchSummary({ sessionId, branchId, leafMessageId, summary: text, createdAt }); });
          break;
        }
        case 'note': {
          const { afterMessageId: sentAfter, ...note } = entry.note;
          const text = firstChars(note.text, MAX_SESSION_NOTE_CHARS);
          if (summary) {
            summary.addNote({ ...entry.note, text });
            break;
          }
          const afterMessageId = sentAfter === undefined ? undefined : session.messageIds.get(sentAfter);
          if (sentAfter !== undefined && afterMessageId === undefined) break;
          writes.push(() => sink.storeNote({ ...note, sessionId, text, ...(afterMessageId ? { afterMessageId } : {}) }));
          break;
        }
        case 'queued': {
          const { queued } = entry;
          for (const attached of queued.attachments ?? []) if (attached.storedAs !== undefined) session.files.set(attached.storedAs, attached);
          session.queued.push({ type: 'queue.enqueued', item: { ...queued, id: `ho3q_${randomBytes(12).toString('hex')}`, sessionId } });
          break;
        }
        case 'model': {
          const part = session.withSummaryHere(entry.part);
          for (const hash of filesOfPart(part)) if (!session.files.has(hash)) session.files.set(hash, undefined);
          if (summary) await summary.addModelMessages(part, entry.seq ?? 0);
          else writes.push(() => keepMovedPart(sink, sessionId, part, session.messageIds));
          chars += part.messages.reduce((sum, { content = '', written = '' }) => sum + content.length + written.length, 0);
          break;
        }
      }
      if (chars >= STORED_AT_ONCE) await flush();
    }
    await flush();
    return count;
  };

  /** Gives a session its files, and makes the copies its model was told of. Says which attached ones did not come. */
  const giveFiles = async ({ id, files, attached, copies, summaries }: ArrivingSession): Promise<Pick<AttachmentRecord, 'name' | 'sizeBytes'>[]> => {
    const gone: Pick<AttachmentRecord, 'name' | 'sizeBytes'>[] = [];
    for (const [sha256, file] of files) {
      if (!await giveToSession(dataDir, id, sha256) && file) gone.push(file);
    }
    const attachment = async (messageId: string, hash: string): Promise<AttachmentRecord | undefined> => {
      const message = sink.getMessage(messageId);
      if (message) return message.attachments?.find((file) => copyNameOf(file)?.hash === hash);
      for (const summary of summaries) {
        const file = await summary.attachment(messageId, hash);
        if (file) return file;
      }
      return undefined;
    };
    for (const hash of copies) {
      const message = attached.get(hash)?.messageId;
      const file = message === undefined ? undefined : await attachment(message, hash);
      if (file) await copyForCommands(dataDir, id, file);
    }
    return gone;
  };

  /** What a session of a chat that is here now needs besides what is stored of it. */
  const settle = ({ id, depth, parentId, messageIds, sent }: ArrivingSession, caller: AuthPrincipal | undefined): void => {
    const { session: { title, driverId }, isAgent, security, contextEdits, memory } = sent;
    applyArrivedSecurity(daemon, id, security, caller, parentId);
    choose(daemon, id, sent);
    if (memory) keepMovedMemory(sink, id, memory);
    if (depth > 0) {
      if (isAgent) shareSessionFolder(parentId!, id, dataDir);
      // How deep it is counts for the agents it starts; it does not work, so it takes no place among those that do.
      daemon.markDelegatedChild(id, depth);
      daemon.releaseDelegatedChild(id);
    }
    daemon.fleet.upsertNode({
      id: depth === 0 ? `session:${id}` : `sub_${id}`,
      ...(parentId ? { parentId: depth === 1 ? `session:${parentId}` : `sub_${parentId}` } : {}),
      sessionId: id,
      kind: depth === 0 ? 'session' : 'subagent',
      driverId,
      label: title,
      status: 'idle',
      isBackgroundService: false,
    });
    const edits = fromHandoffContextEdits(contextEdits, (sentId) => messageIds.get(sentId));
    if (edits.length > 0) daemon.pendingContextEdits.set(id, edits);
  };

  /** Takes back a session that is there already. */
  const forget = (id: string): void => {
    daemon.delegatedChildSessions.delete(id);
    daemon.delegationDepth.delete(id);
    daemon.deleteSessionProvenance(id);
    daemon.exposure.clear(id);
    daemon.policy.taintLedger.clear(id);
    daemon.pendingContextEdits.delete(id);
    deleteSessionCeiling(sink, id);
    try {
      daemon.fleet.pruneBySessionId(id);
      daemon.engine.deleteSession(id);
    } catch (err) {
      console.error(`[goodvibes-daemon] A session that did not arrive as a whole could not be removed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return {
    takeInFile: async (sha256, opts) => {
      const path = pathOnTheWay(dataDir, sha256);
      if (path === undefined) {
        const known = arrivedBefore(({ file }) => file === sha256);
        if (known) return known;
        throw new RefusedError('CHAT_FILES_MISSING', 'The chat did not arrive.');
      }
      const { size } = statSync(path);
      const isInLines = await isChatFile(path);
      if (!isInLines && size < LONGEST_TEXT && !hasRoomForText(size)) throw new Error('There is not enough memory free here to read this chat.');
      let chat: ChatToRead;
      try {
        chat = isInLines
          ? await readChat(path)
          : await chatFromOlder(dataDir, size >= LONGEST_TEXT ? undefined : await parseLongJson(await readFile(path, 'utf8')).catch(() => undefined));
      } catch (err) {
        // It holds no chat, and does not by sending it again.
        await dropOnTheWay(dataDir, [sha256]).catch(() => {});
        throw err;
      }
      return once(chat, sha256, opts);
    },
    takeInOlder: async (sent, opts) => once(await chatFromOlder(dataDir, sent), undefined, opts),
    removeGivenUp: async () => {
      // One that is being taken in needs files that can have come long ago.
      if (arriving.size === 0) await removeGivenUpChats(dataDir);
      await removeGivenUpFiles(dataDir);
    },
  };
}

/** The highest number in the names of checkpoints. Version 4.4.0 sends no other, and calls them "Turn 3 (2 files changed)". */
const highestNumber = (checkpoints: readonly { readonly label: string }[]): number =>
  Math.max(0, ...checkpoints.map(({ label }) => Number(/^(?:Checkpoint|Turn) (\d{1,9})(?: \(\d+ files? changed\))?$/.exec(label)?.[1] ?? 0)));

/** About how much of the memory it takes until it is stored. */
function sizeOf({ message: { content, thinking = '', tools = [], attachments = [] } }: Extract<ChatEntry, { kind: 'message' }>): number {
  return content.length + thinking.length + 500 * tools.length + attachments.reduce((sum, { dataBase64 = '' }) => sum + dataBase64.length, 500);
}
