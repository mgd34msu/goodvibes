/**
 * Moves chats with their agents, files and folders to other computers. What is large goes while the chat can still be
 * used here, and only what is left at the end holds it up. What was packed of its repositories is kept until the chat is
 * there, as is what has arrived, so that a move that broke off goes on from where it was.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isUnknownMethod } from '@goodvibes/client-runtime';
import { RefusedThereError } from '@goodvibes/client-runtime/remote-service-call';
import { noSuchChat, StoppedError, whyNotIdle, type RpcCall } from '@goodvibes/contracts';
import { removeTree, writeFileAside } from '@goodvibes/sandbox';
import { commitsToCompare, MissingCommitsError, packHandoffRepository, type PackedHandoffRepository } from '@goodvibes/vcs-git';
import { withKeyedLock } from './auth-principals.ts';
import { foldersToWrite, MOVE_NOTE, writeChat, type WrittenChat } from './chat-file.ts';
import type { DaemonContext } from './daemon-context.ts';
import {
  containment,
  describeHandoffFolders,
  handoffTree,
  lacksCommits,
  PreparedSchema,
  staysBehind,
  topsOfPacked,
  type FileHere,
  type FileOfChat,
  type Prepare,
  type RepositoryHere,
} from './handoff-folders.ts';
import { chatForOlder } from './handoff-legacy-format.ts';
import { FileGoneError, NoConnectionError, OtherComputer, whyNotTaken, type PlaceOfComputer, type Sending } from './remote-computer-client.ts';

/** The chats that wait to be moved or are on their way, for the screen to show and for the next start to clear. */
const MOVING_KEY = 'handoff.waiting';
/** An agent that finishes may set its chat to work again a moment later. */
const SETTLED_AFTER_MS = 750;
/** How long a chat is held up at the end by what has changed in it since the rest was sent. Longer, and it goes round once more. */
const HOLDS_UP_MS = 2_000;
/** How often the screen hears how much has gone. */
const SHOWN_EVERY_MS = 2_000;
/** What was packed for a move that nobody has tried again after so long is deleted. */
const GIVEN_UP_AFTER_MS = 7 * 24 * 60 * 60_000;

export interface ChatMove {
  readonly sessionId: string;
  /** What the person calls the computer. */
  readonly to: string;
  readonly find: (signal: AbortSignal) => Promise<PlaceOfComputer>;
  readonly token: string;
  readonly targetProjectId?: string | undefined;
  /** Whether the files and the history of its folders go along. */
  readonly includeGit: boolean;
  /** Runs once the chat is there, before anything else can happen with it here. What it answers is said along with what stayed behind. */
  readonly afterwards: (moved: MovedChat) => Promise<readonly string[]>;
}

export interface MovedChat {
  readonly handoffId: string;
  /** Of the chat and its files, whether they went now or were there already. */
  readonly totalBytes: number;
  readonly messageCount: number;
  readonly subagentCount: number;
  /** The tops of the worktrees that went along with their files. */
  readonly worktreesWent: readonly string[];
  /** What stayed behind. */
  readonly warnings: readonly string[];
  /** What the other computer says of the chat it has now. */
  readonly remote: unknown;
}

export interface ChatMoves {
  /** Moves a chat, once the work in it and in its agents is finished: `waits` says that it isn't yet. */
  readonly move: (move: ChatMove, call?: RpcCall) => { readonly waits: boolean; readonly moved: Promise<MovedChat> };
  /** Leaves the chat here. False when it does not move, or is there already. */
  readonly cancel: (sessionId: string) => boolean;
  /** Removes what was packed for chats that are not here any more, and for moves that nobody has tried again for long. */
  readonly removeGivenUp: () => Promise<void>;
}

/** What the screen shows of a move. */
interface ShownMove {
  readonly to: string;
  /** The work in it has to be finished first. */
  readonly isWaiting?: boolean | undefined;
  readonly sentBytes?: number | undefined;
  readonly totalBytes?: number | undefined;
  /** All of it has gone, and the other computer is taking it in. */
  readonly isTakenIn?: boolean | undefined;
  /** There is no connection to the other computer at the moment. */
  readonly isLost?: boolean | undefined;
}

interface Moving {
  readonly sessionId: string;
  readonly stop: AbortController;
  shown: ShownMove;
  shownAt: number;
  /** The other computer has answered. */
  isUnderWay: boolean;
  /** The chat says how it ends, since nobody may be waiting for that. */
  isTold: boolean;
  isThere: boolean;
}

