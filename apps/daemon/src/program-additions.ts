/**
 * The user can go on with a session's conversation in the program itself. What they wrote there and what the program
 * answered is read from it, and gets its place in the session: when the session is opened, before a message goes to the
 * program, and after its reply.
 */
import { programKey, type DriverId, type MessageRecord, type ProgramRef, type SessionRecord } from '@goodvibes/contracts';
import { endedWithProgram, isSamePlace, orAborted, sanitizeDriverErrorText, withAdded, type AddedMessages, type AddedTurn } from '@goodvibes/driver-core';
import { mapLimit } from '@goodvibes/judgment';
import { rest } from '@goodvibes/sandbox';
import { withKeyedLock } from './auth-principals.ts';
import type { ActiveDriverSessionEntry, DaemonContext } from './daemon-context.ts';
import { hasConversation, type ReopenableConversation } from './driver-reopen.ts';
import { typedContent, typedMessageId } from './own-turns.ts';
import { programAsking } from './turn-driver.ts';

interface Added {
  /** What follows the last message the program had. */
  readonly messages: readonly MessageRecord[];
  /** Answers to messages the session shows already; something can have been written behind those since. */
  readonly answers: ReadonlyArray<{ readonly questionId: string; readonly answer: MessageRecord }>;
  readonly outputs: ReadonlyArray<{ readonly turnId: string; readonly callId: string; readonly body: Uint8Array }>;
  /** Where the program can go back to, and the last message of each of these turns. */
  readonly turns: readonly AddedTurn[];
  readonly turnEnds: Readonly<Record<string, string>>;
}

export class ProgramAdditions {
  /** One question at a time to the program a session has. */
  private readonly asking = new Map<string, Promise<void>>();
  /** The sessions a message of the user waits in: what is being read already is taken for it. */
  private readonly awaited = new Set<string>();
  /** The sessions whose program does not run and is asked by the way. */
  private readonly reading = new Set<string>();

  constructor(private readonly daemon: DaemonContext) {}

  /**
   * Nobody waits for this; what is found comes into the session as something new. The session can still count the turn
   * `endedTurnId` as running.
   */
  lookLater(sessionId: string, endedTurnId?: string): void {
    void rest().then(() => this.look(sessionId, endedTurnId)).catch((err: unknown) => { this.report(sessionId, err); });
  }

  /** What cannot be read now is read the next time: the message goes to the program all the same. */
  async beforeMessage(sessionId: string, entry: ActiveDriverSessionEntry, signal: AbortSignal): Promise<void> {
    if (!entry.session.readAdded || !entry.seenThrough) return;
    this.awaited.add(sessionId);
    try {
      const asked = this.askRunning(sessionId, entry, signal, () => !signal.aborted);
      await orAborted(asked.catch((err: unknown) => { if (!signal.aborted) this.report(sessionId, err); }), signal);
    } finally {
      this.awaited.delete(sessionId);
    }
  }

  private async look(sessionId: string, endedTurnId: string | undefined): Promise<void> {
    const { sink, live, activeDriverSessions, daemonShutdownAbort } = this.daemon;
    const isIdle = (): boolean => {
      if (live.daemonStopped || sink.isClosed()) return false;
      const running = sink.getSession(sessionId)?.activeTurnId;
      return !running || running === endedTurnId || this.awaited.has(sessionId);
    };
    const session = isIdle() ? sink.getSession(sessionId) : undefined;
    if (!session || session.driverId === 'native' || session.status === 'closed') return;
    const entry = activeDriverSessions.get(sessionId);
    if (!entry) await this.askElsewhere(session, () => isIdle() && !activeDriverSessions.has(sessionId));
    else if (entry.session.driverId === session.driverId) await this.askRunning(sessionId, entry, daemonShutdownAbort.signal, isIdle);
  }

