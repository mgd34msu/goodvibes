/**
 * What OpenCode 1 does between two messages: when a helper has reported, OpenCode writes a message into the
 * conversation and answers it, and in OpenCode's own app the user can write one. That is kept until there is a
 * turn to show it in.
 */
import { ownTurnName, type OwnTurnCause, type OwnTurnResult } from '@goodvibes/contracts';
import {
  doneOrAborted,
  SILENCE_LIMIT_MS,
  type DriverOwnTurnContent,
  type DriverSessionOptions,
  type DriverTurnUsage,
  type DriverTypedMessage,
} from '@goodvibes/driver-core';
import { openOpenCodeEvents, type OpenCodeEvent } from './event-stream.ts';
import { openCodeMessage, type OpenCodeMessage } from './message-pages.ts';
import { isCutShort, MISSED_MESSAGES, readMessagesFrom, readOpenRequests } from './missed-events.ts';
import { typedIn } from './message-ownership.ts';
import { addOpenCodeStepUsage, pause, reopenDelayMs, withAnswerLimit, withOpeningLimit, type OpenCodeServer } from './session-controls.ts';
import { TypedMeanwhile } from './concurrent-user-input.ts';

type Fields = Readonly<Record<string, unknown>>;

/** How long OpenCode may take to begin the answer to a message of its own. */
const BEGIN_WAIT_MS = 10_000;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

type Deferred = ReturnType<typeof Promise.withResolvers<void>>;

interface OwnReply {
  /** The message it answers, which is not from GoodVibes. */
  readonly messageId: string;
  readonly kept: OpenCodeEvent[];
  /** OpenCode has begun to answer; before that it can still leave it. */
  hasBegun: boolean;
  /** Resolves when it has, or when it leaves it. */
  readonly begun: Deferred;
  /** Something of the answer has come. */
  isAnswer?: boolean;
  /** A turn was asked for to show it in. */
  isAsked?: boolean;
  isOver: boolean;
  over: Deferred;
  /** OpenCode does not work on it any more, and it has no end. */
  isCut?: boolean;
  /** Takes each further event once the reply is shown. */
  show?: (event: OpenCodeEvent) => void;
}

/** A reply as it is shown: the events so far and those that come. */
export interface ShownOwnReply {
  /** The first message it answers. */
  readonly messageId: string;
  readonly events: ReadableStream<Uint8Array>;
  /** Whether OpenCode has said that it is done. */
  readonly isOver: () => boolean;
  readonly isCut: () => boolean;
}

interface Helper {
  readonly name?: string | undefined;
  readonly callId?: string | undefined;
}

export class OpenCodeOwnReplies {
  private stream: AbortController | undefined;
  /** The one the stream comes over now. */
  private connection: AbortController | undefined;
  /** What happened while the stream was not open has not been read yet. */
  private isCutOff = false;
  /** Set while a turn begins, which listens itself. */
  private meanwhile: TypedMeanwhile | undefined;
  /** The user's messages that were read last, when OpenCode had not begun to answer them. */
  private unanswered: readonly OpenCodeMessage[] = [];
  private own: OwnReply | undefined;
  /** The user wants to see nothing of what it does now. Resolves at the end of that. */
  private skipped: (Deferred & Pick<OwnReply, 'messageId'>) | undefined;
  private readonly helpers = new Map<string, Helper>();
  /** The messages OpenCode wrote; it sends each again when it adds something to it. */
  private readonly written = new Set<string>();
  /** The steps of replies nobody saw, whose use has been told. */
  private readonly counted = new Set<unknown>();

  constructor(private readonly input: {
    readonly server: OpenCodeServer;
    readonly sessionId: () => string;
    /** Whether a message of the user's side is one a turn has shown already. */
    readonly isShown: (messageId: string) => boolean;
    /** Whether there is such a message at all. */
    readonly hasShown: () => boolean;
    /** Whether OpenCode works on a reply in this conversation; undefined when it does not say. */
    readonly isAtWork: (signal: AbortSignal) => Promise<boolean | undefined>;
    /** Ends what OpenCode does now. */
    readonly stopReply: () => void;
    /** Takes each part of a message, of any session. */
    readonly notePart: (sessionId: string, part: Fields) => void;
    readonly serverExited: AbortSignal;
    readonly session: DriverSessionOptions;
  }) {
    input.serverExited.addEventListener('abort', () => { this.close(); }, { once: true });
  }

