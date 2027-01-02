/**
 * Goes on with what GoodVibes' own agent and outside programs were doing when GoodVibes or the program ended: a
 * reply that was cut off, and work a program left in the background whose result it waits for.
 */
import { ASSISTANT_CHAT_ID, CONTINUE_AFTER_RESTART, goingOn, isSwitchOn, programKey, withoutMiddle, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import { bringsResult, isCompactCommand } from '@goodvibes/driver-core';
import type { CutOffTurn, EventSink, SessionEngine, TurnContinuation } from '@goodvibes/kernel';
import { goOnWithRun } from '@goodvibes/tools-core';
import { WORK_GOES_ON } from './resume-message-text.ts';
import type { ChannelReplies } from './channel-replies.ts';
import type { DriverConversations, ReopenableConversation } from './driver-reopen.ts';

const CONTINUE_REPLY =
  'GoodVibes was restarted while you were replying. Go on with that reply. What you had started by then may be done, half done or still at work: look before you do anything again that changes something, and if you cannot find out, tell me and leave it.';
const CONTINUE_BACKGROUND_WORK = 'Your work in the background is gone: it was ended before it had finished. See how far it came, and begin anew with whatever of it the task still calls for.';
const SWITCHED_OFF = `"${CONTINUE_AFTER_RESTART.label}" is turned off`;

/** The first words when the reply was written on another machine, and how that one is called follows them. */
const CONTINUE_HERE = 'Go on here with the reply that was cut off on ';

/** What the assistant is told when it goes on here with what it was at on a machine that can't be reached any more, or on this one, which couldn't be. */
const continueHere = (on: string, isBack: boolean): string => [
  `${CONTINUE_HERE}${on}, which ${isBack ? 'couldn\'t be reached for a while' : 'can\'t be reached any more'}. What you had started there by then may be done, half done or still at work: look before you do anything again that changes something.`,
  'Before you send a mail or buy anything for it, look at the sent mails and the orders. If you cannot find out, tell me and leave it.',
].join(' ');

/** Calls that went on beside the conversation. They stand far above, and the answer to them may be written already. */
const cutOffToo = (labels: readonly string[]): string => (
  `This went on beside the conversation. It was cut off too, and no result of it comes any more: ${labels.map((label) => `"${withoutMiddle(label, MAX_LABEL_CHARS)}"`).join(', ')}.`);
const MAX_LABEL_CHARS = 200;

const stillNeeded = (asked: string): string => `You were waiting for my answer to ${asked}. I can't answer that any more, so ask again if you still need it.`;

/** The same when its reply had ended there, and only a question was left. */
export const askAgain = (on: string, asked: string): string => (
  `${on} can't be reached any more. ${stillNeeded(asked)} Before you buy anything, look at the orders.`);

/** Whether a turn goes on with a reply that a restart, or the end of another machine, cut off. */
export const goesOnAfterRestart = (message: MessageRecord | undefined): boolean => (
  message !== undefined && (message.content.startsWith(CONTINUE_REPLY) || message.content.startsWith(CONTINUE_HERE)));

/** This reply and what it answers, then the reply it goes on with and what that one answers, and so on. */
export function* goesOnWith(sink: Pick<EventSink, 'partsOfReply' | 'aboutMessage' | 'getMessage'>, sessionId: string, turnId: string): Generator<string> {
  for (let id: string | undefined = turnId; id !== undefined;) {
    yield id;
    const askedWith = sink.partsOfReply(sessionId, id)[0]?.parentId;
    if (askedWith === undefined) return;
    yield askedWith;
    const about = sink.aboutMessage(askedWith);
    if (!about?.happened?.goesOn || about.parentId === undefined) return;
    id = sink.getMessage(about.parentId)?.turnId;
  }
}

/** A reply that ends GoodVibes each time, and work that ends its program each time, are not taken up for ever. */
export const MAX_IN_A_ROW = 3;
const IN_A_ROW_MS = 5 * 60_000;
const endedTooOften = (crashes: number): string => `GoodVibes ended ${crashes} times in a row during this reply, so the reply does not go on by itself.`;

/** The sessions here that work on something for another of the user's machines. */
export interface JobSessions {
  /** `open` while that machine waits for it. */
  readonly stateOf: (sessionId: string) => 'open' | 'over' | undefined;
  /** Goes on with those that a restart cut off, through `goOnWithJob`. */
  readonly goOn: () => void;
}

/** A reply that was cut off, and the message it was to. */
interface CutOffReply {
  readonly to: MessageRecord;
  readonly reply: MessageRecord;
  readonly prompt: string;
  /** How often in a row GoodVibes has ended by itself while it was written. */
  readonly crashes: number;
}

export class CutOffWork {
  /** When the work a program lost was taken up again since GoodVibes started, by session. */
  private readonly takenUp = new Map<string, readonly number[]>();
  /** The replies that an end of GoodVibes cut off, by session; none until it has started. */
  private cutOff: Map<string, CutOffTurn> | undefined;
  /** Those that another machine was at, until GoodVibes has started. */
  private readonly takenOver: CutOffTurn[] = [];
  private readonly started = Promise.withResolvers<void>();
  /** Who waits for `settle`, by session. */
  private readonly settled = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  /** What became known since of a call that was cut off, by session. */
  private readonly foundOut = new Map<string, string[]>();
  /** What the user still has to be told about it, by session. */
  private readonly toSay = new Map<string, (() => void)[]>();

  constructor(
    private readonly engine: SessionEngine,
    private readonly sink: EventSink,
    private readonly conversations: DriverConversations,
    /** Whether the account of the session takes messages and has this conversation. */
    private readonly canGoOnIn: (session: SessionRecord, conversation: ReopenableConversation) => boolean,
    private readonly jobs: JobSessions = { stateOf: () => undefined, goOn: () => {} },
    /** Has what the session goes on with said where the reply to `cutOff`, or what it was at work on, was to be said. */
    private readonly chats: Pick<ChannelReplies, 'goOn' | 'tellCutOff' | 'tellWorkEnded'> = {
      goOn: (_sessionId, _cutOff, send) => send(), tellCutOff: () => {}, tellWorkEnded: () => {},
    },
    /** Whether the workflow or the contract this session works for goes on in it by itself. */
    private readonly isTakenUp: (sessionId: string) => boolean = () => false,
    /** Whether the assistant waits for this agent, also after a restart. */
    private readonly isWaitedFor: (session: SessionRecord) => boolean = () => false,
    /** Called when the reply of this turn, which the assistant was at on any machine, really goes on here. */
    private readonly wentOnHere: (turnId: string) => void = () => {},
  ) {}

  /** Whether `goOnWithJob` can be asked. */
  get hasStarted(): boolean {
    return this.cutOff !== undefined;
  }

  /** Once every reply that the end of GoodVibes cut off and that goes on has begun again. */
  get whenStarted(): Promise<void> {
    return this.started.promise;
  }

  /** Whether it isn't decided yet that the reply of this session, which the end of GoodVibes cut off, goes on. */
  isOpen(sessionId: string): boolean {
    return this.cutOff === undefined || this.cutOff.has(sessionId);
  }

  /** The turn that goes on with the reply of this one, which the end of GoodVibes cut off. It is there once GoodVibes has started. */
  async turnAfter(sessionId: string, turnId: string): Promise<string | undefined> {
    await this.started.promise;
    const reply = this.sink.isClosed() ? undefined : this.sink.replyOfTurn(sessionId, turnId);
    const next = reply && this.sink.sentAfter(reply);
    return goesOnAfterRestart(next) ? next?.turnId : undefined;
  }

  /**
   * What became of a call of the reply a restart cut off. GoodVibes' own agent reads it as the result of the call; a
   * program has a conversation of its own, so it is told when it goes on with the reply.
   */
  addResult(sessionId: string, text: string): void {
    this.foundOut.set(sessionId, [...(this.foundOut.get(sessionId) ?? []), text]);
  }

  /** `say` tells the user of this session something about what was cut off: after that, and before the session goes on. */
  sayFirst(sessionId: string, say: () => void): void {
    if (this.hasStarted) say();
    else this.toSay.set(sessionId, [...(this.toSay.get(sessionId) ?? []), say]);
  }

  /** Call once, when the daemon has started and before queued messages go out. */
  continueAfterStart(atStart: readonly CutOffTurn[]): void {
    const taken = new Set(this.takenOver.map(({ sessionId }) => sessionId));
    const cutOff = [...atStart.filter(({ sessionId }) => !taken.has(sessionId)), ...this.takenOver.splice(0)];
    this.cutOff = new Map(cutOff.map((turn) => [turn.sessionId, turn]));
    for (const turn of cutOff) this.goOnWhenFree(turn);
    for (const sessionId of [...this.toSay.keys()]) this.sayTo(sessionId);
    this.jobs.goOn();
    const hadReply = new Set(cutOff.map(({ sessionId }) => sessionId));
    for (const { sessionId, lastMessageId } of this.conversations.withBackgroundWork()) {
      if (!hadReply.has(sessionId)) this.continueBackgroundWork(sessionId, lastMessageId);
    }
    this.started.resolve();
  }

  /** The assistant goes on here with the reply it was writing on another machine, or here before it was clear that it is here. */
  takeOver(turn: CutOffTurn): void {
    this.sink.keepCutOffTurn(turn);
    if (!this.cutOff) {
      this.takenOver.push(turn);
      return;
    }
    this.cutOff.set(turn.sessionId, turn);
    this.goOnWhenFree(turn);
  }

  /** All or nothing: when GoodVibes ends in the middle of it, the next start does it all again. */
  private goOnWhenFree(turn: CutOffTurn): void {
    const { sessionId } = turn;
    this.engine.whenTurnsMayBegin(sessionId, this.sink.db.transaction(() => {
      // Until the assistant was back here, another machine went on with it.
      if (sessionId === ASSISTANT_CHAT_ID && !this.sink.endsWithReply(turn)) {
        this.settle(sessionId);
        return;
      }
      if (turn.asked !== undefined && turn.on === undefined) this.noteAsked(turn, turn.asked);
      if (this.jobs.stateOf(sessionId) === 'open') return;
      if (this.continueReply(turn)) this.settle(sessionId);
    }));
  }

  /**
   * Goes on with the reply of an agent that another machine waits for. Gives the reason when that can't be, which is
   * `otherwise` when no restart has cut the reply off.
   */
  goOnWithJob(session: SessionRecord, otherwise: string): string | undefined {
    const turn = this.cutOff?.get(session.id);
    const cutOff = turn && this.cutOffReply(turn);
    if (!cutOff || session.status !== 'idle' || !this.sink.endsWithReply(turn)) return otherwise;
    const refusal = this.jobRefusal(session, turn, cutOff);
    if (refusal !== undefined) {
      this.noteCutOff(turn, cutOff);
      return refusal;
    }
    if (!this.goOn(turn, cutOff)) return otherwise;
    this.settle(session.id);
    return undefined;
  }

  /**
   * A workflow or a contract goes on in this session with the reply that the end of GoodVibes cut off: `send` sends its
   * message, along with how often in a row that has happened. Gives the reason when that was too often, and sends nothing.
   */
  takeUp(sessionId: string, send: (continuation: TurnContinuation) => void): string | undefined {
    const turn = this.cutOff?.get(sessionId);
    const cutOff = turn && this.cutOffReply(turn);
    const crashes = cutOff?.crashes ?? 0;
    const refusal = crashes > MAX_IN_A_ROW ? endedTooOften(crashes) : undefined;
    if (refusal === undefined) send({ continuesReply: false, crashes });
    else if (turn) this.addNote(sessionId, `cut_off_${turn.turnId}`, refusal);
    this.settle(sessionId);
    return refusal;
  }

  /** What the other machine is told when its agent does not go on here. */
  private jobRefusal(session: SessionRecord, turn: CutOffTurn, { crashes }: CutOffReply): string | undefined {
    const restarted = 'GoodVibes was restarted there while the agent worked on this';
    if (!this.isSwitchedOn()) return `${restarted}, and ${SWITCHED_OFF} there.`;
    if (this.waitsForUser(turn)) {
      return `GoodVibes was restarted there while the agent waited for your answer to ${turn.asked}. Send a message and the agent goes on here.`;
    }
    if (crashes > MAX_IN_A_ROW) return `GoodVibes ended there ${crashes} times in a row while the agent worked on this.`;
    if (session.driverId !== 'native' && !this.hasConversationOf(session, turn)) {
      return `${restarted}, and its program can't go on with the conversation.`;
    }
    return undefined;
  }

  /** The reply of this session that was cut off goes on, or never will: no later start takes it up. */
  settle(sessionId: string): void {
    const turn = this.cutOff?.get(sessionId);
    if (!turn) return;
    this.cutOff?.delete(sessionId);
    this.sink.settleCutOffTurn(turn.turnId);
    this.settled.get(sessionId)?.resolve();
    this.settled.delete(sessionId);
  }

  /** Until it is decided whether a reply of this session goes on that the end of GoodVibes cut off. When it does, the session is at work again by then. */
  async untilSettled(sessionId: string): Promise<void> {
    await this.started.promise;
    if (!this.isOpen(sessionId)) return;
    const settled = this.settled.get(sessionId) ?? Promise.withResolvers<void>();
    this.settled.set(sessionId, settled);
    await settled.promise;
  }

  /** The program of a session that waits for its background work is gone, and the work with it. */
  continueBackgroundWork(sessionId: string, lastMessageId: string): void {
    this.engine.whenTurnsMayBegin(sessionId, () => this.continueBackgroundWorkNow(sessionId, lastMessageId));
  }

  private continueBackgroundWorkNow(sessionId: string, lastMessageId: string): void {
    const session = this.idleSession(sessionId);
    if (!session) return;
    const [last, ...since] = this.sink.newestMessages(sessionId, (message) => message.id === lastMessageId);
    // A reply the user stopped, or one that failed, is not taken up by itself.
    if (last?.id !== lastMessageId || last.deliveryState !== 'sent' || since.some((message) => message.role === 'user')) return;
    const conversation = this.conversations.endingWith(sessionId, lastMessageId)?.conversation;
    if (conversation?.isWorkStopped || !conversation?.resume.backgroundWork?.some(bringsResult)) return;
    const now = Date.now();
    const recent = (this.takenUp.get(sessionId) ?? []).filter((at) => at > now - IN_A_ROW_MS);
    const isTooOften = recent.length >= MAX_IN_A_ROW;
    if (!isTooOften && this.mayGoOn(session) && this.conversationOf(session, lastMessageId)) {
      const goOn = (): boolean => this.engine.continueWork(
        sessionId, CONTINUE_BACKGROUND_WORK, { explicitOwnerTurn: false, beganByItself: false }, { continuesReply: false, crashes: 0 },
        goingOn('The work in the background was cut off, and the agent goes on with it'),
      );
      if (this.chats.goOn(sessionId, undefined, goOn)) this.takenUp.set(sessionId, [...recent, now]);
      return;
    }
    const reason = !this.isSwitchedOn() ? 'off' : isTooOften ? 'often' : 'other';
    const why = {
      off: `and ${SWITCHED_OFF}`,
      often: `${recent.length + 1} times within five minutes, so the agent does not go on by itself until GoodVibes is restarted`,
      other: 'and the agent does not go on by itself',
    }[reason];
    // Every start looks again and may find another reason. The session says each of them once, and the chat hears once that nothing goes on.
    const noteId = `work_ended_${lastMessageId}`;
    const isTold = this.sink.listNotes(sessionId).some(({ id }) => id.startsWith(noteId));
    this.sink.db.transaction(() => {
      this.say(sessionId, `${noteId}_${reason}`, `The agent's work in the background ended before it was done, ${why}.`);
      if (!isTold) this.chats.tellWorkEnded(sessionId, last.turnId ?? last.id);
    })();
  }

  /** Tells the user in the session why nothing goes on there, and how it does when no message waits that the agent goes on with. */
  private say(sessionId: string, id: string, why: string): void {
    if (this.sink.listQueued(sessionId).length > 0) {
      this.addNote(sessionId, id, why);
      return;
    }
    const last = this.sink.lastMessage(sessionId, ({ isUnasked }) => !isUnasked);
    const isUnanswered = last?.role === 'user' && !last.ownTurn && !last.happened;
    this.addNote(sessionId, id, `${why} ${isUnanswered ? 'Your last message has no answer yet. Write again and the agent goes on.' : 'Send a message and the agent goes on.'}`);
  }

  private addNote(sessionId: string, id: string, text: string): void {
    this.engine.addNote({ sessionId, id, text, tone: 'plain' });
  }

  /** The question is gone with the restart. */
  private noteAsked(turn: CutOffTurn, asked: string): void {
    const { sessionId, turnId } = turn;
    const why = `GoodVibes was restarted while the agent waited for your answer to ${asked}.`;
    const cutOff = this.cutOffReply(turn);
    if (cutOff && this.goesOnByItself(turn, cutOff)) this.addNote(sessionId, `asked_${turnId}`, `${why} It asks again if it still needs that.`);
    else if (this.isTakenUp(sessionId)) this.addNote(sessionId, `asked_${turnId}`, why);
    else this.say(sessionId, `asked_${turnId}`, why);
  }

  /** Why a reply that was cut off does not go on by itself. */
  private noteCutOff(turn: CutOffTurn, { prompt, crashes }: CutOffReply): void {
    const { sessionId, turnId, asked, on, isBack } = turn;
    // What it asked is said already. After a newer message the reply is not waited for any more.
    if ((asked !== undefined && on === undefined) || !this.sink.endsWithReply(turn)) return;
    const id = `cut_off_${turnId}`;
    const before = on === undefined ? 'GoodVibes was restarted' : isBack ? `${on} couldn't be reached for a while` : `${on} went off`;
    if (isCompactCommand(prompt)) {
      this.addNote(sessionId, id, `${before} while the chat was being shortened, so that may not be done. Shorten it again if it is still needed.`);
    } else if (!this.isSwitchedOn()) {
      this.say(sessionId, id, `${before} during this reply, and ${SWITCHED_OFF}.`);
    } else if (crashes > MAX_IN_A_ROW) {
      this.say(sessionId, id, endedTooOften(crashes));
    } else {
      this.say(sessionId, id, `${before} during this reply, and the reply does not go on by itself.`);
    }
  }

  /** False when that is left to the workflow or contract the session works for: `takeUp` does it. */
  private continueReply(turn: CutOffTurn): boolean {
    // It goes on when the user resumes the session.
    if (this.engine.isCutOffByPause(turn.sessionId)) return true;
    const cutOff = this.cutOffReply(turn);
    if (!cutOff) return true;
    if (this.goesOnByItself(turn, cutOff)) {
      this.goOn(turn, cutOff);
      return true;
    }
    if (this.isTakenUp(turn.sessionId)) return false;
    this.noteCutOff(turn, cutOff);
    this.chats.tellCutOff(turn.sessionId, turn.turnId);
    return true;
  }

  private goesOnByItself(turn: CutOffTurn, { crashes, prompt }: CutOffReply): boolean {
    return crashes <= MAX_IN_A_ROW && !isCompactCommand(prompt) && this.canContinue(turn);
  }

  private cutOffReply(turn: CutOffTurn): CutOffReply | undefined {
    const messages = this.sink.listMessages(turn.sessionId);
    const at = messages.findIndex((message) => message.id === turn.assistantMessageId);
    const reply = messages[at];
    const prompt = messages.slice(0, Math.max(at, 0)).findLast((message) => message.role === 'user');
    if (!reply || !prompt) return undefined;
    return {
      to: messages.find((message) => message.role === 'user' && message.turnId === turn.turnId) ?? prompt,
      reply,
      prompt: prompt.content,
      crashes: turn.isStopped ? 0 : (turn.continuation?.crashes ?? 0) + 1,
    };
  }

  private goOn(turn: CutOffTurn, { to, reply, crashes }: CutOffReply): boolean {
    const { sessionId, on, asked, isBack = false } = turn;
    const foundOut = this.sink.getSession(sessionId)?.driverId === 'native' ? [] : this.foundOut.get(sessionId) ?? [];
    this.foundOut.delete(sessionId);
    return this.chats.goOn(sessionId, { to, reply }, () => {
      this.sayTo(sessionId);
      const continuation = { continuesReply: true, crashes };
      const beside = this.sink.callsOfTurn(sessionId, turn.turnId).filter((call) => call.goesOn && call.isCutOff);
      const text = [
        on === undefined ? CONTINUE_REPLY : continueHere(on, isBack),
        ...(beside.length === 0 ? [] : [cutOffToo(beside.map(({ label }) => label))]),
        // Those of another machine are only there.
        ...(on === undefined ? this.sink.takeCutOffCodemodeRuns(sessionId, reply.createdAt).map(({ id, code }) => `This script of codemode was cut off. ${goOnWithRun(id)}\n\n${code}`) : []),
        ...(asked === undefined ? [] : [stillNeeded(asked)]),
        ...foundOut,
      ].join('\n\n');
      const goesOn = this.engine.continueWork(sessionId, text, turn, continuation, on === undefined ? WORK_GOES_ON : {
        source: 'machine', text: isBack ? `${on} couldn't be reached for a while, so the reply goes on anew` : `${on} can't be reached any more, so the reply goes on here`, goesOn: true,
      });
      // Machines that can't see each other may both go on with it, whatever has cut it off.
      if (goesOn && sessionId === ASSISTANT_CHAT_ID) this.wentOnHere(turn.turnId);
      return goesOn;
    });
  }

  private sayTo(sessionId: string): void {
    const saying = this.toSay.get(sessionId) ?? [];
    this.toSay.delete(sessionId);
    for (const say of saying) say();
  }

  /** What it asked has gone unanswered, and the user hasn't written to it since. So it is for them to go on. */
  private waitsForUser(turn: CutOffTurn): boolean {
    return turn.asked !== undefined && turn.on === undefined && !this.sink.hasWrittenSinceOpenCard(turn);
  }

  private canContinue(turn: CutOffTurn): boolean {
    const session = this.waitsForUser(turn) ? undefined : this.idleSession(turn.sessionId);
    if (!session || !this.mayGoOn(session)) return false;
    // A program here reads the whole chat first, and asks again what it still needs to know.
    if (turn.on !== undefined) return true;
    // A program has to have had the prompt, and still be the one the session uses.
    if (session.driverId !== 'native' && !this.hasConversationOf(session, turn)) return false;
    // The other machine has what became of its job.
    return turn.explicitOwnerTurn || this.jobs.stateOf(session.id) === undefined;
  }

  isSwitchedOn(): boolean {
    return isSwitchOn(CONTINUE_AFTER_RESTART, this.sink.getSetting<unknown>(CONTINUE_AFTER_RESTART.key, undefined));
  }

  private idleSession(sessionId: string): SessionRecord | undefined {
    const session = this.sink.getSession(sessionId);
    return session?.status === 'idle' && !this.engine.isCutOffByPause(sessionId) ? session : undefined;
  }

  private mayGoOn(session: SessionRecord): boolean {
    if (!this.isSwitchedOn()) return false;
    // Nobody waits any more for the answer to a channel, an agent or a workflow step.
    const isFromChannel = this.engine.getSessionOverrides(session.id)?.turnInputParty?.party === 'other';
    return !isFromChannel && (!this.sink.isAgentSession(session.id) || this.isWaitedFor(session));
  }

  /** Whether the session can go on in the conversation of this reply, which ends with it or with what was written into it. */
  private hasConversationOf(session: SessionRecord, { assistantMessageId }: CutOffTurn): boolean {
    return this.sink.newestMessages(session.id, ({ id }) => id === assistantMessageId)
      .some(({ id }) => this.conversationOf(session, id) !== undefined);
  }

  /** The conversation that ends with this message, if the session can still go on in it. */
  private conversationOf(session: SessionRecord, lastMessageId: string): ReopenableConversation | undefined {
    const found = this.conversations.endingWith(session.id, lastMessageId);
    if (!found) return undefined;
    const agent = this.engine.getSessionOverrides(session.id)?.acpAgentId;
    const isSame = session.driverId === 'acp' && !agent
      ? found.program.startsWith('acp')
      : found.program === programKey(session.driverId, agent);
    return isSame && this.canGoOnIn(session, found.conversation) ? found.conversation : undefined;
  }
}
