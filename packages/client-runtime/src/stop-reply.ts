/** Which reply a press of Stop is for. */

/** What came up less than this ago has not been read yet, so a press can't be meant for it. */
const JUST_SHOWN_MS = 600;

let last: { readonly sessionId: string; readonly turnId: string; readonly at: number } | undefined;

/**
 * What `turn.cancel` is asked with for the reply on the screen. A second press right after the first is for the same one:
 * the reply to a message that waited behind it may have begun in between.
 */
export function replyToStop(sessionId: string, shownTurnId: string | null | undefined): { readonly sessionId: string; readonly turnId?: string } {
  const at = Date.now();
  if (last?.sessionId === sessionId && at - last.at < JUST_SHOWN_MS) return { sessionId, turnId: last.turnId };
  // Work that goes on after a reply belongs to none.
  if (!shownTurnId) return { sessionId };
  last = { sessionId, turnId: shownTurnId, at };
  return { sessionId, turnId: shownTurnId };
}
