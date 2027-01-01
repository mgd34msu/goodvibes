import { OwnTurnReasonSchema, type AttachmentRecord, type DriverId, type MessageRecord, type OwnTurnReason } from '@goodvibes/contracts';

/** A turn an outside program began by itself, or is to begin because its background work has ended. */
export interface OwnTurnRequest {
  /** Made once for the turn, so that asking for it again never makes two. */
  readonly messageId: string;
  /** The program that goes on, whatever the user has picked for the next message. */
  readonly driverId: DriverId;
  readonly reason: OwnTurnReason;
  /** The reason in words, or the text the program is to be sent. */
  readonly content: string;
  /** The user wrote the content in the program's own app, and it is stored as a message of theirs. */
  readonly isTyped?: boolean | undefined;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
}

/** Whoever made the requests hears what becomes of those that had to wait. */
export interface OwnTurnOwner {
  /** Its time has come: the turn as it is by now, or `undefined` when there is no need of it any more. */
  ready(sessionId: string, waiting: OwnTurnRequest): OwnTurnRequest | undefined;
  /** The user stopped the program or deleted the waiting turn. */
  dropped(messageId: string): void;
}

/** The reason as a stored message takes it. */
export function storedOwnTurn({ isHeld, causes }: OwnTurnReason): NonNullable<MessageRecord['ownTurn']> {
  return { isHeld, causes: [...causes] };
}

export function readOwnTurn(value: unknown): OwnTurnReason | undefined {
  return value === undefined ? undefined : OwnTurnReasonSchema.safeParse(value).data;
}
