/** What is written into a reply while it runs: the agent takes it in and goes on with its work, and the reply goes on below it in the chat. */
import {
  CHAT_IS_CLOSED,
  joinSpoken,
  noSuchChat,
  type AttachmentRecord,
  type Happened,
  type MessageRecord,
  type SessionRecord,
} from '@goodvibes/contracts';
import { withNotes } from '@goodvibes/contracts/message-notes';
import { programCommand, SteerNotPossibleError, type DriverSession } from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';
import { withAttachedFiles, withAttachedTexts } from './attachment-files.ts';
import type { ActiveDriverSessionEntry, DaemonContext } from './daemon-context.ts';
import { asHistory } from './unprompted-turns.ts';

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
 * What became of it: it is in the reply under this id. Or that reply is just ending, or a hook asks the user before the
 * reply to it, so that the message comes after it.
 * Or the program can't take anything in now.
 */
export type IntoReply = { readonly messageId: string } | 'ends' | 'not-possible';

type Daemon = Pick<
  DaemonContext,
  'activeDriverSessions' | 'answersInCalls' | 'askedReplies' | 'dataDir' | 'getActiveTurnSignal' | 'idleDriverSessions' | 'live' | 'nativeDriver' | 'pausedFleetSessions'
  | 'resolveSessionCwd' | 'runPreTurnHooksForSteer'
>;

/** A message that an outside program was given in the middle of its reply. */
interface Given {
  readonly steerId: string;
  /** The message in the chat it is, or the rest of. */
  readonly id: string;
  /** What the assistant had written by itself, and went with it. */
  readonly own: readonly string[];
  /** Puts it into the chat, unless it stands there. */
  readonly store: () => void;
}

/** Stands before a message in the history of a program that was given it, and stopped before it showed that it had read it. */
export const MAY_BE_READ = '[The user wrote this while you were at work. You may have read it already.]';

export class IntoReplies {
  /** The turns that GoodVibes' own agent is at work on, each with what gives it a message. */
  private readonly begun = new Map<string, DriverSession>();
  /** Messages for turns the agent is not at work on yet, by their ids. They are in the chat already. */
  private readonly early = new Map<string, Map<string, (agent: DriverSession) => Promise<void>>>();
  /** What outside programs were given in the middle of a turn and have not been seen to read. */
  private readonly unread = new Map<string, readonly Given[]>();

  constructor(
    private readonly sink: EventSink,
    private readonly daemon: () => Daemon,
  ) {
    sink.subscribe(({ event }) => {
      if (event.type !== 'turn.completed' && event.type !== 'turn.cancelled' && event.type !== 'turn.failed') return;
      this.begun.delete(event.turnId);
      this.early.delete(event.turnId);
      this.unread.delete(event.turnId);
    });
  }

