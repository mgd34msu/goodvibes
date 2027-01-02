import { programKey, unrefTimer, type DriverId } from '@goodvibes/contracts';
import {
  bringsResult,
  hasServerRunning,
  withoutServers,
  type DriverBackgroundWork,
  type DriverCommand,
  type DriverSession,
} from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import type { ActiveDriverSessionEntry } from './daemon-context.ts';
import { DriverConversations, type ReopenableConversation } from './driver-reopen.ts';

/** Idle time before a program is closed when its conversation can be reopened. */
const IDLE_MS = 2 * 60_000;
/** The same for a conversation that is open in a client. */
const OPEN_IDLE_MS = 8 * 60_000;
/** And for one that cannot be reopened, or only slowly, as Antigravity's. */
const LONG_IDLE_MS = 30 * 60_000;
/** How long an update of a program waits for its conversations to finish. */
const LAST_MOMENT_MS = 5_000;
/** Programs that stay longer while their conversation is open. */
const STAYS_WHILE_OPEN: ReadonlySet<DriverId> = new Set(['claude-code', 'codex']);

/** What a program goes on with after its reply. */
export interface ProgramWork {
  /** As far as the program gives names. */
  readonly names: readonly string[];
  /** The program writes a reply once some of it has ended. */
  readonly bringsReply: boolean;
  readonly hasMonitor: boolean;
}

function sessionKey(sessionId: string, driverId: DriverId, acpAgentId: string | undefined): string {
  return JSON.stringify([sessionId, programKey(driverId, acpAgentId)]);
}

function folderKey(cwd: string, driverId: DriverId, acpAgentId: string | undefined): string {
  return JSON.stringify([cwd, programKey(driverId, acpAgentId)]);
}

/** The name of a server the program doesn't list itself. */
const UNLISTED_SERVER = 'a server it started';

/** The name of some work as the user reads it: without the part that tells the program how to find it. */
function workName({ id, label }: DriverBackgroundWork): string {
  return label.split(` (id ${id}`)[0]!;
}

/**
 * Closes the program of a session some minutes after its last turn, and stores what is needed to
 * reopen its conversation with the next message.
 */
export class IdleDriverSessions {
  readonly conversations: DriverConversations;
  /** Programs that are still ending, by session and program: a conversation of one is never another's. */
  private readonly ending = new Map<string, Promise<unknown>>();
  /** The commands each program said it has, by folder. */
  private readonly commands = new Map<string, readonly DriverCommand[]>();

  constructor(
    private readonly sessions: Map<string, ActiveDriverSessionEntry>,
    private readonly sink: EventSink,
    /** Whether the user has the conversation open in a client. */
    private readonly isOpen: (sessionId: string) => boolean,
    /** Told when a program was closed or found to have something running. */
    private readonly changed: (sessionId: string) => void,
  ) {
    this.conversations = new DriverConversations(sink);
  }

  /** Call when a turn of the session has ended. */
  scheduleRelease(sessionId: string, entry: ActiveDriverSessionEntry): void {
    this.cancelRelease(entry);
    this.remember(sessionId, entry);
    const commands = entry.session.commands?.();
    if (commands) this.commands.set(folderKey(entry.cwd, entry.session.driverId, entry.acpAgentId), commands);
    entry.idleSince = Date.now();
    // The reply may have ended a server found earlier.
    if (entry.hasServer) void this.lookForServer(sessionId, entry);
    this.arm(sessionId, entry, IDLE_MS);
  }

  /**
   * Stores what is needed to reopen the program's conversation, also after a restart of the daemon. `turnEnds`: the last
   * message of turns that came to the conversation beside the newest one, by the message each began with.
   */
  remember(sessionId: string, entry: ActiveDriverSessionEntry, turnEnds?: Readonly<Record<string, string>>): void {
    if (entry.session.driverId === 'native' || this.sink.isClosed() || !this.sink.getSession(sessionId)) return;
    const resume = entry.session.resumeState?.();
    if (!resume) return;
    const program = programKey(entry.session.driverId, entry.acpAgentId);
    // A program that was never given a message has no conversation to reopen.
    if (entry.seenThrough === undefined || entry.session.hasLostConversation?.()) {
      this.conversations.delete(sessionId, program);
      return;
    }
    this.conversations.set(sessionId, program, {
      place: entry.place,
      cwd: entry.cwd,
      isNonOwner: entry.isNonOwner,
      instructionsHash: entry.instructionsHash,
      resume,
      ...(entry.isWorkStopped ? { isWorkStopped: true } : {}),
      ...(entry.untold?.length ? { untold: entry.untold } : {}),
      ...(entry.begunWith?.length ? { begunWith: entry.begunWith } : {}),
      // What was added in a terminal the program reads when it opens the conversation again.
      lastMessageId: entry.unread?.after === entry.seenThrough ? entry.unread.through : entry.seenThrough,
    }, turnEnds ?? (entry.turnMessageId === undefined ? undefined : { [entry.turnMessageId]: entry.seenThrough }));
  }

