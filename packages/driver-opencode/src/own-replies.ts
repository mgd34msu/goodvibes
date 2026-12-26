/**
 * What OpenCode 1 does by itself between two messages: when a helper has reported, OpenCode writes a message
 * into the conversation and answers it. That is kept until there is a turn to show it in.
 */
import { ownTurnName, type OwnTurnCause, type OwnTurnResult } from '@goodvibes/contracts';
import { doneOrAborted, type DriverSessionOptions, type DriverTurnUsage } from '@goodvibes/driver-core';
import { openOpenCodeEvents, type OpenCodeEvent } from './event-stream.ts';
import { openCodeMessage, type OpenCodeMessage } from './message-pages.ts';
import { isCutShort, MISSED_MESSAGES, readMessagesFrom, readOpenRequests } from './missed.ts';
import { SILENCE_LIMIT_MS } from './reply-watch.ts';
import { addOpenCodeStepUsage, pause, reopenDelayMs, withAnswerLimit, withOpeningLimit, type OpenCodeServer } from './session-controls.ts';

type Fields = Readonly<Record<string, unknown>>;

/** How long OpenCode may take to begin the answer to a message of its own. */
const BEGIN_WAIT_MS = 10_000;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

type Deferred = ReturnType<typeof Promise.withResolvers<void>>;

interface OwnReply {
  /** The message of OpenCode's own that it answers. */
  readonly messageId: string;
  readonly kept: OpenCodeEvent[];
  /** OpenCode has begun to answer; before that it can still leave it. */
  hasBegun: boolean;
  /** Resolves when it has, or when it leaves it. */
  readonly begun: Deferred;
  isOver: boolean;
  over: Deferred;
  /** OpenCode does not work on it any more, and it has no end. */
  isCut?: boolean;
  /** Takes each further event once the reply is shown. */
  show?: (event: OpenCodeEvent) => void;
}

/** A reply as it is shown: the events so far and those that come. */
export interface ShownOwnReply {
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
  /** The stream broke off, and what happened since has not been read yet. */
  private isCutOff = false;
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
    const opening = this.open(stream);
    void this.keepOpen(stream, opening.then(({ ended }) => ended));
    await opening.catch(() => {});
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
    const onOpened = async (): Promise<void> => {
      await this.readMissed(signal);
      this.isCutOff = false;
    };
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
      ended = this.open(stream, onOpened, failed).then((opened) => opened.ended);
    }
  }

  private async readMissed(signal: AbortSignal): Promise<void> {
    const { server, sessionId, isAtWork: askForWork } = this.input;
    // Asked before the messages are read: with nothing at work, those are complete.
    const isAtWork = await askForWork(withAnswerLimit(signal));
    const messageId = this.own?.messageId ?? this.skipped?.messageId;
    const [{ events }, messages] = await Promise.all([
      readOpenRequests(server, signal),
      messageId === undefined ? [] : readMessagesFrom(server, sessionId(), ({ info }) => info['id'] === messageId, signal),
    ]);
    if (signal.aborted) return;
    if (messages.length > 0) {
      for (const message of messages) if (message.info['role'] === 'user') this.tellOf(message);
      this.onOwnEvent({ type: MISSED_MESSAGES, data: { messages } });
      if (messages.some(({ info }) => info['role'] === 'assistant')) this.onOwnEvent({ type: 'session.status', data: { status: { type: 'busy' } } });
    } else {
      await this.catchUp(isAtWork !== false);
    }
    for (const event of events) this.onEvent(event);
    if (isAtWork !== false) return;
    if (this.own?.hasBegun && this.own.messageId === messageId && !this.own.isOver) this.own.isCut = isCutShort(messages);
    this.onOwnEvent({ type: 'session.idle', data: {} });
  }

  /** The stream can be dead without having ended. What it did not tell is read when it is opened again. */
  readAgain(): void {
    this.connection?.abort();
  }

  /** Stops listening. A reply in the middle stays as it is. */
  close(): void {
    this.stream?.abort();
    this.stream = undefined;
    this.isCutOff = false;
    this.endSkipped();
    if (!this.own) return;
    if (this.own.hasBegun) this.own.over.resolve();
    else this.drop(this.own);
  }

  /** Reads what OpenCode did while nobody listened: a helper can report in the moment its reply ends. */
  async catchUp(isAtWork: boolean): Promise<void> {
    const { stream } = this;
    if (this.own || this.skipped || !stream) return;
    const isOfUser = ({ info }: OpenCodeMessage): boolean => info['role'] === 'user';
    const messages = await readMessagesFrom(this.input.server, this.input.sessionId(), isOfUser, stream.signal);
    const id = words(messages[0]?.info['id']);
    if (this.own || this.stream !== stream || !id || this.isKnown(id)) return;
    for (const message of messages) if (isOfUser(message)) this.tellOf(message);
    this.onOwnEvent({ type: MISSED_MESSAGES, data: { messages } });
    this.onOwnEvent({ type: 'session.status', data: { status: { type: 'busy' } } });
    if (!isAtWork) this.onOwnEvent({ type: 'session.idle', data: {} });
  }

  private tellOf({ info, parts }: OpenCodeMessage): void {
    this.onOwnEvent({ type: 'message.updated', data: { info } });
    for (const part of parts) this.onOwnEvent({ type: 'message.part.updated', data: { part } });
  }

  /** Hands the reply over to the turn that shows it. */
  take(signal: AbortSignal): ShownOwnReply | undefined {
    const { own } = this;
    if (!own) return undefined;
    const encoder = new TextEncoder();
    const sessionID = this.input.sessionId();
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
    return { events, isOver: () => own.isOver, isCut: () => own.isCut === true };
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
    else if (this.own && (event.type.startsWith('permission.') || event.type.startsWith('question.'))) this.keep(this.own, event);
  }

  private onOwnEvent(event: OpenCodeEvent): void {
    const { type, data } = event;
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
        this.askForTurn(own);
      }
    } else if (type === 'session.idle') {
      own.isOver = true;
      own.over.resolve();
    }
  }

  private keep(own: OwnReply, event: OpenCodeEvent): void {
    if (own.show) own.show(event);
    else own.kept.push(event);
  }

  private askForTurn(own: OwnReply): void {
    try {
      this.input.session.onOwnTurn?.({
        now: () => (this.own === own && !own.show ? { reason: { isHeld: true, causes: this.causesOf(own) } } : undefined),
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
    const causes = [...this.helpers].flatMap(([sessionId, { name, callId }]): readonly OwnTurnCause[] => {
      const report = reports.findLast((text) => text.includes(sessionId));
      if (!report) return [];
      return [{ kind: 'helper', result: reportedResult(report, sessionId), ...ownTurnName(name), ...(callId ? { callId } : {}) }];
    });
    return causes.length > 0 ? causes : [{ kind: 'helper', result: 'unknown' }];
  }
}

/** How a helper has ended, in the line of the report that names it. */
function reportedResult(report: string, sessionId: string): OwnTurnResult {
  const line = report.split('\n').find((one) => one.includes(sessionId)) ?? '';
  if (/\b(?:error|failed)\b/iu.test(line)) return 'failed';
  if (/\b(?:cancelled|canceled|aborted)\b/iu.test(line)) return 'cancelled';
  return /\b(?:completed|finished|done)\b/iu.test(line) ? 'finished' : 'unknown';
}