/** What was packed of a repository. Each bundle holds only what the ones before it lack. */
interface KeptHistory {
  /** Commits the other computer had by itself. */
  readonly base: readonly string[];
  readonly bundles: readonly (FileOfChat & { readonly commits: readonly string[] })[];
}

/** By the Git folder of the repository. */
type KeptHistories = Readonly<Record<string, KeptHistory>>;

interface Round {
  readonly chat: WrittenChat;
  readonly worktreesWent: readonly string[];
  /** What of it still has to go. */
  readonly left: readonly FileHere[];
}

const remoteWarnings = (answer: unknown): string[] => (answer !== null && typeof answer === 'object' && 'warnings' in answer && Array.isArray(answer.warnings)
  ? answer.warnings.filter((warning: unknown): warning is string => typeof warning === 'string' && warning.trim() !== '')
  : []);

export function createChatMoves(daemon: DaemonContext): ChatMoves {
  const { sink, engine, dataDir } = daemon;
  const shutdown = daemon.daemonShutdownAbort.signal;
  const moves = new Map<string, Moving>();
  const packedDir = join(dataDir, 'handoffs');
  const linesFile = (folder: string): string => join(folder, 'chat.jsonl');

  /** Leaves of a chat that doesn't move only what the next try can go on from: the chat itself is written anew each time. */
  const tidy = async (sessionId: string): Promise<void> => {
    if (moves.has(sessionId) || sink.isClosed()) return;
    const folder = join(packedDir, sessionId);
    const touched = (await stat(folder).catch(() => undefined))?.mtimeMs;
    if (touched === undefined || moves.has(sessionId) || sink.isClosed()) return;
    if (!sink.getSession(sessionId) || Date.now() - touched > GIVEN_UP_AFTER_MS) await removeTree(folder);
    else await rm(linesFile(folder), { force: true });
  };
  const removeGivenUp = async (): Promise<void> => {
    for (const sessionId of await readdir(packedDir).catch(() => [])) await tidy(sessionId);
  };

  const note = (sessionId: string, text: string, tone: 'plain' | 'error' = 'plain'): void => {
    if (!sink.isClosed() && sink.getSession(sessionId)) engine.addNote({ sessionId, id: `${MOVE_NOTE}${randomUUID()}`, text, tone });
  };
  const keep = (): void => {
    if (sink.isClosed()) return;
    if (moves.size === 0) sink.deleteSetting(MOVING_KEY);
    else sink.setSetting(MOVING_KEY, Object.fromEntries([...moves].map(([id, { shown }]) => [id, shown])) satisfies Record<string, ShownMove>);
  };
  const show = (moving: Moving, change: Partial<ShownMove>, isUrgent = false): void => {
    moving.shown = { ...moving.shown, ...change };
    const now = performance.now();
    if (moves.get(moving.sessionId) !== moving || (!isUrgent && now - moving.shownAt < SHOWN_EVERY_MS)) return;
    moving.shownAt = now;
    keep();
  };

  /** Whether the chat, or an agent that goes along with it, is at work. */
  const isWorking = (sessionId: string): boolean => handoffTree(sink.listSessions(), sessionId)
    .some((s) => s.status === 'running' || s.status === 'waiting_approval' || s.activeTurnId !== null);

  const assertCanMove = (sessionId: string): void => {
    const session = sink.getSession(sessionId);
    if (!session) throw noSuchChat();
    if (session.status === 'closed' || session.status === 'suspended') {
      throw new Error(whyNotIdle(session));
    }
  };

  const untilFinished = async (sessionId: string, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    if (!isWorking(sessionId)) return;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => { if (sink.isClosed() || !isWorking(sessionId)) resolve(); }, SETTLED_AFTER_MS);
    };
    const stop = (): void => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    const unsubscribe = sink.subscribe(({ event: { type } }) => {
      if (type === 'session.updated' || type === 'session.deleted' || type === 'turn.completed' || type === 'turn.cancelled' || type === 'turn.failed') look();
    });
    try {
      await promise;
    } finally {
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener('abort', stop);
    }
  };

  const historiesFile = (folder: string): string => join(folder, 'bundles.json');
  const keptHistories = async (folder: string): Promise<KeptHistories> => {
    try {
      return JSON.parse(await readFile(historiesFile(folder), 'utf8')) as KeptHistories;
    } catch {
      return {};
    }
  };

  /** Packs what of a repository the other computer lacks, after what was packed for it before. */
  const pack = async (
    { dir, worktrees }: RepositoryHere,
    known: readonly string[] | undefined,
    { folder, at, signal, project }: { readonly folder: string; readonly at: number; readonly signal: AbortSignal; readonly project: string },
  ): Promise<{ readonly packed: PackedHandoffRepository; readonly bundles: readonly FileHere[] }> => {
    const pathOf = ({ sha256 }: FileOfChat): string => join(folder, `${sha256}.bundle`);
    const packAfter = async ({ base, bundles }: KeptHistory): Promise<{ readonly packed: PackedHandoffRepository; readonly bundles: readonly FileHere[] }> => {
      const outFile = join(folder, 'new.bundle');
      await rm(outFile, { force: true });
      const packed = await packHandoffRepository(worktrees, {
        ...containment(daemon),
        signal,
        outFile,
        at,
        leaveOut: staysBehind(daemon),
        there: known || bundles.length > 0 ? [...known ?? [], ...bundles.flatMap(({ commits }) => commits)] : undefined,
      });
      const { bundleSha256: sha256, bundleByteLength: sizeBytes, commits } = packed;
      const all = sha256 === undefined ? bundles : [...bundles, { sha256, sizeBytes, commits }];
      if (sha256 !== undefined) {
        await rename(outFile, pathOf({ sha256, sizeBytes }));
        const histories: KeptHistories = { ...await keptHistories(folder), [dir]: { base: [...new Set([...base, ...known ?? []])], bundles: all } };
        await writeFileAside(historiesFile(folder), JSON.stringify(histories));
      }
      return { packed, bundles: all.map((bundle) => ({ sha256: bundle.sha256, sizeBytes: bundle.sizeBytes, path: pathOf(bundle) })) };
    };

    const before = (await keptHistories(folder))[dir];
    const there = new Set(known);
    if (before?.base.every((sha) => there.has(sha)) && before.bundles.every((bundle) => existsSync(pathOf(bundle)))) {
      try {
        return await packAfter(before);
      } catch {
        // Something of it is not there any more.
        signal.throwIfAborted();
      }
    }
    return packAfter({ base: [], bundles: [] }).catch((err: unknown) => {
      throw err instanceof MissingCommitsError ? lacksCommits(project) : err;
    });
  };

  /** Writes the chat as it is now and sends what of it isn't there, until a time when there is one. */
  const sendRound = async (move: ChatMove, moving: Moving, other: OtherComputer, folder: string, until?: () => number): Promise<Round | 'older'> => {
    const { sessionId, targetProjectId, includeGit } = move;
    const { signal } = moving.stop;
    const sessions = handoffTree(sink.listSessions(), sessionId);
    const root = sessions[0];
    if (!root) throw noSuchChat();
    const described = await describeHandoffFolders(daemon, sessions, { includeGit });
    signal.throwIfAborted();

    const kept = await keptHistories(folder);
    const repositories: Prepare['repositories'] = {};
    for (const { key, dir, worktrees, projects } of described.repositories) {
      const commits = await commitsToCompare(worktrees.map(({ worktree }) => worktree), { ...containment(daemon), signal });
      repositories[key] = { projects: [...projects], commits: [...new Set([...commits, ...kept[dir]?.base ?? []])] };
    }
    const places = Object.values(described.sessions).map(({ place }) => place);
    const asked: Prepare = {
      projects: described.projects,
      sessionProjects: [...new Set(places.map(({ project }) => project))],
      rootProject: described.sessions[sessionId]!.place.project,
      ...(targetProjectId ? { targetProjectId } : {}),
      repositories,
    };
    let answer: unknown;
    try {
      answer = await other.call('session.handoff.prepare', asked, { isPatient: until === undefined });
    } catch (err) {
      if (isUnknownMethod(err)) return 'older';
      throw err;
    }
    moving.isUnderWay = true;
    const { data: prepared } = PreparedSchema.safeParse(answer);
    if (!prepared) throw new Error('The other computer gave an answer that makes no sense.');

    const packed = new Map<string, PackedHandoffRepository>();
    const bundles = new Map<string, readonly FileHere[]>();
    for (const repository of described.repositories) {
      const there = prepared.repositories[repository.key];
      if (!there) continue;
      const project = described.projects[repository.projects[0]!]!.name;
      const result = await pack(repository, there.commits, { folder, at: root.createdAt, signal, project });
      packed.set(repository.key, result.packed);
      bundles.set(repository.key, result.bundles);
    }
    const chat = await writeChat(daemon, { sessions, targetProjectId, ...foldersToWrite(described, packed, bundles) }, linesFile(folder), { isWhole: false, signal });
    const left = await other.send([...chat.files, chat.file], { until: until?.(), onSending: (sending: Sending) => show(moving, sending) }).catch((err: unknown) => {
      // It was deleted in the chat in the meantime. The next round goes without it.
      if (err instanceof FileGoneError) return [chat.file];
      throw err;
    });
    return { chat, left, worktreesWent: topsOfPacked(described, packed) };
  };

  const takenIn = async <T>(moving: Moving, asked: Promise<T>): Promise<T> => {
    show(moving, { isTakenIn: true }, true);
    const answer = await asked;
    moving.isThere = true;
    return answer;
  };

  /** Sends all of it at once, as far as an earlier version takes it. */
  const sendToOlder = async ({ sessionId, targetProjectId, includeGit }: ChatMove, moving: Moving, other: OtherComputer): Promise<MovedChat> => {
    const { id, body, messageCount, agentCount, warnings, worktreesWent } = await chatForOlder(daemon, { sessionId, targetProjectId, includeGit, signal: moving.stop.signal });
    const sha256 = createHash('sha256').update(body).digest('hex');
    moving.isUnderWay = true;
    const remote = await takenIn(moving, other.upload('/api/handoff/upload', body, { 'x-handoff-sha256': sha256 }));
    return {
      handoffId: id,
      totalBytes: Buffer.byteLength(body),
      messageCount,
      subagentCount: agentCount,
      worktreesWent,
      warnings: [...new Set([...warnings, ...remoteWarnings(remote)])],
      remote,
    };
  };

  const run = async (move: ChatMove, moving: Moving, call: RpcCall | undefined): Promise<MovedChat> => {
    const { sessionId } = move;
    const { signal } = moving.stop;
    const other = new OtherComputer(move.find, move.token, signal, (isThere) => show(moving, { isLost: !isThere }, true));
    const folder = join(packedDir, sessionId);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    let wasIncomplete = false;

    /** The end of it, with nothing else going on in the chat. Undefined when more has to go first. */
    const finish = async (isOlder: boolean): Promise<MovedChat | undefined> => {
      signal.throwIfAborted();
      if (isWorking(sessionId)) return undefined;
      assertCanMove(sessionId);
      let moved: MovedChat;
      if (isOlder) {
        moved = await sendToOlder(move, moving, other);
      } else {
        const round = await sendRound(move, moving, other, folder, () => performance.now() + HOLDS_UP_MS).catch((err: unknown) => {
          if (err instanceof NoConnectionError) return undefined;
          throw err;
        });
        if (!round || round === 'older' || round.left.length > 0) return undefined;
        const { chat, worktreesWent } = round;
        let remote: unknown;
        try {
          remote = await takenIn(moving, other.call('session.handoff.commit', { sha256: chat.file.sha256 }));
        } catch (err) {
          // When it is stopped here, nobody knows whether the other computer has it already.
          if (!signal.aborted) show(moving, { isTakenIn: false }, true);
          // Something was cleared away there in the meantime.
          if (wasIncomplete || !(err instanceof RefusedThereError) || err.code !== 'CHAT_FILES_MISSING') throw err;
          wasIncomplete = true;
          return undefined;
        }
        moved = {
          handoffId: chat.id,
          totalBytes: chat.files.reduce((sum, { sizeBytes }) => sum + sizeBytes, chat.file.sizeBytes),
          messageCount: chat.messageCount,
          subagentCount: chat.agentCount,
          worktreesWent,
          warnings: [...new Set([...chat.warnings, ...remoteWarnings(remote)])],
          remote,
        };
      }
      call?.goesThrough();
      const alsoBehind = await move.afterwards(moved);
      return { ...moved, warnings: [...moved.warnings, ...alsoBehind] };
    };

    /** With the chat and its agents locked, each before those it has started. */
    const whileLocked = <T>(work: () => Promise<T>): Promise<T> => handoffTree(sink.listSessions(), sessionId)
      .reduceRight<() => Promise<T>>((inner, { id }) => () => withKeyedLock(daemon.sessionMutationLocks, id, inner), work)();

    for (;;) {
      if (isWorking(sessionId)) show(moving, { isWaiting: true }, true);
      await untilFinished(sessionId, signal);
      if (moving.shown.isWaiting) show(moving, { isWaiting: false }, true);
      assertCanMove(sessionId);
      const round = await sendRound(move, moving, other, folder);
      const moved = await whileLocked(() => finish(round === 'older'));
      if (moved) {
        await removeTree(folder).catch(() => {});
        return moved;
      }
    }
  };

  /** Ends a move for the screen, with what the chat says about it. */
  const end = (moving: Moving, text: string, tone?: 'error'): void => {
    if (moves.get(moving.sessionId) !== moving) return;
    moves.delete(moving.sessionId);
    keep();
    if (moving.isTold || moving.isUnderWay) note(moving.sessionId, text, tone);
  };
  const stays = ({ shown: { to, isTakenIn } }: Moving): string => (isTakenIn
    ? `This chat does not move to ${to}. It was being taken in there just then, so look whether it is there as well.`
    : `This chat does not move to ${to}.`);

  const follow = async (wanted: ChatMove, moving: Moving, call: RpcCall | undefined): Promise<MovedChat> => {
    const { to } = wanted;
    const stop = (): void => {
      if (!moving.isThere) moving.stop.abort(shutdown.aborted ? shutdown.reason : new StoppedError('The chat stays here.'));
    };
    shutdown.addEventListener('abort', stop, { once: true });
    call?.signal.addEventListener('abort', stop, { once: true });
    try {
      const moved = await run(wanted, moving, call);
      end(moving, [`This chat moved to ${to}.`, ...moved.warnings].join('\n'));
      return moved;
    } catch (err) {
      // The next start says that it is still here.
      if (shutdown.aborted || sink.isClosed()) throw err;
      if (moving.stop.signal.aborted) {
        end(moving, stays(moving));
        throw moving.stop.signal.reason;
      }
      const why = whyNotTaken(err);
      end(moving, `This chat could not move to ${to}: ${why}`, 'error');
      throw new Error(why);
    } finally {
      shutdown.removeEventListener('abort', stop);
      call?.signal.removeEventListener('abort', stop);
      await tidy(wanted.sessionId).catch(() => {});
    }
  };

  const move: ChatMoves['move'] = (wanted, call) => {
    const { sessionId, to } = wanted;
    assertCanMove(sessionId);
    const before = moves.get(sessionId);
    if (before?.isUnderWay) throw new Error(`This chat is on its way to ${before.shown.to} already.`);
    const waits = isWorking(sessionId);
    const moving: Moving = {
      sessionId, stop: new AbortController(), shown: { to, isWaiting: waits }, shownAt: -Infinity, isUnderWay: false, isTold: waits, isThere: false,
    };
    moves.set(sessionId, moving);
    before?.stop.abort(new StoppedError(`This chat moves to ${to} now.`));
    keep();
    if (waits && before?.shown.to !== to) note(sessionId, `This chat moves to ${to} as soon as the work in it is finished.`);
    return { waits, moved: follow(wanted, moving, waits ? undefined : call) };
  };

  for (const [sessionId, { to, isTakenIn }] of Object.entries(sink.getSetting<Readonly<Record<string, ShownMove>>>(MOVING_KEY, {}))) {
    note(sessionId, isTakenIn
      ? `GoodVibes was restarted while this chat was being taken in at ${to}. Look whether it is there. If it isn't, move it again.`
      : `GoodVibes was restarted before this chat could move to ${to}. It is still here: move it again.`, 'error');
  }
  keep();
  sink.subscribe(({ event }) => {
    if (event.type !== 'session.deleted') return;
    const moving = moves.get(event.sessionId);
    if (moving && !moving.isThere) moving.stop.abort(new StoppedError('The chat was deleted.'));
    else void tidy(event.sessionId).catch(() => {});
  });

  return {
    move,
    removeGivenUp,
    cancel(sessionId) {
      const moving = moves.get(sessionId);
      if (!moving || moving.isThere) return false;
      end(moving, stays(moving));
      moving.stop.abort(new StoppedError('The chat stays here.'));
      return true;
    },
  };
}