  /** GoodVibes' own agent is at work on this turn from now on, and gets what was written since the message it answers. */
  begins({ sessionId, turnId, userMessageId }: { readonly sessionId: string; readonly turnId: string; readonly userMessageId: string }, agent: DriverSession): void {
    this.begun.set(turnId, agent);
    const early = this.early.get(turnId) ?? new Map<string, (to: DriverSession) => Promise<void>>();
    this.early.delete(turnId);
    const [asked, ...since] = this.sink.newestMessages(sessionId, ({ id }) => id === userMessageId);
    const own = asked?.id === userMessageId ? since.filter(({ unasked }) => unasked) : [];
    const inChat = new Map([
      ...own.map((message) => [message.id, (to: DriverSession) => this.giveOwn(message, to)] as const),
      ...early,
    ]);
    const order = new Map(since.map(({ id }, i) => [id, i]));
    // The reply can only have ended by now, and then the message stands below it like any that got no answer.
    for (const [, give] of [...inChat].sort(([a], [b]) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity))) void give(agent).catch(() => {});
  }

  private async giveOwn({ id, content }: Pick<MessageRecord, 'id' | 'content'>, agent: DriverSession): Promise<void> {
    await agent.steer?.(content, [], false, undefined, { messageId: id, written: '', isOwn: true, onAccepted: () => {} });
  }

  /**
   * The assistant has just written this by itself. When a reply runs in its chat, the agent at work on that knows of it before
   * it reads what the user writes next: GoodVibes' own at once, an outside program with the next message that goes to it.
   */
  saidByItself(message: Pick<MessageRecord, 'id' | 'sessionId' | 'content'>): void {
    const { id, sessionId } = message;
    const turnId = this.sink.getSession(sessionId)?.activeTurnId;
    if (!turnId) return;
    const agent = this.begun.get(turnId);
    if (agent) {
      // A reply that takes nothing in any more is just ending. The message stands below it, and is read with the next one.
      void this.giveOwn(message, agent).catch(() => {});
      return;
    }
    // One that is only being started is told of the whole chat.
    const program = this.daemon().activeDriverSessions.get(sessionId);
    if (!program || program.session.driverId === 'native') return;
    program.untold = [...program.untold ?? [], id];
    this.remember(sessionId, program);
  }

  /** An outside program has read these of the messages that went into this reply, or all of them. Until then it is told of them again with the next message. */
  hasRead({ sessionId, turnId }: { readonly sessionId: string; readonly turnId: string }, program: ActiveDriverSessionEntry, steerIds?: readonly string[]): void {
    const given = this.unread.get(turnId) ?? [];
    const read = given.filter(({ steerId }) => steerIds?.includes(steerId) ?? true);
    if (read.length === 0) return;
    // It can have read one before it said that it has it. What it says from now on stands below that one.
    if (steerIds) for (const { store } of read) store();
    const left = given.filter((each) => !read.includes(each));
    this.unread.set(turnId, left);
    program.untold = program.untold?.filter((id) => left.some((each) => each.id === id) || !read.some((each) => each.id === id || each.own.includes(id)));
    const last = read.findLast(({ id }) => this.sink.aboutMessage(id)?.sessionId === sessionId);
    if (last) this.knowsThrough(sessionId, program, last.id);
    this.remember(sessionId, program);
  }

  /** What the reply goes on in can be newer. */
  private knowsThrough(sessionId: string, program: ActiveDriverSessionEntry, id: string): void {
    const isNewer = this.sink.newestMessages(sessionId, (message) => message.id === id).slice(1).some((message) => message.id === program.seenThrough);
    if (!isNewer) program.seenThrough = id;
  }

  /** Also a restart in the middle of the reply doesn't lose what its program has still to be told. */
  private remember(sessionId: string, program: ActiveDriverSessionEntry): void {
    if (program.seenThrough !== undefined) this.daemon().idleDriverSessions.remember(sessionId, program);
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
    // You are asked before the reply to it, which comes after this one.
    if (hook.asks) return 'ends';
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
    const onTheirWay = this.unread.get(turnId)?.flatMap(({ own }) => own);
    // One of the program's own commands goes alone.
    const own = isNative || programCommand(written) ? [] : (activeDriverSessions.get(sessionId)?.untold ?? []).flatMap((id) => {
      const message = onTheirWay?.includes(id) ? undefined : sink.getMessage(id);
      return message?.unasked ? [message] : [];
    });
    const first = [...own.map((message) => asHistory(message, turnId).content), ...(ofCall ? [ofCall] : [])];
    const prompt = happened ? [...first, ready.text].join('\n\n') : withNotes(first, ready.text);
    let storedAs: string | undefined;
    const store = (): string => {
      // The chat shows what the user wrote, as with a message of its own, and not what the hooks made of it.
      storedAs ??= this.store({ sessionId, messageId, goesOnWith, happened, content, attachments });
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
          this.early.set(turnId, new Map([...this.early.get(turnId) ?? [], [messageId, giveTo]]));
        }
      } else {
        const program = activeDriverSessions.get(sessionId);
        if (!program?.session.steer) return 'not-possible';
        const given: Given = { steerId: messageId, id: goesOnWith ?? messageId, own: own.map(({ id }) => id), store };
        this.unread.set(turnId, [...this.unread.get(turnId) ?? [], given]);
        const untold = program.untold ?? [];
        program.untold = [...untold.filter((id) => id !== given.id), given.id];
        try {
          await program.session.steer(
            prompt,
            ready.files,
            true,
            // What is set for another model waits for the message that runs on it.
            session.model === program.model ? session.options : undefined,
            { messageId, written, endsText: isSpoken, onAccepted: () => { store(); } },
          );
        } catch (err) {
          this.unread.set(turnId, (this.unread.get(turnId) ?? []).filter((each) => each !== given));
          if (!untold.includes(given.id)) program.untold = program.untold.filter((id) => id !== given.id);
          throw err;
        }
        const id = store();
        // The reply can have come to its end before it said that it has the message.
        if (!program.untold.includes(id)) this.knowsThrough(sessionId, program, id);
        this.remember(sessionId, program);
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
