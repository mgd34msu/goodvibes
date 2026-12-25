/**
 * What keeps the key or sign-in of a provider from working for now, as the service and its clients see it.
 * Without zod, so the web app's first load stays small.
 */

export interface KeyHold {
  /** `refused`: the provider did not accept it. `waiting`: it takes no more requests until then. */
  readonly why: 'refused' | 'waiting';
  readonly until: number;
}

export function keyHoldLine({ why, until }: KeyHold): string {
  if (why === 'refused') return 'refused';
  return `rate limited until ${new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}