  private askRunning(sessionId: string, entry: ActiveDriverSessionEntry, signal: AbortSignal, isFree: () => boolean): Promise<void> {
    const { activeDriverSessions, idleDriverSessions, leftCalls } = this.daemon;
    return withKeyedLock(this.asking, sessionId, async () => {
      const { session, seenThrough } = entry;
      if (!session.readAdded || !seenThrough || !isFree()) return;
      const answer = await session.readAdded(signal).catch((err: unknown) => {
        // A program that is being ended meanwhile owes no answer.
        if (activeDriverSessions.get(sessionId) === entry) throw err;
        return undefined;
      });
      if (answer?.results?.length) {
        leftCalls.tell(sessionId, programKey(session.driverId, entry.acpAgentId), answer.results, () => {
          idleDriverSessions.rememberCurrent(sessionId, session.driverId);
        });
      }
      if (!answer || (answer.messages.length === 0 && isSamePlace(answer.position, session.resumeState?.()?.known))) return;
      const added = await this.asRecords(sessionId, session.driverId, answer);
      if (!isFree() || activeDriverSessions.get(sessionId) !== entry) return;
      const lastMessageId = this.put(sessionId, seenThrough, added);
      if (lastMessageId === undefined) return;
      session.noteAdded?.(added.turns, answer.position);
      if (lastMessageId !== seenThrough) {
        entry.seenThrough = lastMessageId;
        entry.turnMessageId = Object.keys(added.turnEnds).at(-1) ?? entry.turnMessageId;
      }
      idleDriverSessions.remember(sessionId, entry, added.turnEnds);
    });
  }

  /** Without the session's own program, which only a message starts: the one that is there for all questions of this kind. */
  private async askElsewhere(session: SessionRecord, isFree: () => boolean): Promise<void> {
    const { sink, drivers, idleDriverSessions, leftCalls, modelChoices, programAccounts, programConversations, programSetups } = this.daemon;
    const { id: sessionId, driverId } = session;
    const driver = drivers.get(driverId);
    const chosen = modelChoices.programOf(session);
    const left = idleDriverSessions.earlierConversation(sessionId, driverId, chosen.acpAgentId);
    if (!driver || !left || this.reading.has(sessionId)) return;
    if (!driver.mayHaveAdded || left.isNonOwner || !hasConversation(programAccounts.conversationPlace(chosen), left)) {
      this.endLostCalls(sessionId, chosen, left);
      return;
    }
    const last = sink.getMessage(left.lastMessageId);
    if (!last) return;
    const { cwd, resume } = left;
    const question = { sessionId, cwd, left: resume, known: resume.known ?? { at: last.updatedAt } };
    this.reading.add(sessionId);
    try {
      if (!(await driver.mayHaveAdded(question)) || !isFree() || programSetups.busy(driverId)) return;
      const answer = await programConversations.readAdded({ driverId }, question);
      if (!answer) return;
      const added = await this.asRecords(sessionId, driverId, answer);
      const { conversations } = idleDriverSessions;
      const program = programKey(driverId);
      const isSame = conversations.get(sessionId, program)?.lastMessageId === left.lastMessageId;
      const lastMessageId = isFree() && isSame ? this.put(sessionId, left.lastMessageId, added) : undefined;
      if (lastMessageId === undefined) return;
      const openCalls = resume.openCalls?.filter(({ callId }) => !answer.results?.some((result) => result.callId === callId));
      const { turnEnds: _ends, ...kept } = left;
      // A program that cannot go back begins anew after a rewind.
      const turns = driver.capabilities.rollback ? withAdded(resume.turns ?? [], added.turns, (turn) => turn) : resume.turns;
      leftCalls.tell(sessionId, program, answer.results ?? [], () => {
        conversations.set(sessionId, program, {
          ...kept,
          resume: { ...resume, turns, known: answer.position, openCalls },
          lastMessageId,
        }, added.turnEnds);
      });
    } catch (err) {
      if (!resume.openCalls?.length || !leftCalls.isGone(chosen, err)) throw err;
      this.endLostCalls(sessionId, chosen, left);
    } finally {
      this.reading.delete(sessionId);
    }
  }

  /** The program has ended, its calls with it, and nobody can say how far they had come. */
  private endLostCalls(sessionId: string, program: ProgramRef, { resume }: ReopenableConversation): void {
    const callIds = (resume.openCalls ?? []).map(({ callId }) => callId);
    if (callIds.length === 0) return;
    const { idleDriverSessions, leftCalls, programConversations } = this.daemon;
    const outcome = endedWithProgram(programConversations.nameOf(program));
    const key = programKey(program.driverId, program.acpAgentId);
    leftCalls.tell(sessionId, key, callIds.map((callId) => ({ callId, ...outcome })), () => {
      idleDriverSessions.conversations.endCalls(sessionId, key, callIds);
    });
  }

