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

/** A key that was asked for, when `refusal` came instead of it. Its sentence names the password manager. */
export const refusedKey = (refusal: unknown): OutsideKey => ({ by: '', problem: refusal instanceof Error ? refusal.message : String(refusal) });

/** What keeps something from the keys it needs: one that is on its way comes before one that was not given. */
export function holdOfKeys(keys: readonly (OutsideKey | undefined)[]): KeyHold | undefined {
  const missing = keys.flatMap((key) => (key && key.value === undefined ? [key] : []));
  const awaited = missing.find(({ problem }) => problem === undefined);
  if (awaited) return { why: 'awaited', by: awaited.by };
  return missing.flatMap(({ by, problem }): KeyHold[] => (problem === undefined ? [] : [{ why: 'not-given', by, problem }]))[0];
}

/** What the lists of the mailboxes and calendars said of keys that are kept outside, so that they can be told when it is different. */
export class HeldKeys {
  /** By the ID of a mailbox or calendar. */
  private readonly said = new Map<string, string>();

  constructor(private readonly keysOf: (id: string) => readonly (OutsideKey | undefined)[]) {}

  private of(id: string): { readonly hold: KeyHold | undefined; readonly reason: string | undefined } {
    const hold = holdOfKeys(this.keysOf(id));
    return { hold, reason: hold && keyHoldReason(hold) };
  }

  /** What to say while its keys are on their way. When they were not given, the failed attempt to sign in with them says more. */
  awaited(id: string): string | undefined {
    const { hold, reason } = this.of(id);
    // What was said before stands in other lists until those are told.
    if (reason !== undefined && !this.said.has(id)) this.said.set(id, reason);
    return hold?.why === 'awaited' ? reason : undefined;
  }

  /** Those of which something else is to be said by now, and whether they have what they need. */
  changed(): readonly { readonly id: string; readonly isGiven: boolean }[] {
    return [...this.said].flatMap(([id, before]) => {
      const { hold, reason } = this.of(id);
      if (reason === before) return [];
      if (reason === undefined) this.said.delete(id);
      else this.said.set(id, reason);
      return [{ id, isGiven: !hold }];
    });
  }
}
