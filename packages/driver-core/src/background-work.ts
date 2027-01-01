import { STEP_END_UNTOLD, STEP_STILL_RUNS, STEP_WENT_ON } from '@goodvibes/contracts';
import { FROM_GOODVIBES } from '@goodvibes/contracts/message-notes';
import type { DriverCallResult } from './index.ts';

/** How a call went, without saying which. */
export type DriverCallOutcome = Omit<DriverCallResult, 'callId'>;

/** What the row of a call says that goes on after its reply. */
export const LEFT_RUNNING: DriverCallOutcome = { status: 'done', detail: STEP_STILL_RUNS };

/** The same where nobody will tell how it ends, as in a chat that came from another computer. */
export const WENT_ON: DriverCallOutcome = { status: 'done', detail: STEP_WENT_ON };

/** The program finished its reply without telling how the call had ended. It may still run. */
export const END_UNTOLD: DriverCallOutcome = { status: 'done', detail: STEP_END_UNTOLD };

/** And once it has ended because its program has. */
export const endedWithProgram = (program: string): DriverCallOutcome => ({ status: 'cancelled', detail: `Ended together with ${program}` });

/** What an outside program goes on with by itself after its reply. */
export interface DriverBackgroundWork {
  readonly id: string;
  readonly kind: 'shell' | 'monitor' | 'subagent' | 'task';
  readonly label: string;
  /** The program waits for its end, as it does not for every command. */
  readonly isAwaited?: boolean | undefined;
  /** The whole text of a command, by which its processes are found. */
  readonly command?: string | undefined;
}

/** About as much as stands in one row of the wider screens. */
const LABEL_CHARS = 140;
const MAX_NAMED = 10;

/** `idPart` stays whole however long the name is: the program finds the work again by it. */
export function backgroundWorkLabel(name: string | undefined, fallback: string, idPart: string): string {
  const shown = name?.replace(/\s+/g, ' ').trim() || fallback;
  const room = Math.max(LABEL_CHARS - idPart.length, 0);
  return (shown.length > room ? `${shown.slice(0, Math.max(room - 1, 0)).trimEnd()}…` : shown) + idPart;
}

const WITH_A_RESULT: ReadonlySet<DriverBackgroundWork['kind']> = new Set(['subagent', 'task']);

/** Whether the program goes on once this is done. Commands and watchers run without an end, a server for example. */
export function bringsResult({ kind, isAwaited }: DriverBackgroundWork): boolean {
  return isAwaited === true || WITH_A_RESULT.has(kind);
}

function listed(said: string, work: readonly DriverBackgroundWork[]): string {
  const lines = work.slice(0, MAX_NAMED).map(({ kind, label }) => `- ${kind}: ${label}`);
  if (work.length > MAX_NAMED) lines.push(`- and ${work.length - MAX_NAMED} more`);
  return [`${FROM_GOODVIBES}: ${said} Do not wait for anything on this list: none of it will report back.]`, ...lines].join('\n');
}

/** Tells a program what it had running when the process before this one ended. */
export const lostWorkNote = (work: readonly DriverBackgroundWork[]): string =>
  listed('You are running in a new process. What you had left in the background was ended together with the old one.', work);

/** Tells a program that goes on what was ended with a stopped reply. */
export const stoppedWorkNote = (work: readonly DriverBackgroundWork[]): string =>
  listed('Your last reply was stopped, and what it had started in the background was ended with it. What you had running before goes on.', work);

/** Goes before the message after a reply GoodVibes ended because the model's service failed. */
export const STOPPED_ON_FAILURE_NOTE =
  `${FROM_GOODVIBES}: Your last reply was cut short by a failure of the model service, not by the user. Where a tool call says it was interrupted, that failure is what ended it.]`;
