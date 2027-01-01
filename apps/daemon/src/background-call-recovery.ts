/**
 * Calls an outside program goes on with after its reply, a command in the background for example. How they end stands in
 * the rows they have in the session, and in those of its copies. Nobody tells it when the program that ran them is gone, as
 * after a restart: it is asked once the session or a copy is opened, also one the session has gone on without.
 */
import { ADDRESS_FIELD, programKey, programOfKey, type ProgramRef, type SessionRecord } from '@goodvibes/contracts';
import {
  endedWithProgram,
  sanitizeDriverErrorText,
  WENT_ON,
  type DriverCallResult,
  type DriverOpenCall,
  type DriverResumeState,
  type DriverSession,
} from '@goodvibes/driver-core';
import { rest } from '@goodvibes/sandbox';
import type { ActiveDriverSessionEntry, DaemonContext } from './daemon-context.ts';
import { hasConversation, type CopiedCall, type DriverConversationScope, type ReopenableConversation } from './driver-reopen.ts';
import { programAsking } from './turn-driver.ts';

/** What a program is asked with once it no longer runs. */
interface Left extends DriverConversationScope {
  readonly conversationId: string;
  readonly openCalls: readonly DriverOpenCall[];
}

type TellEnd = (ownerId: string, program: string, result: DriverCallResult) => void;

const openCallsOf = (session: DriverSession): readonly DriverOpenCall[] => session.openCalls?.() ?? session.resumeState?.()?.openCalls ?? [];
const has = (calls: readonly DriverOpenCall[] | undefined, callId: string): boolean => calls?.some((call) => call.callId === callId) === true;

export class LeftCalls {
  /** The conversations that are being asked for ends. */
  private readonly asked = new Set<string>();
  /** Copies that are being made: they hear of what ends meanwhile. */
  private readonly inTheMaking = new Set<TellEnd>();
  /** Calls whose rows say that they went on somewhere else, so that it isn't written again each time. */
  private readonly wentOn = new Set<string>();

  constructor(private readonly daemon: DaemonContext) {}

  /**
   * How calls of a session's program ended, for their rows. `program` is what `programKey` gives. `store` keeps that nobody
   * has to ask for them again: should GoodVibes end before that, they are told once more.
   */
  tell(sessionId: string, program: string, results: readonly DriverCallResult[], store: () => void): void {
    const told = results.map((result) => ({ callId: result.callId, copies: this.show(sessionId, program, result) }));
    store();
    for (const { callId, copies } of told) if (copies.length > 0 && !this.isToldAgain(sessionId, program, callId)) this.drop(callId, copies);
  }

  /** Nobody can be asked any more about what `left` goes on with. */
  lost(sessionId: string, program: string, left: ReopenableConversation): void {
    const results = this.endsOfLost(sessionId, program, left.place, left.resume.openCalls ?? []);
    if (results.length === 0) return;
    this.tell(sessionId, program, results, () => {
      this.daemon.idleDriverSessions.conversations.endCalls(sessionId, program, results.map(({ callId }) => callId));
    });
  }

  /**
   * They have ended together with their program, and nobody can say how far they had come. In a server the user runs they go
   * on instead: the rows say only that, and get the end after all once GoodVibes uses that server again.
   */
  private endsOfLost(ownerId: string, key: string, place: string | undefined, openCalls: readonly DriverOpenCall[]): readonly DriverCallResult[] {
    const { programAccounts, programConversations } = this.daemon;
    const program = programOfKey(key);
    if (!program || !programAccounts.isInOwnServer(program, place)) {
      const outcome = endedWithProgram(program ? programConversations.nameOf(program) : key);
      return openCalls.map(({ callId }) => ({ callId, ...outcome }));
    }
    for (const { callId } of openCalls) {
      const call = JSON.stringify([ownerId, key, callId]);
      if (this.wentOn.has(call)) continue;
      this.wentOn.add(call);
      this.show(ownerId, key, { callId, ...WENT_ON });
    }
    return [];
  }

  /** Makes a copy of a session. What goes on in it ends in the copy as well, also while that is being made. */
  async copied(sourceId: string, make: () => Promise<SessionRecord>): Promise<SessionRecord> {
    const open = this.openIn(sourceId);
    if (open.length === 0) return make();
    const ends = new Map<CopiedCall, DriverCallResult>();
    const hear: TellEnd = (ownerId, program, result) => {
      const call = open.find((one) => one.callId === result.callId && one.program === program && one.ownerId === ownerId);
      if (call) ends.set(call, result);
    };
    this.inTheMaking.add(hear);
    try {
      const copy = await make();
      const { sink, engine, idleDriverSessions: { conversations } } = this.daemon;
      const held = open.filter(({ callId, turnId }) => sink.turnOfCall(copy.id, callId, turnId) !== undefined);
      conversations.addCopiedCalls(copy.id, held);
      for (const call of held) {
        const end = ends.get(call);
        if (!end) continue;
        const { callId, status, ...how } = end;
        const { turnId } = call;
        engine.emitLateToolResult(copy.id, callId, status, how, turnId);
        if (!this.isToldAgain(call.ownerId, call.program, callId)) this.drop(callId, [{ sessionId: copy.id, turnId }]);
      }
      return copy;
    } finally {
      this.inTheMaking.delete(hear);
    }
  }

