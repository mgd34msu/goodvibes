/** Why GoodVibes no longer looks at the checks of a branch. Without a reason they have all passed. */
export type WatchEnd = 'gone' | 'no-checks' | undefined;

export const watchEndText = (endedBy: WatchEnd): string =>
  endedBy === 'gone' ? 'The branch is gone' : endedBy === 'no-checks' ? 'No checks showed up within a day' : 'Everything passed';