  /** A helper that was started, or is at work. */
  noteHelper(sessionId: string, about: Helper): void {
    const { name, callId } = this.helpers.get(sessionId) ?? {};
    this.helpers.set(sessionId, { name: about.name ?? name, callId: about.callId ?? callId });
  }

  get isFollowing(): boolean {
    return this.stream !== undefined;
  }

  /** Whether the stream is open. While it is being opened, nobody hears of what comes. */
  get isListening(): boolean {
    return this.isFollowing && !this.isCutOff;
  }

  /** Whether there is a reply that is not shown to its end. */
  get hasReply(): boolean {
    return this.own?.hasBegun === true;
  }

  /** Before a message is sent: waits for the end of a reply nobody wants to see, and until it is clear whether one begins. */
  async ready(signal: AbortSignal): Promise<void> {
    // What came while the stream was not open is part of the conversation before the message.
    if (this.isCutOff) await doneOrAborted(this.readMissed(signal).catch(() => {}), signal);
    if (this.skipped) await doneOrAborted(this.skipped.promise, signal);
    if (this.own && !this.own.hasBegun) {
      await doneOrAborted(Promise.race([this.own.begun.promise, pause(BEGIN_WAIT_MS)]), signal);
    }
  }

  /** Listens to what OpenCode does. */
  async follow(): Promise<void> {
    if (this.stream || !this.input.session.onOwnTurn || this.input.serverExited.aborted) return;
    const stream = new AbortController();
    this.stream = stream;
    this.isCutOff = true;
    const read = Promise.withResolvers<void>();
    // The user can have written something in OpenCode since the last reply, and a helper reported.
    const ended = this.open(stream, () => this.readBefore(stream).catch(() => {}).finally(read.resolve)).then((opened) => opened.ended);
    void this.keepOpen(stream, ended);
    await doneOrAborted(Promise.race([read.promise, ended.catch(() => {})]), stream.signal);
  }

  /** Reads what happened before the stream was open. What comes over it meanwhile waits for that. */
  private async readBefore(stream: AbortController): Promise<void> {
    await this.readMissed(stream.signal);
    if (this.stream === stream) this.isCutOff = false;
  }

  private open(
    stream: AbortController,
    onOpened?: () => Promise<void>,
    failedBefore = 0,
  ): Promise<{ readonly ended: Promise<void> }> {
    const connection = new AbortController();
    this.connection = connection;
    const closing = AbortSignal.any([stream.signal, connection.signal]);
    return openOpenCodeEvents(
      this.input.server,
      'v1',
      (event) => { if (this.stream === stream) this.onEvent(event); },
      withOpeningLimit(closing, failedBefore),
      closing,
      onOpened,
    );
  }

  /** Opens the stream again when it breaks off, and reads what happened meanwhile. */
  private async keepOpen(stream: AbortController, firstEnded: Promise<void>): Promise<void> {
    const { signal } = stream;
    let ended = firstEnded;
    let reached = performance.now();
    let failed = 0;
    for (let attempt = 1; ; attempt += 1) {
      const wasOpen = await ended.then(() => true, () => false);
      if (signal.aborted) return;
      this.isCutOff = true;
      failed = wasOpen ? 0 : failed + 1;
      if (wasOpen) reached = performance.now();
      if (performance.now() - reached > SILENCE_LIMIT_MS) {
        this.close();
        return;
      }
      await doneOrAborted(pause(reopenDelayMs(attempt)), signal);
      if (signal.aborted) return;
      ended = this.open(stream, () => this.readBefore(stream), failed).then((opened) => opened.ended);
    }
  }

  private async readMissed(signal: AbortSignal): Promise<void> {
    const { server, sessionId } = this.input;
    const messageId = this.own?.messageId ?? this.skipped?.messageId;
    const [{ events }, { messages, isAtWork }] = await Promise.all([
      readOpenRequests(server, signal),
      this.readWithWork(signal, () => (messageId === undefined
        ? this.readUnknown(signal)
        : readMessagesFrom(server, sessionId(), ({ info }) => info['id'] === messageId, signal))),
    ]);
    // Another reading can have told it all meanwhile.
    if (signal.aborted || (messageId === undefined && (this.own || this.skipped))) return;
    this.tell(messages, isAtWork);
    for (const event of events) this.onEvent(event);
    if (!isAtWork) this.tellEnd(messages);
  }

