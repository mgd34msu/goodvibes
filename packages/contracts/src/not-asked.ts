/** An agent of a room that a message didn't reach. */
export interface NotAsked {
  readonly displayName: string;
  readonly reason: string;
}

/** Every reason once, with the names of all it holds for, as they stand in a sentence. */
export function notAskedByReason(notAsked: readonly NotAsked[]): ReadonlyArray<{ readonly who: string; readonly reason: string }> {
  const names = new Map<string, string[]>();
  for (const { displayName, reason } of notAsked) names.set(reason, [...names.get(reason) ?? [], displayName]);
  return [...names].map(([reason, all]) => ({ who: new Intl.ListFormat('en').format(all), reason }));
}