  /** The session was opened. Nobody waits for this. */
  lookLater(sessionId: string): void {
    void rest().then(() => this.look(sessionId)).catch((err: unknown) => { this.report(sessionId, undefined, err); });
  }

  private async look(sessionId: string): Promise<void> {
    const { sink, modelChoices, idleDriverSessions: { conversations } } = this.daemon;
    const session = this.isOver() ? undefined : sink.getSession(sessionId);
    if (!session) return;
    // The program an open session has now is asked together with what the user added there, by `ProgramAdditions`.
    const { driverId, acpAgentId } = modelChoices.programOf(session);
    const current = session.status === 'closed' ? undefined : programKey(driverId, acpAgentId);
    for (const { program, conversation } of conversations.withOpenCalls(sessionId)) {
      if (program !== current && !this.running(sessionId, program)) await this.askStored(sessionId, program, conversation);
    }
    await this.lookAtCopied(sessionId);
  }

  /** The rows of a copy whose calls go on in the program of another session. */
  private async lookAtCopied(sessionId: string): Promise<void> {
    if (this.isOver()) return;
    const { conversations } = this.daemon.idleDriverSessions;
    const owners = new Map(conversations.copiedCalls(sessionId).map(({ ownerId, program }) => [JSON.stringify([ownerId, program]), { ownerId, program }]));
    for (const { ownerId, program } of owners.values()) {
      const left = this.isOver() || this.running(ownerId, program) ? undefined : conversations.get(ownerId, program);
      if (left?.resume.openCalls?.length) await this.askStored(ownerId, program, left);
    }
    for (const copied of this.isOver() ? [] : conversations.copiedCalls(sessionId)) {
      const { ownerId, program, callId, nativeId, conversationId } = copied;
      if (this.isOver()) return;
      if (this.isOpen(ownerId, program, callId)) continue;
      // The other session was deleted, or no longer has that conversation.
      if (conversationId === undefined) {
        this.drop(callId, conversations.copiesWith(ownerId, program, callId));
        continue;
      }
      await this.ask(ownerId, program, { ...copied, conversationId, openCalls: [{ callId, nativeId }] }, (results) => {
        for (const result of results) this.drop(result.callId, this.show(ownerId, program, result));
      });
    }
  }

  private askStored(sessionId: string, program: string, { resume, ...scope }: ReopenableConversation): Promise<void> {
    const left = { ...scope, conversationId: resume.sessionId, openCalls: resume.openCalls ?? [] };
    return this.ask(sessionId, program, left, (results) => {
      this.tell(sessionId, program, results, () => {
        this.daemon.idleDriverSessions.conversations.endCalls(sessionId, program, results.map(({ callId }) => callId));
      });
    });
  }

  /** What cannot be asked now is asked when the session is opened the next time. */
  private async ask(ownerId: string, program: string, left: Left, told: (results: readonly DriverCallResult[]) => void): Promise<void> {
    const key = JSON.stringify([program, left.conversationId]);
    if (this.asked.has(key)) return;
    this.asked.add(key);
    try {
      const results = await this.endsOf(ownerId, program, left);
      if (!this.isOver()) told(results);
    } catch (err) {
      this.report(ownerId, program, err);
    } finally {
      this.asked.delete(key);
    }
  }

  /** The ends of those that have one, asked of a program that no longer has the conversation open. */
  private async endsOf(sessionId: string, key: string, { openCalls, conversationId, ...scope }: Left): Promise<readonly DriverCallResult[]> {
    const { drivers, idleDriverSessions, programAccounts, programConversations, programSetups } = this.daemon;
    const program = programOfKey(key);
    const lost = (): readonly DriverCallResult[] => this.endsOfLost(sessionId, key, scope.place, openCalls);
    if (!program || !drivers.get(program.driverId)?.mayHaveAdded) return lost();
    if (scope.isNonOwner || !hasConversation(programAccounts.conversationPlace(program), scope)) return lost();
    const { driverId, acpAgentId } = program;
    await idleDriverSessions.ended(sessionId, driverId, acpAgentId);
    if (this.isOver() || programSetups.busy(driverId)) return [];
    try {
      // What the user added there is not wanted here.
      const known = { at: Date.now() };
      return (await programConversations.readAdded(program, { sessionId, cwd: scope.cwd, left: { sessionId: conversationId, openCalls }, known }))?.results ?? [];
    } catch (err) {
      if (this.isGone(program, err)) return lost();
      throw err;
    }
  }

