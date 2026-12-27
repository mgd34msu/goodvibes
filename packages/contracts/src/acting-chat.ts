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

export const ledFromChannel = (what: string): string => `This chat is led by messages from a channel, so it can't use ${what}.`;
/** For what such a chat can do in part. */
export const ledSoOnly = (can: string): string => `This chat is led by messages from a channel, so it can only ${can}.`;

/** Why a tool was refused whose input doesn't say what would happen. */
export const notRunUnchecked = (why: string): string => `It can't be checked what this would do, so it was not run: ${why}`;

/** The chat something is done for, or why it is not done. `what` is what the chat wants to use, such as "your channels". */
export function actingChat(named: string | undefined, checks: ChatChecks, what: string): ActingChat {
  const given = named?.trim();
  if (named !== undefined && !given) return { refusal: 'The ID of the chat is empty.' };
  const caller = checks.caller?.trim() || undefined;
  if (caller && given && given !== caller) return { refusal: 'A chat can only act in its own name.' };
  const sessionId = given ?? caller;
  if (checks.isLedFromChannel?.(sessionId ?? '')) return { refusal: ledFromChannel(what) };
  if (sessionId && checks.isKnown && !checks.isKnown(sessionId)) {
    return { refusal: 'This chat is closed or no longer exists.' };
  }
  return { sessionId };
}

/** What the service hands a module to tell the chats apart. */
export interface ModuleChats {
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
}

/** Which chat acts in a module that uses `what`: a tool answers with the refusal, a call fails with it. */
export function chatsOf(chats: ModuleChats | undefined, what: string): {
  readonly ofTool: (sessionId: string | undefined) => ActingChat;
  readonly ofCall: (sessionId?: string) => string | undefined;
} {
  const acting = (sessionId: string | undefined): ActingChat => actingChat(sessionId, {
    caller: chats?.resolveCallerSessionId?.(), isLedFromChannel: chats?.isNonOwnerSession, isKnown: chats?.isKnownSession,
  }, what);
  return {
    ofTool: (sessionId) => acting(sessionId?.trim() || undefined),
    ofCall: (sessionId) => {
      const chat = acting(sessionId);
      if (chat.refusal !== undefined) throw new Error(chat.refusal);
      return chat.sessionId;
    },
  };
}