  /** `remember` for the program the session has now; returns the last message it has. */
  rememberCurrent(sessionId: string, driverId: DriverId): string | undefined {
    const entry = this.sessions.get(sessionId);
    if (entry?.session.driverId !== driverId) return undefined;
    this.remember(sessionId, entry);
    return entry.seenThrough;
  }

  /**
   * The commands the session's program has, or those it had when it last ran in the same folder.
   * `undefined` when it has not run there since the daemon started.
   */
  commandsOf(sessionId: string, cwd: string, driverId: DriverId, acpAgentId: string | undefined): readonly DriverCommand[] | undefined {
    const running = this.sessions.get(sessionId);
    const isOwn = running?.session.driverId === driverId && (acpAgentId === undefined || running.acpAgentId === acpAgentId);
    const own = isOwn ? running.session.commands?.() : undefined;
    return own ?? this.commands.get(folderKey(cwd, driverId, acpAgentId));
  }

  /** The program could not go back to where the transcript is: its conversation is not opened again. */
  forget(sessionId: string, driverId: DriverId, acpAgentId: string | undefined): void {
    this.conversations.delete(sessionId, programKey(driverId, acpAgentId));
  }

  /** The conversation the session had with this program, if it had one that can be reopened. */
  earlierConversation(sessionId: string, driverId: DriverId, acpAgentId: string | undefined): ReopenableConversation | undefined {
    return this.conversations.get(sessionId, programKey(driverId, acpAgentId));
  }

  /**
   * Closes the program now, for being idle or because another is to take its place, and keeps what is
   * needed to reopen its conversation.
   */
  close(sessionId: string, entry: ActiveDriverSessionEntry): Promise<void> {
    this.cancelRelease(entry);
    this.remember(sessionId, entry);
    this.sessions.delete(sessionId);
    this.changed(sessionId);
    return this.end(sessionId, entry.session, entry.session.driverId, entry.acpAgentId);
  }

