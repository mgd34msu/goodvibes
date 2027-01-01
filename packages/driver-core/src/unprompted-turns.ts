import type { OwnTurnReason } from '@goodvibes/contracts';

/** A turn a program began by itself, or one it needs because work it waits for has ended. */
export interface DriverOwnTurn {
  /** What the turn is for by now; `undefined` once there is no need of it any more. */
  now(): DriverOwnTurnContent | undefined;
  /** The turn never comes, or is over. What was kept for it and not shown is no longer needed. */
  onDropped(): void;
}

/** A message the user wrote in the program's own app, in the conversation GoodVibes has with it. */
export interface DriverTypedMessage {
  /** The program's own id of it. A message with the same id is shown once. */
  readonly id: string;
  readonly text: string;
  readonly files: ReadonlyArray<{ readonly name: string; readonly mimeType: string; readonly dataBase64: string }>;
}

export interface DriverOwnTurnContent {
  readonly reason: OwnTurnReason;
  /** The turn is the answer to this, so it stands before it in the place of the reason. */
  readonly typed?: DriverTypedMessage | undefined;
  /** What the program is to be sent. Without it the program already does the turn and is sent nothing. */
  readonly text?: string | undefined;
}
