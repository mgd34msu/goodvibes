/**
 * Turns nobody typed a message for: an outside program went on by itself, or has to be told that work it
 * waits for has ended.
 */
import { randomUUID } from 'node:crypto';
import {
  MISSING_OWN_TURN_NOTE,
  ownTurnText,
  unrefTimer,
  type AttachmentRecord,
  type DriverId,
  type MessageRecord,
  type ToolActivitySummary,
} from '@goodvibes/contracts';
import type { DriverOwnTurn, DriverOwnTurnContent, DriverTypedMessage } from '@goodvibes/driver-core';
import type { EventSink, OwnTurnOwner, OwnTurnRequest, SessionEngine, TurnExecutionContext } from '@goodvibes/kernel';
import { canBeStoredLater, NEXT_TRY_MS } from '@goodvibes/sandbox';
import type { ActiveDriverSessionEntry } from './daemon-context.ts';
import { keepLargeFiles } from './tool-output-files.ts';
import { programAsking } from './turn-driver.ts';

/** Before the second and last try to make the turn. */
const AGAIN_MS = 1_000;

interface AskedTurn {
  readonly sessionId: string;
  readonly driverId: DriverId;
  readonly turn: DriverOwnTurn;
  /** The turn answers what the user wrote in the program's own app. */
  readonly isTyped: boolean;
}

/** The same for the same message of the program, so that it never stands in the conversation twice. */
export const typedMessageId = (sessionId: string, nativeId: string): string => Bun.randomUUIDv5(`${sessionId} ${nativeId}`, 'url');

/** What the user wrote in the program's own app, as a message of the session. */
export function typedContent(dataDir: string, sessionId: string, text: string, files: readonly AttachmentRecord[]): {
  readonly content: string;
  readonly attachments?: AttachmentRecord[];
} {
  if (files.length === 0) return { content: text };
  return { content: text || `Attached ${files.map(({ name }) => name).join(', ')}`, attachments: keepLargeFiles(dataDir, sessionId, files) };
}

/**
 * A message as an outside program reads it that was not there: the user did not say what stands for an own turn or tells
 * what has happened, and a summary goes to every model as a message of the user's. `turnId` is the turn that reads it.
 */
export function asHistory(message: MessageRecord, turnId: string): MessageRecord {
  if (isWrittenElsewhere(message, turnId)) return { ...message, content: [message.content, WRITTEN_ELSEWHERE].filter(Boolean).join('\n\n') };
  if (message.ownTurn || message.happened) return { ...message, role: 'system' };
  if (message.unasked) return { ...message, content: `${WRITTEN_UNASKED}\n\n${message.content}` };
  return message.isSummary ? { ...message, role: 'user' } : message;
}

/** What the assistant's model is told of a message that the assistant wrote by itself. */
export const WRITTEN_UNASKED = '[Nobody asked for this. You had looked at something by yourself and then wrote it to the user.]';

/** Two machines that couldn't reach each other have both gone on with the chat, and the other one is still at this reply. */
export const isWrittenElsewhere = ({ role, deliveryState, turnId }: MessageRecord, activeTurnId: string | undefined): boolean => (
  role === 'assistant' && deliveryState === 'streaming' && turnId !== undefined && turnId !== activeTurnId);

/** A call that was open when its reply was cut off stays running in the store, and isn't at work any more. */
export const isCallAtWork = ({ deliveryState }: MessageRecord, { status, goesOn }: ToolActivitySummary): boolean => (
  status === 'running' && (deliveryState === 'streaming' || goesOn === true));

/** What the model is told of such a reply. */
export const WRITTEN_ELSEWHERE = '[You are still at work on this reply on another computer, as that one and this one could not reach each other when it began. It goes on there to its end, and then it stands here. So do nothing of it here.]';

export class OwnTurns implements OwnTurnOwner {
  /** Those that have not started, by the id their message gets. */
  private readonly asked = new Map<string, AskedTurn>();
  /** Those that run, by turn. */
  private readonly running = new Map<string, DriverOwnTurn>();
  private readonly checkpoints = new Map<string, Promise<unknown>>();

  constructor(
    private readonly engine: SessionEngine,
    private readonly sink: EventSink,
    private readonly programs: ReadonlyMap<string, ActiveDriverSessionEntry>,
    private readonly isAllowed: (driverId: DriverId) => boolean,
    private readonly takeCheckpoint: (turn: { readonly sessionId: string; readonly turnId: string }) => Promise<unknown>,
    private readonly dataDir: string,
  ) {
    engine.setOwnTurnOwner(this);
    sink.subscribe(({ event }) => {
      switch (event.type) {
        case 'turn.started': {
          const asked = this.asked.get(event.userMessageId);
          if (!asked) return;
          this.asked.delete(event.userMessageId);
          this.running.set(event.turnId, asked.turn);
          return;
        }
        case 'turn.completed':
        case 'turn.cancelled':
        case 'turn.failed':
          this.checkpoints.delete(event.turnId);
          // One that was stopped or failed early has not been shown what was kept for it.
          this.running.get(event.turnId)?.onDropped();
          this.running.delete(event.turnId);
          return;
        case 'session.deleted':
          for (const [messageId, { sessionId }] of this.asked) if (sessionId === event.sessionId) this.dropped(messageId);
      }
    });
  }

