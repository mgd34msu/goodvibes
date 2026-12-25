/**
 * Goes on with what outside programs were doing when GoodVibes or the program ended: a reply that was cut
 * off, and work left in the background whose result the program waits for. A reply of GoodVibes' own agent goes
 * on when a chat waits for it.
 */
import { CONTINUE_AFTER_RESTART, isSwitchOn, programKey, type SessionRecord } from '@goodvibes/contracts';
import { bringsResult, isCompactCommand } from '@goodvibes/driver-core';
import type { CutOffTurn, EventSink, SessionEngine } from '@goodvibes/kernel';
import type { ChannelReplies } from './channel-replies.ts';
import type { DriverConversations, ReopenableConversation } from './driver-reopen.ts';

const CONTINUE_REPLY =
  'GoodVibes was restarted while you were replying. Go on with that reply. What you had started by then may be done, half done or still at work: look before you do anything again that changes something, and if you cannot find out, tell me and leave it.';
const CONTINUE_BACKGROUND_WORK = 'Your work in the background is gone: it was ended before it had finished. See how far it came, and begin anew with whatever of it the task still calls for.';

/** Work that ends GoodVibes or its program each time is not taken up for ever. */
const MAX_IN_A_ROW = 3;
const IN_A_ROW_MS = 5 * 60_000;

export class CutOffWork {
  /** When the work a program lost was taken up again, by session. */
  private readonly takenUp = new Map<string, readonly number[]>();

  constructor(
    private readonly engine: SessionEngine,
    private readonly sink: EventSink,
    private readonly conversations: DriverConversations,
    /** Whether the account of the session takes messages and has this conversation. */
    private readonly canGoOnIn: (session: SessionRecord, conversation: ReopenableConversation) => boolean,
    /** Whether a session here worked on something for another of the user's machines. */
    private readonly isJobOfAnother: (sessionId: string) => boolean = () => false,
    /** Has what the session goes on with said where the reply to `cutOff`, or what it was at work on, was to be said. */
    private readonly chats: Pick<ChannelReplies, 'goOn' | 'isAwaited' | 'tellCutOff'> = {
      goOn: (_sessionId, _cutOff, send) => send(), isAwaited: () => false, tellCutOff: () => {},
    },
  ) {}

  /** Call once, when the daemon has started and before queued messages go out. */
  continueAfterStart(cutOff: readonly CutOffTurn[]): void {
    const running = new Set(cutOff.map((turn) => turn.sessionId));
    for (const turn of cutOff) this.continueReply(turn);
    for (const { sessionId, lastMessageId } of this.conversations.withBackgroundWork()) {
      if (!running.has(sessionId)) this.continueBackgroundWork(sessionId, lastMessageId);
    }
  }

  /** The program of a session that waits for its background work is gone, and the work with it. */
  continueBackgroundWork(sessionId: string, lastMessageId: string): void {
    const session = this.sessionToContinue(sessionId);
    if (!session) return;
    const messages = this.sink.listMessages(sessionId);
    const last = messages.findIndex((message) => message.id === lastMessageId);
    // A reply the user stopped, or one that failed, is not taken up by itself.
    if (messages[last]?.deliveryState !== 'sent' || messages.slice(last + 1).some((message) => message.role === 'user')) return;
    const conversation = this.conversationOf(session, lastMessageId);
    if (conversation?.isWorkStopped || !conversation?.resume.backgroundWork?.some(bringsResult)) return;
    const now = Date.now();
    const recent = (this.takenUp.get(sessionId) ?? []).filter((at) => at > now - IN_A_ROW_MS);
    if (recent.length >= MAX_IN_A_ROW) return;
    if (this.chats.goOn(sessionId, undefined, () => this.engine.continueWork(sessionId, CONTINUE_BACKGROUND_WORK, false, { continuesReply: false, crashes: 0 }))) {
      this.takenUp.set(sessionId, [...recent, now]);
    }
  }

  private continueReply(turn: CutOffTurn): void {
    const { sessionId } = turn;
    // It goes on when the user resumes the session.
    if (this.engine.isCutOffByPause(sessionId)) return;
    const messages = this.sink.listMessages(sessionId);
    const at = messages.findIndex((message) => message.id === turn.assistantMessageId);
    const reply = messages[at];
    const prompt = messages.slice(0, Math.max(at, 0)).findLast((message) => message.role === 'user');
    if (!reply || !prompt) return;
    const to = messages.find((message) => message.role === 'user' && message.turnId === turn.turnId) ?? prompt;
    const crashes = turn.isStopped ? 0 : (turn.continuation?.crashes ?? 0) + 1;
    if (crashes <= MAX_IN_A_ROW && !isCompactCommand(prompt.content) && this.canContinue(turn, to.id)) {
      this.chats.goOn(sessionId, { to, reply }, () => this.engine.continueWork(sessionId, CONTINUE_REPLY, turn.explicitOwnerTurn, { continuesReply: true, crashes }));
    } else {
      this.chats.tellCutOff(sessionId, to.id, turn.turnId);
    }
  }

  private canContinue(turn: CutOffTurn, messageId: string): boolean {
    // What it asked has gone unanswered, so it is for the user to go on.
    const session = turn.isAsking ? undefined : this.sessionToContinue(turn.sessionId);
    if (!session) return false;
    // A reply of GoodVibes' own agent goes on for a chat, where nobody sees that it was cut off. A program has to
    // have had the prompt, and still be the one the session uses.
    if (session.driverId === 'native' ? !this.chats.isAwaited(session.id, messageId) : !this.conversationOf(session, turn.assistantMessageId)) return false;
    // The other machine hears that this one was restarted, and decides what becomes of it.
    return turn.explicitOwnerTurn || !this.isJobOfAnother(session.id);
  }

  private sessionToContinue(sessionId: string): SessionRecord | undefined {
    if (!isSwitchOn(CONTINUE_AFTER_RESTART, this.sink.getSetting<unknown>(CONTINUE_AFTER_RESTART.key, undefined))) return undefined;
    const session = this.sink.getSession(sessionId);
    if (!session || session.status !== 'idle' || this.engine.isCutOffByPause(sessionId)) return undefined;
    // Nobody waits any more for the answer to a channel, an agent or a workflow step.
    const isFromChannel = this.engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other';
    return isFromChannel || this.sink.isAgentSession(sessionId) ? undefined : session;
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