  /** Reads messages, and whether OpenCode works on a reply to them. When it does not, they are complete. */
  private async readWithWork(
    signal: AbortSignal,
    read: () => Promise<readonly OpenCodeMessage[]>,
  ): Promise<{ readonly messages: readonly OpenCodeMessage[]; readonly isAtWork: boolean }> {
    let openBefore: unknown;
    for (;;) {
      const isAtWork = await this.input.isAtWork(withAnswerLimit(signal)) !== false;
      const messages = await read();
      const newest = messages.at(-1);
      const isOpen = newest !== undefined && (newest.info['role'] === 'user' || isCutShort([newest]));
      if (isAtWork || !isOpen || newest.info['id'] === openBefore) return { messages, isAtWork };
      // It can have begun with this one only after it was asked.
      openBefore = newest.info['id'];
    }
  }

  private tell(messages: readonly OpenCodeMessage[], isAtWork: boolean): void {
    if (this.meanwhile) {
      for (const message of messages) this.tellOf(message);
      return;
    }
    const hasBegun = isAtWork || messages.some(({ info }) => info['role'] === 'assistant');
    this.unanswered = hasBegun || this.own ? [] : messages;
    if (messages.length === 0 || (!hasBegun && !this.own)) return;
    for (const message of messages) if (message.info['role'] === 'user') this.tellOf(message);
    this.onOwnEvent({ type: MISSED_MESSAGES, data: { messages } });
    if (hasBegun) this.onOwnEvent({ type: 'session.status', data: { status: { type: 'busy' } } });
  }

  private tellEnd(messages: readonly OpenCodeMessage[]): void {
    if (this.own?.hasBegun && !this.own.isOver) this.own.isCut = isCutShort(messages);
    this.onOwnEvent({ type: 'session.idle', data: {} });
  }

  /** The stream can be dead without having ended. What it did not tell is read when it is opened again. */
  readAgain(): void {
    this.connection?.abort();
  }

  /** A turn begins and opens a stream of its own. This one only tells what the user has written in OpenCode before it. */
  giveWay(): void {
    // What nobody has shown yet is shown in the turn: it is answered there, or just now.
    const { own, unanswered } = this;
    this.leaveReplies();
    if (!this.stream) return;
    this.meanwhile = new TypedMeanwhile({
      sessionId: this.input.session.sessionId,
      isKnown: (id) => this.isKnown(id),
      onOver: () => { this.close(); },
    });
    this.own = undefined;
    this.takeAgain(own?.kept ?? []);
    for (const message of unanswered) this.tellOf(message);
  }

  /** Takes what was kept for a reply that does not show it. */
  private takeAgain(kept: readonly OpenCodeEvent[]): void {
    for (const event of kept) {
      this.written.delete(String(record(event.data['info'])['id']));
      if (event.type !== MISSED_MESSAGES) this.onOwnEvent(event);
      else if (Array.isArray(event.data['messages'])) for (const message of event.data['messages']) this.tellOf(openCodeMessage(message));
    }
  }

  /** The turn listens itself now. */
  handOver(show: (event: OpenCodeEvent) => void): void {
    this.meanwhile?.handOver(show);
  }

  /** What this stream has told since a turn began that could not listen itself until its end. */
  get untold(): readonly OpenCodeMessage[] {
    return this.meanwhile?.untold ?? [];
  }

  /** Stops listening. A reply in the middle stays as it is. */
  close(): void {
    this.stream?.abort();
    this.stream = undefined;
    this.isCutOff = false;
    this.meanwhile = undefined;
    this.unanswered = [];
    this.leaveReplies();
  }

  private leaveReplies(): void {
    this.endSkipped();
    if (!this.own) return;
    if (this.own.hasBegun) this.own.over.resolve();
    else this.drop(this.own);
  }

  /** Reads what OpenCode did while nobody listened: a helper can report in the moment its reply ends. */
  async catchUp(): Promise<void> {
    const { stream } = this;
    if (this.own || this.skipped || !stream) return;
    const { messages, isAtWork } = await this.readWithWork(stream.signal, () => this.readUnknown(stream.signal));
    if (this.own || this.stream !== stream) return;
    this.tell(messages, isAtWork);
    if (!isAtWork) this.tellEnd(messages);
  }

