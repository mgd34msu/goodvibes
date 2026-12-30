/** What is written into a reply while it runs: the agent takes it in and goes on with its work, and the reply goes on below it in the chat. */
import {
  CHAT_IS_CLOSED,
  joinSpoken,
  noSuchChat,
  type AttachmentRecord,
  type Happened,
  type SessionRecord,
} from '@goodvibes/contracts';
import { SteerNotPossibleError, type DriverSession } from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import { withAttachedFiles, withAttachedTexts } from './attachment-files.ts';
import type { DaemonContext } from './daemon-context.ts';

export interface MessageIntoReply {
  readonly sessionId: string;
  readonly content: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
  /** The id it gets in the chat. */
  readonly messageId: string;
  /** It is the rest of this message, and both become one. */
  readonly goesOnWith?: string | undefined;
  /** The user didn't write it: it tells GoodVibes' own agent what has happened. Every other program is told after its reply. */
  readonly happened?: Happened | undefined;
  /** Throws once the reply was stopped. */
  readonly assertNotStopped: () => void;
}

/**
 * What became of it: it is in the reply under this id. Or that reply is just ending, so that the message comes after it.
 * Or the program can't take anything in now.
 */
export type IntoReply = { readonly messageId: string } | 'ends' | 'not-possible';

type Daemon = Pick<
  DaemonContext,
  'activeDriverSessions' | 'answersInCalls' | 'askedReplies' | 'dataDir' | 'getActiveTurnSignal' | 'live' | 'nativeDriver' | 'pausedFleetSessions'
  | 'resolveSessionCwd' | 'runPreTurnHooksForSteer'
>;

export class IntoReplies {
  /** The turns that GoodVibes' own agent is at work on, each with what gives it a message. */
  private readonly begun = new Map<string, DriverSession>();
  /** Messages for turns the agent is not at work on yet. They are in the chat already. */
  private readonly early = new Map<string, Array<(agent: DriverSession) => Promise<void>>>();

  constructor(
    private readonly sink: EventSink,
    private readonly daemon: () => Daemon,
  ) {
    sink.subscribe(({ event }) => {
      if (event.type !== 'turn.completed' && event.type !== 'turn.cancelled' && event.type !== 'turn.failed') return;
      this.begun.delete(event.turnId);
      this.early.delete(event.turnId);
    });
  }

  /** GoodVibes' own agent is at work on this turn from now on, and gets what was written since the message it answers. */
  begins(turnId: string, agent: DriverSession): void {
    this.begun.set(turnId, agent);
    const early = this.early.get(turnId) ?? [];
    this.early.delete(turnId);
    // The reply can only have ended by now, and then the message stands below it like any that got no answer.
    for (const give of early) void give(agent).catch(() => {});
  }

  /** The running chat whose reply may take something in. */
  private takesIn(sessionId: string, isRest: boolean): SessionRecord | undefined {
    const { activeDriverSessions, askedReplies, pausedFleetSessions } = this.daemon();
    const session = this.sink.getSession(sessionId);
    if (!session?.activeTurnId || pausedFleetSessions.has(sessionId)) return undefined;
    if (session.driverId !== 'native') {
      return session.status === 'running' && activeDriverSessions.get(sessionId)?.session.steer ? session : undefined;
    }
    // Half of a spoken sentence is answered anew with the other half.
    if (isRest || (session.status !== 'running' && session.status !== 'waiting_approval')) return undefined;
    // A program that asked for a reply wants the one to its request.
    const isAsked = [...askedReplies.keys()].some((id) => this.sink.getMessage(id)?.turnId === session.activeTurnId);
    return isAsked ? undefined : session;
  }