  /**
   * What the program still does goes on until `isOver`, and then it is closed. The session goes on without it meanwhile: a next
   * reply there has a program and a conversation of its own.
   */
  letGoOf(sessionId: string, isOver: Promise<void>): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    const { session, acpAgentId } = entry;
    this.cancelRelease(entry);
    this.sessions.delete(sessionId);
    this.conversations.delete(sessionId, programKey(session.driverId, acpAgentId));
    this.changed(sessionId);
    void isOver.then(() => session.stop()).catch(() => {});
  }

  /** Closes the program the session has, if any. */
  async closeOf(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (entry) await this.close(sessionId, entry);
  }

  /**
   * The session's additional folders are others now, which an agent only learns when it starts. One at
   * work goes on with the old ones until that work is done; the next reply has the new ones.
   */
  async foldersChanged(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.hasOldFolders = true;
    const isBusy = entry.session.driverId === 'native'
      ? await this.isWorking(sessionId, entry)
      : await this.hasSomethingToLose(sessionId, entry);
    if (isBusy) return;
    if (this.sessions.get(sessionId) === entry) await this.close(sessionId, entry);
  }

  /** Whether closing the program now, with no message for a new one yet, would end something. */
  async hasSomethingToLose(sessionId: string, entry: ActiveDriverSessionEntry): Promise<boolean> {
    return await this.isWorking(sessionId, entry) || await this.lookForServer(sessionId, entry);
  }

  /**
   * What the program goes on with by itself until it is done, by name as far as it gives names;
   * `undefined` when it has nothing to do. A server is never done, so it is not among it.
   */
  async unfinishedWork(sessionId: string, entry: ActiveDriverSessionEntry): Promise<readonly string[] | undefined> {
    const listed = await this.listedWork(entry);
    if (!listed) return undefined;
    const unfinished = await withoutServers(sessionId, listed).catch(() => listed);
    return listed.length === 0 || unfinished.length > 0 ? unfinished.map(workName) : undefined;
  }

  /** All the program does by itself, servers too. */
  async workOf(entry: ActiveDriverSessionEntry): Promise<ProgramWork | undefined> {
    const listed = await this.listedWork(entry);
    if (!listed && !entry.hasServer) return undefined;
    return {
      names: [...listed?.map(workName) ?? [], ...(entry.hasServer ? [UNLISTED_SERVER] : [])],
      bringsReply: listed !== undefined && (listed.length === 0 || listed.some(bringsResult)),
      hasMonitor: listed?.some(({ kind }) => kind === 'monitor') === true,
    };
  }

  /** What ends with the program when it is closed now, by name. */
  async endsWith(sessionId: string, entry: ActiveDriverSessionEntry): Promise<readonly string[]> {
    const listed = await this.listedWork(entry);
    if (listed) return listed.map(workName);
    return await this.lookForServer(sessionId, entry) ? [UNLISTED_SERVER] : [];
  }

  /** What the program says it does by itself. Empty when it does something and doesn't say what. */
  private async listedWork(entry: ActiveDriverSessionEntry): Promise<readonly DriverBackgroundWork[] | undefined> {
    const hasWork = await Promise.resolve(entry.session.hasBackgroundWork?.()).catch(() => false);
    return hasWork ? entry.session.backgroundWork?.() ?? [] : undefined;
  }

  /**
   * Closes the program's conversations that have nothing to do, because the program itself is about to
   * be replaced. Work that is about to end gets a moment. Returns how many conversations are still at
   * work.
   */
  async closeIdle(driverId: DriverId): Promise<number> {
    const giveUpAt = Date.now() + LAST_MOMENT_MS;
    while (true) {
      const working = await Promise.all([...this.sessions].map(async ([sessionId, entry]) => {
        if (entry.session.driverId !== driverId) return false;
        if (await this.isWorking(sessionId, entry) || await this.lookForServer(sessionId, entry)) return true;
        if (this.sessions.get(sessionId) === entry) await this.close(sessionId, entry);
        return false;
      }));
      const count = working.filter(Boolean).length;
      if (count === 0 || Date.now() >= giveUpAt) return count;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  /** Whether a server the agent started still runs, which would end with the program. */
  private async lookForServer(sessionId: string, entry: ActiveDriverSessionEntry): Promise<boolean> {
    const hadServer = entry.hasServer === true;
    entry.hasServer = await hasServerRunning(sessionId).catch(() => hadServer);
    if (entry.hasServer !== hadServer) this.changed(sessionId);
    return entry.hasServer;
  }

  /** Whether closing the program would cut something off. */
  private async isWorking(sessionId: string, entry: ActiveDriverSessionEntry): Promise<boolean> {
    const hasWork = await Promise.resolve(entry.session.hasBackgroundWork?.()).catch(() => false);
    if (hasWork || entry.serverSignIns || this.sink.isClosed()) return Boolean(hasWork || entry.serverSignIns);
    // A program that waits for an answer is not idle.
    return this.sink.listApprovals(true).some((approval) => approval.sessionId === sessionId)
      || Boolean(this.sink.getSession(sessionId)?.activeTurnId);
  }

  /**
   * Stops a program of the session, one that is still starting included. The same program is not
   * started for the session before `ended` says it is gone, so two never go on with one conversation. One
   * that only stays to say what a reply has cost does not count.
   */
  end(sessionId: string, program: DriverSession | Promise<DriverSession>, driverId: DriverId, acpAgentId?: string): Promise<void> {
    const key = sessionKey(sessionId, driverId, acpAgentId);
    const gone = Promise.resolve(program).then((session) => session.stop()).catch(() => {});
    const all = Promise.all([this.ending.get(key), gone]).then(() => {});
    this.ending.set(key, all);
    void all.then(() => {
      if (this.ending.get(key) === all) this.ending.delete(key);
    });
    return gone;
  }

  async ended(sessionId: string, driverId: DriverId, acpAgentId?: string): Promise<void> {
    await this.ending.get(sessionKey(sessionId, driverId, acpAgentId));
  }

  /** Every program that is still ending, of any session. */
  async allEnded(): Promise<void> {
    await Promise.all(this.ending.values());
  }

  cancelRelease(entry: ActiveDriverSessionEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  clear(): void {
    for (const entry of this.sessions.values()) this.cancelRelease(entry);
  }

  private arm(sessionId: string, entry: ActiveDriverSessionEntry, delay: number): void {
    entry.idleTimer = setTimeout(() => { void this.release(sessionId, entry); }, delay);
    unrefTimer(entry.idleTimer);
  }

  private async release(sessionId: string, entry: ActiveDriverSessionEntry): Promise<void> {
    entry.idleTimer = undefined;
    // Closing the program would end work it has left running.
    const isWorking = await this.isWorking(sessionId, entry);
    // A timer set meanwhile belongs to a turn that has run since.
    if (this.sessions.get(sessionId) !== entry || entry.idleTimer || this.sink.isClosed()) return;
    if (isWorking) {
      this.arm(sessionId, entry, IDLE_MS);
      return;
    }
    const allowed = entry.session.driverId === 'antigravity' || !entry.session.resumeState?.()
      ? LONG_IDLE_MS
      : STAYS_WHILE_OPEN.has(entry.session.driverId) && this.isOpen(sessionId) ? OPEN_IDLE_MS : IDLE_MS;
    // The idle time begins anew with everything the program sends.
    const since = Math.max(entry.idleSince ?? 0, entry.session.lastHeardAt?.() ?? 0);
    const left = since + allowed - Date.now();
    if (left > 0) {
      this.arm(sessionId, entry, Math.min(left, IDLE_MS));
      return;
    }
    const hasServer = await this.lookForServer(sessionId, entry);
    if (this.sessions.get(sessionId) !== entry || entry.idleTimer || this.sink.isClosed()) return;
    if (hasServer) this.arm(sessionId, entry, IDLE_MS);
    else void this.close(sessionId, entry);
  }
}