  /** The newest messages, from the first one GoodVibes does not know. */
  private async readUnknown(signal: AbortSignal): Promise<readonly OpenCodeMessage[]> {
    const { server, sessionId } = this.input;
    const isOfUser = ({ info }: OpenCodeMessage): boolean => info['role'] === 'user';
    const isKnown = ({ info }: OpenCodeMessage): boolean => this.isKnown(String(info['id']));
    let read = this.written.size > 0 || this.input.hasShown()
      ? await readMessagesFrom(server, sessionId(), (message) => isOfUser(message) && isKnown(message), signal)
      : [];
    // Without a known one nobody can tell what is new, apart from the last.
    if (!read[0]) read = await readMessagesFrom(server, sessionId(), isOfUser, signal);
    const from = read.findIndex((message) => isOfUser(message) && !isKnown(message));
    return from < 0 ? [] : read.slice(from);
  }

  private tellOf({ info, parts }: OpenCodeMessage): void {
    this.onOwnEvent({ type: 'message.updated', data: { info } });
    for (const part of parts) {
      this.input.notePart(this.input.sessionId(), part);
      this.onOwnEvent({ type: 'message.part.updated', data: { part } });
    }
  }

  /** Hands the reply over to the turn that shows it. */
  take(signal: AbortSignal): ShownOwnReply | undefined {
    const { own } = this;
    if (!own) return undefined;
    const encoder = new TextEncoder();
    const sessionID = this.input.sessionId();
    // The user can have written again after its end, which is the beginning of the next one.
    const next = own.isOver ? own.kept.splice(own.kept.findLastIndex(({ type }) => type === 'session.idle') + 1) : [];
    const shown = new Set(own.kept.flatMap(({ data }) => words(record(data['info'])['id']) ?? []));
    const events = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const show = ({ type, data }: OpenCodeEvent): void => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type, properties: { sessionID, ...data } })}\n\n`));
        };
        for (const event of own.kept.splice(0)) show(event);
        own.show = show;
        const end = (): void => {
          delete own.show;
          if (this.own === own) this.own = undefined;
          try { controller.close(); } catch { /* nobody reads it any more */ }
        };
        signal.addEventListener('abort', end, { once: true });
        void own.over.promise.then(end);
        if (!this.stream) own.over.resolve();
      },
    });
    if (own.isOver) {
      this.own = undefined;
      // OpenCode tells of a message once more when it has worked out what was changed after it. That begins nothing.
      this.takeAgain(next.filter(({ data }) => !shown.has(words(record(data['info'])['id']) ?? '')));
    }
    return { messageId: own.messageId, events, isOver: () => own.isOver, isCut: () => own.isCut === true };
  }

  private isKnown(messageId: string): boolean {
    return this.written.has(messageId) || this.input.isShown(messageId);
  }

  private onEvent(event: OpenCodeEvent): void {
    const { data } = event;
    const sessionId = words(data['sessionID']) ?? words(record(data['part'])['sessionID']) ?? words(record(data['info'])['sessionID']);
    if (sessionId && data['part']) this.input.notePart(sessionId, record(data['part']));
    if (sessionId === this.input.sessionId()) this.onOwnEvent(event);
    // A helper's question while the reply waits is asked with it.
    else if (this.own && !this.meanwhile && (event.type.startsWith('permission.') || event.type.startsWith('question.'))) this.keep(this.own, event);
  }

  private onOwnEvent(event: OpenCodeEvent): void {
    const { type, data } = event;
    if (this.meanwhile) {
      this.meanwhile.note(event);
      return;
    }
    if (this.skipped) {
      this.countUnshown([event]);
      if (type === 'session.idle') this.endSkipped();
      return;
    }
    const info = record(data['info']);
    const id = words(info['id']);
    if (type === 'message.updated' && info['role'] === 'user' && id && !this.isKnown(id)) {
      this.own ??= { messageId: id, kept: [], hasBegun: false, begun: Promise.withResolvers(), isOver: false, over: Promise.withResolvers() };
      this.written.add(id);
    }
    const { own } = this;
    if (!own) return;
    if (!own.hasBegun && (type === 'session.idle' || type === 'session.error')) {
      this.drop(own);
      return;
    }
    this.keep(own, event);
    const status = type === 'session.status' ? record(data['status'])['type'] : undefined;
    if (status === 'busy' || status === 'retry') {
      if (own.isOver) {
        // It goes on a second time before the first was shown: both are one reply.
        own.isOver = false;
        own.isCut = false;
        own.over = Promise.withResolvers();
      }
      if (!own.hasBegun) {
        own.hasBegun = true;
        own.begun.resolve();
      }
    } else if (type === 'session.idle') {
      own.isOver = true;
      own.over.resolve();
      // What comes in the same moment is not part of the reply that is shown already.
      if (own.show) this.own = undefined;
    }
    own.isAnswer ||= info['role'] === 'assistant' || type === MISSED_MESSAGES || type === 'session.idle' || type === 'session.error';
    // Only now, when the message it answers has been told of with all its parts.
    if (!own.hasBegun || !own.isAnswer || own.isAsked) return;
    own.isAsked = true;
    this.askForTurn(own);
  }

  private keep(own: OwnReply, event: OpenCodeEvent): void {
    if (own.show) own.show(event);
    else own.kept.push(event);
  }

  private askForTurn(own: OwnReply): void {
    if (own.show) return;
    try {
      this.input.session.onOwnTurn?.({
        now: () => (this.own === own && !own.show ? this.contentOf(own) : undefined),
        onDropped: () => {
          if (this.own !== own || own.show) return;
          if (!own.isOver && this.stream) {
            this.skipped = { ...Promise.withResolvers<void>(), messageId: own.messageId };
            this.input.stopReply();
          }
          this.drop(own);
        },
      });
    } catch {
      // Its own affair.
    }
  }

  private drop(own: OwnReply): void {
    if (this.own === own) this.own = undefined;
    this.countUnshown(own.kept);
    own.begun.resolve();
    own.over.resolve();
  }

  private endSkipped(): void {
    this.skipped?.resolve();
    this.skipped = undefined;
  }

  private countUnshown(events: readonly OpenCodeEvent[]): void {
    const parts = events.flatMap(({ type, data }) => (type === MISSED_MESSAGES && Array.isArray(data['messages'])
      ? data['messages'].flatMap((message: unknown) => openCodeMessage(message).parts)
      : [record(data['part'])]));
    let usage: DriverTurnUsage | undefined;
    for (const { type, id, tokens, cost } of parts) {
      if (type !== 'step-finish' || this.counted.has(id)) continue;
      this.counted.add(id);
      usage = addOpenCodeStepUsage(usage, tokens, cost);
    }
    if (!usage) return;
    try {
      this.input.session.onUsageOutsideTurn?.(usage);
    } catch {
      // Its own affair.
    }
  }

  private contentOf(own: OwnReply): DriverOwnTurnContent {
    const typed = this.typedOf(own);
    const causes = this.causesOf(own);
    return typed
      ? { reason: { isHeld: true, causes: causes.length > 0 ? causes : [{ kind: 'program', result: 'unknown' }] }, typed }
      : { reason: { isHeld: true, causes: causes.length > 0 ? causes : [{ kind: 'helper', result: 'unknown' }] } };
  }

  /** The message it answers, when the user wrote it. */
  private typedOf({ messageId, kept }: OwnReply): DriverTypedMessage | undefined {
    const parts = new Map<unknown, Fields>();
    for (const { data } of kept) {
      const part = record(data['part']);
      if (part['messageID'] === messageId) parts.set(part['id'], part);
    }
    return typedIn(messageId, [...parts.values()], this.input.session.sessionId);
  }

  /** The message OpenCode wrote names the helpers that have reported, by their sessions. */
  private causesOf({ kept }: OwnReply): readonly OwnTurnCause[] {
    const own = new Set(kept.flatMap(({ data }) => {
      const info = record(data['info']);
      return info['role'] === 'user' ? words(info['id']) ?? [] : [];
    }));
    const reports = kept.flatMap(({ data }) => {
      const part = record(data['part']);
      return own.has(String(part['messageID'])) ? words(part['text']) ?? [] : [];
    });
    return [...this.helpers].flatMap(([sessionId, { name, callId }]): readonly OwnTurnCause[] => {
      const report = reports.findLast((text) => text.includes(sessionId));
      if (!report) return [];
      return [{ kind: 'helper', result: reportedResult(report, sessionId), ...ownTurnName(name), ...(callId ? { callId } : {}) }];
    });
  }
}

/** How a helper has ended, in the line of the report that names it. */
function reportedResult(report: string, sessionId: string): OwnTurnResult {
  const line = report.split('\n').find((one) => one.includes(sessionId)) ?? '';
  if (/\b(?:error|failed)\b/iu.test(line)) return 'failed';
  if (/\b(?:cancelled|canceled|aborted)\b/iu.test(line)) return 'cancelled';
  return /\b(?:completed|finished|done)\b/iu.test(line) ? 'finished' : 'unknown';
}
