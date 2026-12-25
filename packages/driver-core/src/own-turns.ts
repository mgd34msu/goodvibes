import type { OwnTurnReason } from '@goodvibes/contracts';

/** A turn a program began by itself, or one it needs because work it waits for has ended. */
export interface DriverOwnTurn {
  /** What the turn is for by now; `undefined` once there is no need of it any more. */
  now(): DriverOwnTurnContent | undefined;
  /** The turn never comes, or is over. What was kept for it and not shown is no longer needed. */
  onDropped(): void;
}

export interface DriverOwnTurnContent {
  readonly reason: OwnTurnReason;
  /** What the program is to be sent. Without it the program already does the turn and is sent nothing. */
  readonly text?: string | undefined;
}