  begin(sessionId: string, driverId: DriverId, turn: DriverOwnTurn): void {
    const typed = turn.now()?.typed;
    const typedId = typed && typedMessageId(sessionId, typed.id);
    const isTyped = typedId !== undefined && !this.sink.getMessage(typedId);
    const messageId = isTyped ? typedId : randomUUID();
    this.asked.set(messageId, { sessionId, driverId, turn, isTyped });
    this.start(messageId, true);
  }

  /** What the user wrote in the program's own app during a reply. Gives the id it has in the conversation. */
  addTyped(sessionId: string, turnId: string, driverId: DriverId, typed: DriverTypedMessage): string | undefined {
    const id = typedMessageId(sessionId, typed.id);
    if (this.sink.isClosed() || !this.sink.getSession(sessionId) || this.sink.getMessage(id)) return undefined;
    const now = Date.now();
    this.sink.commit(this.sink.asNewestMessage({
      id, sessionId, turnId, role: 'user', ...this.contentOf(sessionId, typed), driverId, deliveryState: 'sent', createdAt: now, updatedAt: now,
    }));
    return id;
  }

  private contentOf(sessionId: string, { text, files }: DriverTypedMessage): ReturnType<typeof typedContent> {
    return typedContent(this.dataDir, sessionId, text, files.map((file) => (
      { ...file, id: randomUUID(), sizeBytes: Buffer.byteLength(file.dataBase64, 'base64') }
    )));
  }

  private asRequest(messageId: string, { sessionId, driverId, isTyped }: AskedTurn, { reason, text, typed }: DriverOwnTurnContent): OwnTurnRequest {
    if (isTyped && typed) return { messageId, driverId, reason, isTyped, ...this.contentOf(sessionId, typed) };
    return { messageId, driverId, reason, content: text ?? ownTurnText(reason, programAsking(driverId)) };
  }

  /** The files as they were when the turn began. A program that is already at work does not wait for that. */
  checkpoint(sessionId: string, turnId: string): Promise<unknown> {
    const taken = this.checkpoints.get(turnId) ?? this.takeCheckpoint({ sessionId, turnId }).catch(() => {});
    this.checkpoints.set(turnId, taken);
    return taken;
  }

  /** The program an own turn goes on in, as it is. Without one the turn is sent to the session's program like a message. */
  programOf({ session, ownTurn, userMessageId }: TurnExecutionContext): ActiveDriverSessionEntry | undefined {
    if (!ownTurn) return undefined;
    const driverId = this.sink.getMessage(userMessageId)?.driverId ?? session.driverId;
    const entry = this.programs.get(session.id);
    const isSame = entry?.session.driverId === driverId;
    if (ownTurn.isHeld && !(isSame && entry.session.showOwnTurn)) throw new Error(this.missingText(driverId, true));
    if (isSame && (ownTurn.isHeld || entry.session.isAlive?.() !== false)) return entry;
    if (session.driverId !== driverId) throw new Error(this.missingText(driverId, false));
    return undefined;
  }

  ready(sessionId: string, waiting: OwnTurnRequest): OwnTurnRequest | undefined {
    const { messageId, driverId, reason } = waiting;
    const asked = this.asked.get(messageId);
    if (!asked) {
      // GoodVibes ended while the turn waited. What was kept of a reply is gone; a text to be sent is not.
      if (reason.isHeld) this.sayMissing(sessionId, messageId, driverId, true);
      return !reason.isHeld && this.sink.getSession(sessionId)?.driverId === driverId ? waiting : undefined;
    }
    const content = this.isAllowed(driverId) ? asked.turn.now() : undefined;
    if (!content) this.dropped(messageId);
    return content && this.asRequest(messageId, asked, content);
  }

  dropped(messageId: string): void {
    const asked = this.asked.get(messageId);
    this.asked.delete(messageId);
    asked?.turn.onDropped();
  }

  private start(messageId: string, isFirstTry: boolean): void {
    const asked = this.asked.get(messageId);
    if (!asked) return;
    const { sessionId, driverId, turn } = asked;
    const content = this.isAllowed(driverId) && !this.sink.isClosed() ? turn.now() : undefined;
    if (!content) {
      this.dropped(messageId);
      return;
    }
    try {
      const started = this.engine.startOwnTurn(sessionId, this.asRequest(messageId, asked, content));
      if (!started) this.dropped(messageId);
      // Its place among the running turns may have to be waited for, but the program changes files already.
      else if (started.turnId && content.reason.isHeld) void this.checkpoint(sessionId, started.turnId);
    } catch (err) {
      const waitsForRoom = canBeStoredLater(err);
      if (isFirstTry || waitsForRoom) {
        unrefTimer(setTimeout(() => this.start(messageId, false), waitsForRoom ? NEXT_TRY_MS : AGAIN_MS));
        return;
      }
      this.sayMissing(sessionId, messageId, driverId, content.reason.isHeld);
      this.dropped(messageId);
    }
  }

  private sayMissing(sessionId: string, messageId: string, driverId: DriverId, isHeld: boolean): void {
    try {
      this.engine.addNote({ sessionId, id: `${MISSING_OWN_TURN_NOTE}${messageId}`, tone: 'error', text: this.missingText(driverId, isHeld) });
    } catch { /* the store that fails here is the one the note would go to */ }
  }

  private missingText(driverId: DriverId, isHeld: boolean): string {
    const program = programAsking(driverId);
    return isHeld
      ? `${program} went on by itself, but what it said and did then could not be kept. It is missing here.`
      : `${program} could not be told that its work in the background has ended.`;
  }
}
