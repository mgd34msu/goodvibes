/** What a module knows about the chats, to tell which of them may use what is the person's own. */
export interface ChatChecks {
  /** The chat the call comes from, when an agent or a device bound to one chat makes it. */
  readonly caller?: string | undefined;
  /** Asked for a call without a chat too, with an empty text. */
  readonly isLedFromChannel?: ((sessionId: string) => boolean) | undefined;
  readonly isKnown?: ((sessionId: string) => boolean) | undefined;
}

export type ActingChat =
  | { readonly sessionId: string | undefined; readonly refusal?: undefined }
  | { readonly refusal: string };

/** The chat something is done for, or why it is not done. `what` is what the chat wants to use, such as "your channels". */
export function actingChat(named: string | undefined, checks: ChatChecks, what: string): ActingChat {
  const given = named?.trim();
  if (named !== undefined && !given) return { refusal: 'The ID of the chat is empty.' };
  const caller = checks.caller?.trim() || undefined;
  if (caller && given && given !== caller) return { refusal: 'A chat can only act in its own name.' };
  const sessionId = given ?? caller;
  if (checks.isLedFromChannel?.(sessionId ?? '')) {
    return { refusal: `This chat is led by messages from a channel, so it can't use ${what}.` };
  }
  if (sessionId && checks.isKnown && !checks.isKnown(sessionId)) {
    return { refusal: 'This chat is closed or no longer exists.' };
  }
  return { sessionId };
}
