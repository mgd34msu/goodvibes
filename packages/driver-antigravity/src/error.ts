import { constants } from 'node:os';
import { AcpHostError } from '@goodvibes/driver-acp';

/** Something the user has to know. Its words are shown as they are. */
export class AntigravityError extends Error {
  override readonly name = 'AntigravityError';
}

/** The error an ACP session was ended with, without the words about the session around it. */
export function innerError(err: unknown): unknown {
  return err instanceof AcpHostError && err.causeError !== undefined ? innerError(err.causeError) : err;
}

/** How a program ended by itself. A shell's numbers above 128 stand for the signal that ended it. */
export function endedWith(code: number | undefined): string {
  if (code === undefined) return 'ended by itself';
  const signal = Object.entries(constants.signals).find(([, number]) => number === code - 128)?.[0];
  return signal ? `was ended by ${signal}` : `ended by itself with exit code ${code}`;
}