  /** Gives a message to the reply that runs in its chat. */
  async put({ sessionId, content, attachments = [], messageId, goesOnWith, happened, assertNotStopped }: MessageIntoReply): Promise<IntoReply> {
    const { sink } = this;
    const { activeDriverSessions, answersInCalls, dataDir, getActiveTurnSignal, live, nativeDriver, resolveSessionCwd, runPreTurnHooksForSteer } = this.daemon();
    const isRest = goesOnWith !== undefined;
    const before = this.takesIn(sessionId, isRest);
    if (!before) return 'not-possible';
    const isNative = before.driverId === 'native';
    if (happened && !isNative) return 'not-possible';
    const hook = await runPreTurnHooksForSteer({ sessionId, cwd: resolveSessionCwd(sessionId), prompt: content });
    assertNotStopped();
    if (!hook.allowed) throw new Error(hook.reason ?? 'Steer blocked by pre-turn hook');
    const written = hook.prompt;
    const ofReply = getActiveTurnSignal(sessionId);
    const window = nativeDriver?.contextWindows.resolve(before.model ?? 'default').tokens;
    const read = isNative
      ? withAttachedTexts(dataDir, sessionId, { content: written, attachments }, window, ofReply)
        .then((message) => ({ text: message.content, files: message.attachments ?? [] }))
      : withAttachedFiles(dataDir, sessionId, written, attachments, ofReply);
    // Without the reply it was meant for, it becomes a message of its own, which is made ready anew.
    const ready = await read.catch((err: unknown) => {
      if (!ofReply?.aborted) throw err;
      return undefined;
    });
    assertNotStopped();
    if (live.daemonStopped || sink.isClosed()) throw new Error('GoodVibes is stopping.');
    const now = sink.getSession(sessionId);
    if (!now) throw noSuchChat();
    if (now.status === 'closed') throw new Error(CHAT_IS_CLOSED);
    const session = this.takesIn(sessionId, isRest);
    const turnId = session?.activeTurnId;
    if (!ready || !session || !turnId || session.driverId !== before.driverId) return 'not-possible';

    const isSpoken = answersInCalls.isSpoken(messageId);
    const ofCall = answersInCalls.noteFor({ session, turnId, userMessageId: messageId }, false);
    const prompt = ofCall ? `${ofCall}\n\n${happened ? '' : '[User Request]\n'}${ready.text}` : ready.text;
    let storedAs: string | undefined;
    const store = (): string => {
      storedAs ??= this.store({ sessionId, messageId, goesOnWith, happened, content: written, attachments });
      return storedAs;
    };
    const giveTo = async (agent: DriverSession): Promise<void> => {
      await agent.steer?.(prompt, ready.files, true, undefined, {
        messageId, written: happened ? '' : written, endsText: isSpoken, isNews: happened !== undefined, onAccepted: () => { store(); },
      });
    };
    try {
      if (isNative) {
        const agent = this.begun.get(turnId);
        if (agent && !agent.steer) return 'not-possible';
        if (agent) {
          await giveTo(agent);
        } else {
          store();
          this.early.set(turnId, [...this.early.get(turnId) ?? [], giveTo]);
        }
      } else {
        const program = activeDriverSessions.get(sessionId);
        await program?.session.steer?.(
          prompt,
          ready.files,
          true,
          // What is set for another model waits for the message that runs on it.
          session.model === program.model ? session.options : undefined,
          { messageId, written, endsText: isSpoken, onAccepted: () => { store(); } },
        );
        const id = store();
        // What it goes on in is newer when it has read the message by now.
        if (program && sink.lastMessage(sessionId)?.id === id) program.seenThrough = id;
      }
    } catch (err) {
      // Only what cannot join the running reply becomes a message of its own.
      if (!(err instanceof SteerNotPossibleError)) throw err;
      return isNative ? 'ends' : 'not-possible';
    }
    return { messageId: store() };
  }

  private store({ sessionId, messageId, goesOnWith, happened, content, attachments = [] }: Omit<MessageIntoReply, 'assertNotStopped'>): string {
    const { sink } = this;
    const session = sink.isClosed() ? undefined : sink.getSession(sessionId);
    if (this.daemon().live.daemonStopped || !session) throw noSuchChat();
    const now = Date.now();
    const begun = goesOnWith === undefined ? undefined : sink.getMessage(goesOnWith);
    if (begun) {
      sink.commit([{ event: { type: 'message.upserted', message: { ...begun, content: joinSpoken([begun.content, content]), updatedAt: now } }, sessionId }]);
      return begun.id;
    }
    sink.commit(sink.asNewestMessage({
      id: messageId,
      sessionId,
      // An outside program can have ended its reply before it said that it has the message.
      ...(session.activeTurnId ? { turnId: session.activeTurnId } : {}),
      role: 'user',
      content,
      ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
      ...(happened ? { happened } : {}),
      driverId: session.driverId,
      deliveryState: 'sent',
      createdAt: now,
      updatedAt: now,
    }));
    return messageId;
  }
}
