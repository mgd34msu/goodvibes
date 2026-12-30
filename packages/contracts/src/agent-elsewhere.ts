/**
 * Why the agent of a chat that works on another of the user's computers did not get to its end, as it stands in the chat
 * here, and how that is told from a failure on this computer: its words are about the other one.
 */

/** Ends what is said while the answer can still come. */
const STILL_COMES = ' arrives here.';

/** `why` is what the other computer says. */
export const failedThere = (computer: string, why: string): string => `The agent on ${computer} did not finish: ${why}`;

/** `hasArrived`: that computer had said that it has the agent. */
export const lostThere = (computer: string, hasArrived: boolean): string => (hasArrived
  ? `${computer} could not be reached any more while it worked on this. It may still be working on it, so it was not run again. When it is back, what the agent writes${STILL_COMES}`
  : `${computer} could not be reached any more. It had not said yet whether this arrived there, so it was not run again. If it did, the answer${STILL_COMES}`);

export const unlinkedThere = (computer: string, hasArrived: boolean): string =>
  `${computer} is not linked with this computer any more. ${hasArrived
    ? 'What the agent does there does not arrive here. It may be done in part or in full, so it was not run again.'
    : 'It had not said yet whether this arrived there, so it was not run again.'}`;

/** It has finished, and what came of it only arrives when GoodVibes is updated there. */
export const heldBackThere = (computer: string, isStep: boolean): string =>
  `${computer} has finished this${isStep ? ' step' : ''}, and the text is in the session there. Its version of GoodVibes could not hand it over, `
  + `because it has more than 4 MB or the link broke off too often. Update GoodVibes on ${computer}, and ${isStep ? 'the workflow goes on here.' : `the text${STILL_COMES}`}`;

const FAILED = /^(The agent on .{1,300}? did not finish): ([^]+)$/;
const NOT_FINISHED = /^(.{1,300}? (?:could not be reached any more(?: while it worked on this|(?=\. It had not said yet ))|is not linked with this computer any more|has finished this, and the text is in the session there))\. ([^]+)$/;

const IS_LOST = /could not be reached any more(?: while it worked on this)?$/;
const IS_UNLINKED = /is not linked with this computer any more$/;

/**
 * What such a text says has happened, and the rest of it: with `hasFailed` in the words of the other computer. `ifAgain` is
 * what comes of a further try. Undefined for the reason of any other failure.
 */
export function aboutElsewhere(text: string): { readonly what: string; readonly more: string; readonly hasFailed: boolean; readonly ifAgain: string } | undefined {
  const failed = FAILED.exec(text);
  const [, what, more] = failed ?? NOT_FINISHED.exec(text) ?? [];
  if (what === undefined || more === undefined) return undefined;
  const ifAgain = failed ? 'it runs there again.'
    : IS_LOST.test(what) ? 'it runs there as soon as that computer can be reached.'
      : IS_UNLINKED.test(what) ? 'it runs on this computer if the project is here.' : 'it runs there again.';
  return { what, more, hasFailed: failed !== null, ifAgain: `If you try again, ${ifAgain}` };
}

/** Whether the answer can still come although the agent counts as failed here. */
export const stillComes = (text: string): boolean => !FAILED.test(text) && NOT_FINISHED.test(text) && text.endsWith(STILL_COMES);
