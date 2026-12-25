/**
 * What OpenCode 1 does by itself between two messages: when a helper has reported, OpenCode writes a message
 * into the conversation and answers it. That is kept until there is a turn to show it in.
 */
import { ownTurnName, type OwnTurnCause, type OwnTurnResult } from '@goodvibes/contracts';
import { doneOrAborted, type DriverSessionOptions, type DriverTurnUsage } from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { openOpenCodeEvents, type OpenCodeEvent } from './event-stream.ts';
import {
  addOpenCodeStepUsage,
  discardBody,
  encodeSafePathSegment,
  pause,
  requestOpenCode,
  type OpenCodeServer,
} from './session-controls.ts';

type Fields = Readonly<Record<string, unknown>>;

const MAX_MESSAGES_BYTES = 32 * 1024 * 1024;
/** Enough for the newest message of the conversation and the steps of its answer. */
const RECENT_MESSAGES = 20;
const OPEN_TIMEOUT_MS = 5_000;
/** How long OpenCode may take to begin the answer to a message of its own. */
const BEGIN_WAIT_MS = 10_000;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

type Deferred = ReturnType<typeof Promise.withResolvers<void>>;

interface OwnReply {
  readonly kept: OpenCodeEvent[];
  /** OpenCode has begun to answer; before that it can still leave it. */
  hasBegun: boolean;
  /** Resolves when it has, or when it leaves it. */
  readonly begun: Deferred;
  isOver: boolean;
  over: Deferred;
  /** Takes each further event once the reply is shown. */
  show?: (event: OpenCodeEvent) => void;
}

/** A reply as it is shown: the events so far and those that come. */
export interface ShownOwnReply {
  readonly events: ReadableStream<Uint8Array>;
  /** Whether OpenCode has said that it is done. */
  readonly isOver: () => boolean;
}

interface Helper {
  readonly name?: string | undefined;
  readonly callId?: string | undefined;
}

export class OpenCodeOwnReplies {
  private stream: AbortController | undefined;
  private own: OwnReply | undefined;
  /** The user wants to see nothing of what it does now. Resolves at the end of that. */
  private skipped: Deferred | undefined;
  private readonly helpers = new Map<string, Helper>();
  /** The messages OpenCode wrote; it sends each again when it adds something to it. */
  private readonly written = new Set<string>();

  constructor(private readonly input: {
    readonly server: OpenCodeServer;
    readonly sessionId: () => string;
    /** Whether a message of the user's side is one a turn has shown already. */
    readonly isShown: (messageId: string) => boolean;
    /** Ends what OpenCode does now. */
    readonly stopReply: () => void;
    readonly session: DriverSessionOptions;
  }) {}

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
    if (this.skipped) await doneOrAborted(this.skipped.promise, signal);
    if (this.own && !this.own.hasBegun) {
      await doneOrAborted(Promise.race([this.own.begun.promise, pause(BEGIN_WAIT_MS)]), signal);
    }
  }

  /** Listens to what OpenCode does. */
  async follow(): Promise<void> {
    if (this.stream || !this.input.session.onOwnTurn) return;
    const stream = new AbortController();
    this.stream = stream;
    try {
      const { ended } = await openOpenCodeEvents(
        this.input.server,
        'v1',
        (event) => { if (this.stream === stream) this.onEvent(event); },
        AbortSignal.timeout(OPEN_TIMEOUT_MS),
        stream.signal,
      );
      void ended.then(() => { if (this.stream === stream) this.close(); });
    } catch {
      if (this.stream === stream) this.stream = undefined;
    }
  }

  /** Stops listening. A reply in the middle stays as it is. */
  close(): void {
    this.stream?.abort();
    this.stream = undefined;
    this.endSkipped();
    if (!this.own) return;
    if (this.own.hasBegun) this.own.over.resolve();
    else this.drop(this.own);
  }

  /** Reads what OpenCode did while nobody listened: a helper can report in the moment its reply ends. */
  async catchUp(isAtWork: boolean): Promise<void> {
    if (this.own || this.skipped || !this.stream) return;
    const path = `/session/${encodeSafePathSegment(this.input.sessionId(), 'sessionId')}/message?limit=${RECENT_MESSAGES}`;
    const response = await requestOpenCode(this.input.server, 'GET', path);
    if (!response.ok) return discardBody(response);
    const answer = await readBoundedJsonStrict(response, MAX_MESSAGES_BYTES, 'OpenCode messages');
    const messages = (Array.isArray(answer) ? answer : []).map(record);
    const newest = messages.findLastIndex(({ info }) => record(info)['role'] === 'user');
    const id = words(record(messages[newest]?.['info'])['id']);
    if (this.own || !id || this.isKnown(id)) return;
    for (const { info, parts } of messages.slice(newest)) {
      this.onOwnEvent({ type: 'message.updated', data: { info } });
      for (const part of Array.isArray(parts) ? parts : []) this.onOwnEvent({ type: 'message.part.updated', data: { part } });
    }
    this.onOwnEvent({ type: 'session.status', data: { status: { type: 'busy' } } });
    if (!isAtWork) this.onOwnEvent({ type: 'session.idle', data: {} });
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
    return { events, isOver: () => own.isOver };
  }

  private isKnown(messageId: string): boolean {
    return this.written.has(messageId) || this.input.isShown(messageId);
  }

  private onEvent(event: OpenCodeEvent): void {
    const { data } = event;
    const sessionId = words(data['sessionID']) ?? words(record(data['part'])['sessionID']) ?? words(record(data['info'])['sessionID']);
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
      this.own ??= { kept: [], hasBegun: false, begun: Promise.withResolvers(), isOver: false, over: Promise.withResolvers() };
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
            this.skipped = Promise.withResolvers();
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
    const steps = new Map<unknown, Fields>();
    for (const { data } of events) {
      const part = record(data['part']);
      if (part['type'] === 'step-finish') steps.set(part['id'], part);
    }
    let usage: DriverTurnUsage | undefined;
    for (const { tokens, cost } of steps.values()) usage = addOpenCodeStepUsage(usage, tokens, cost);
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
