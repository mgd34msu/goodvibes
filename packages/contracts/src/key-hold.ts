/**
 * What keeps the key or sign-in of a provider from working for now, as the service and its clients see it.
 * Without zod, so the web app's first load stays small.
 */

export type KeyHold =
  /** `refused`: the provider did not accept it. `waiting`: it takes no more requests until then. */
  | { readonly why: 'refused' | 'waiting'; readonly until: number }
  /** The password manager `by` keeps it, and was asked for it, but has not answered yet. */
  | { readonly why: 'awaited'; readonly by: string }
  /** That one did not give it. */
  | { readonly why: 'not-given'; readonly by: string; readonly problem: string };

export function keyHoldLine(hold: KeyHold): string {
  switch (hold.why) {
    case 'refused': return 'refused';
    case 'waiting': return `rate limited until ${new Date(hold.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    case 'awaited': return `waiting for ${hold.by}`;
    case 'not-given': return `not given by ${hold.by}`;
  }
}

/** What there is to do about it, or why it is so, where there is room for a sentence. */
export function keyHoldReason(hold: KeyHold): string | undefined {
  switch (hold.why) {
    case 'awaited': return `${hold.by} has not given the key yet. Unlock it if it is locked.`;
    case 'not-given': return hold.problem;
    default: return undefined;
  }
}

/**
 * What is known, without waiting, of a key that another password manager keeps. With neither a value nor a problem, that
 * one was asked for it and has not answered yet.
 */
export interface OutsideKey {
  /** The name of the password manager. */
  readonly by: string;
  readonly value?: string | undefined;
  /** Why it was not given when it was last asked for. */
  readonly problem?: string | undefined;
}