  /** The id of the last message the program has now; undefined when the session does not show the one it had last. */
  private put(sessionId: string, afterId: string, { messages, answers, outputs }: Added): string | undefined {
    const { sink } = this.daemon;
    const outputsOf = (records: readonly MessageRecord[]): Added['outputs'] => outputs.filter(({ turnId }) => records.some((m) => m.turnId === turnId));
    let lastId = afterId;
    for (const { questionId, answer } of answers) {
      if (sink.addMessagesBehind(sessionId, questionId, [answer], outputsOf([answer])) && lastId === questionId) lastId = answer.id;
    }
    if (messages.length === 0) return lastId;
    return sink.addMessagesBehind(sessionId, lastId, messages, outputsOf(messages)) ? messages.at(-1)?.id : undefined;
  }

  /** The ids are the same each time, so that nothing comes into the session twice. */
  private async asRecords(sessionId: string, driverId: DriverId, added: AddedMessages): Promise<Added> {
    const { sink, dataDir } = this.daemon;
    const messages: MessageRecord[] = [];
    const answers: Array<{ readonly questionId: string; readonly answer: MessageRecord }> = [];
    const outputs: Array<{ readonly turnId: string; readonly callId: string; readonly text: string }> = [];
    const turns: AddedTurn[] = [];
    const turnEnds: Record<string, string> = {};
    const requestsAfter = (messageId: string): readonly string[] => {
      const [first, ...after] = sink.newestMessages(sessionId, ({ id }) => id === messageId);
      return first?.id === messageId ? after.flatMap(({ id, role }) => (role === 'user' ? id : [])) : [];
    };
    let current: { readonly nativeId: string; readonly messageId: string; readonly turnId: string; readonly isShown: boolean } | undefined;
    for (const said of added.messages) {
      const times = { createdAt: said.startedAt, updatedAt: said.endedAt };
      const { nativeId } = said;
      if (said.role === 'user') {
        if (nativeId === undefined) continue;
        const messageId = typedMessageId(sessionId, nativeId);
        const turnId = typedMessageId(sessionId, `${nativeId} turn`);
        const there = sink.getMessage(messageId);
        // What has another turn was shown while it was written.
        current = there && there.turnId !== turnId ? undefined : { nativeId, messageId, turnId, isShown: there !== undefined };
        if (!current) continue;
        if (!there) {
          const content = typedContent(dataDir, sessionId, said.content, said.attachments);
          messages.push({ id: messageId, sessionId, turnId, role: 'user', ...content, driverId, deliveryState: 'sent', ...times });
        }
        turns.push({ messageId, nativeId, writtenIds: [nativeId], ...(there ? { before: requestsAfter(messageId) } : {}) });
        turnEnds[messageId] = messageId;
      } else if (current) {
        const { messageId, turnId, isShown } = current;
        const id = typedMessageId(sessionId, `${current.nativeId} reply`);
        turnEnds[messageId] = id;
        if (nativeId !== undefined) turns[turns.length - 1] = { ...turns.at(-1)!, nativeId };
        const there = sink.getMessage(id);
        if (there?.updatedAt === said.endedAt && there.content === said.content) continue;
        outputs.push(...said.outputs.map((output) => ({ turnId, ...output })));
        const answer: MessageRecord = {
          id,
          sessionId,
          turnId,
          role: 'assistant',
          content: said.content,
          ...(said.thinking ? { thinking: said.thinking } : {}),
          driverId,
          deliveryState: said.deliveryState,
          tools: [...said.tools],
          parts: [...said.parts],
          ...(said.model ? { model: said.model } : {}),
          ...(said.error ? { error: said.error } : {}),
          ...times,
        };
        if (isShown) answers.push({ questionId: messageId, answer });
        else messages.push(answer);
      }
    }
    return {
      messages,
      answers,
      outputs: await mapLimit(outputs, 8, async ({ text, ...call }) => ({ ...call, body: await Bun.zstdCompress(text) })),
      // The program is told to go back only to what is complete.
      turns: turns.filter(({ writtenIds }) => !writtenIds?.some((id) => added.unfinished.includes(id))),
      turnEnds,
    };
  }

  private report(sessionId: string, err: unknown): void {
    const { sink, live } = this.daemon;
    const session = live.daemonStopped || sink.isClosed() ? undefined : sink.getSession(sessionId);
    // It can have been deleted meanwhile, and its program ended.
    if (!session) return;
    const program = programAsking(session.driverId);
    console.error(`[goodvibes-daemon] What was added to session ${sessionId} in ${program} could not be read: ${sanitizeDriverErrorText(err)}`);
  }
}