  /** Whether the program can't run as things are set, off or not installed for example: what it ran has ended with it. */
  isGone(program: ProgramRef, err: unknown): boolean {
    const { programAccounts, programConversations } = this.daemon;
    if (programConversations.problem(program, err).reason === 'no-answer') return false;
    // In a server of the user the calls can go on without GoodVibes.
    return !programAccounts.startNow(program)?.fields[ADDRESS_FIELD];
  }

  /** The rows in copies it was shown in. */
  private show(ownerId: string, program: string, result: DriverCallResult): ReadonlyArray<{ readonly sessionId: string; readonly turnId: string }> {
    const { sink, engine, idleDriverSessions } = this.daemon;
    const { callId, status, ...how } = result;
    const turnId = sink.turnOfCall(ownerId, callId);
    if (turnId !== undefined) engine.emitLateToolResult(ownerId, callId, status, how, turnId);
    const copies = idleDriverSessions.conversations.copiesWith(ownerId, program, callId)
      // The program can have given a later call the same id.
      .filter((copy) => turnId === undefined || copy.turnId === turnId);
    for (const copy of copies) engine.emitLateToolResult(copy.sessionId, callId, status, how, copy.turnId);
    for (const hear of this.inTheMaking) hear(ownerId, program, result);
    return copies;
  }

  private drop(callId: string, copies: ReadonlyArray<{ readonly sessionId: string; readonly turnId: string }>): void {
    for (const { sessionId, turnId } of copies) this.daemon.idleDriverSessions.conversations.dropCopiedCall(sessionId, turnId, callId);
  }

  /** What of a session goes on: in its own programs, and for a copy in that of the session it was copied from. */
  private openIn(sessionId: string): readonly CopiedCall[] {
    const { sink, activeDriverSessions, idleDriverSessions: { conversations } } = this.daemon;
    const entry = activeDriverSessions.get(sessionId);
    const running = entry && programKey(entry.session.driverId, entry.acpAgentId);
    const own = (
      program: string,
      { place, cwd, isNonOwner }: DriverConversationScope,
      resume: DriverResumeState | undefined,
      calls: readonly DriverOpenCall[] | undefined,
    ): CopiedCall[] => (calls ?? []).flatMap(({ callId, nativeId }) => {
      const turnId = sink.turnOfCall(sessionId, callId);
      const conversationId = has(resume?.openCalls, callId) ? resume?.sessionId : undefined;
      return turnId === undefined ? [] : [{ callId, nativeId, turnId, ownerId: sessionId, program, conversationId, place, cwd, isNonOwner }];
    });
    return [
      ...(entry && running !== undefined ? own(running, entry, entry.session.resumeState?.(), openCallsOf(entry.session)) : []),
      ...conversations.withOpenCalls(sessionId).flatMap(({ program, conversation }) => (
        program === running ? [] : own(program, conversation, conversation.resume, conversation.resume.openCalls))),
      ...conversations.copiedCalls(sessionId),
    ];
  }

  private running(sessionId: string, program: string): ActiveDriverSessionEntry | undefined {
    const entry = this.daemon.activeDriverSessions.get(sessionId);
    return entry && programKey(entry.session.driverId, entry.acpAgentId) === program ? entry : undefined;
  }

  /** Whether the session's program still has to tell the end of this call, or is asked for it when it starts again. */
  private isOpen(sessionId: string, program: string, callId: string): boolean {
    const entry = this.running(sessionId, program);
    return (entry !== undefined && has(openCallsOf(entry.session), callId))
      || has(this.daemon.idleDriverSessions.conversations.get(sessionId, program)?.resume.openCalls, callId);
  }

  /** Whether what was told now need not be the last of it. A program that ends together with its session does not say how far a call had come. */
  private isToldAgain(sessionId: string, program: string, callId: string): boolean {
    return !this.daemon.sink.getSession(sessionId) || this.isOpen(sessionId, program, callId);
  }

  private isOver(): boolean {
    return this.daemon.live.daemonStopped || this.daemon.sink.isClosed();
  }

  private report(sessionId: string, program: string | undefined, err: unknown): void {
    if (this.isOver()) return;
    const driverId = program === undefined ? undefined : programOfKey(program)?.driverId;
    const what = driverId ? ` in ${programAsking(driverId)}` : '';
    console.error(`[goodvibes-daemon] How calls of session ${sessionId}${what} ended could not be read: ${sanitizeDriverErrorText(err)}`);
  }
}
