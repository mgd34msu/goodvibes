/** The state of a plugin, skill, hook pack or policy pack in the words of the screens. */
const WORDS: Readonly<Record<string, string>> = {
  loading: 'starting',
  active: 'runs',
  disabled: 'stopped',
  quarantined: 'held back',
  error: "didn't start",
};

export const pluginStateLabel = (state: string | undefined): string => WORDS[state ?? ''] ?? state ?? 'unknown';

/** Beside the state of one that runs because the version installed over it didn't start. */
export const NEWER_ONE_DOWN = "newer one didn't start";

/** The same of all of them, for what is said when they were loaded again. */
export function newerOnesDownLine(plugins: ReadonlyArray<{ readonly olderRuns?: unknown }>): string | undefined {
  const count = plugins.filter(({ olderRuns }) => olderRuns === true).length;
  if (count === 0) return undefined;
  return count === 1 ? "One runs in its older version, as the newer one didn't start." : `${count} run in their older versions, as the newer ones didn't start.`;
}

/** What became of one, with the reason when there is one. Of one that runs, that is what of it doesn't work. */
export function pluginStateSentence(name: string, state: string | undefined, reason?: string): string {
  if (state === 'active' && reason) return `"${name}" runs. ${reason}`;
  const isWhole = state === 'active' || state === 'error';
  return `"${name}" ${isWhole ? '' : 'is '}${pluginStateLabel(state)}${reason ? `: ${reason}` : '.'}`;
}

/** What the owner can do with one now. One that is held back runs only once its reason is gone. */
export function pluginLoadAction(state: string | undefined): 'load' | 'stop' | undefined {
  if (state === 'disabled' || state === 'error') return 'load';
  return state === 'quarantined' ? undefined : 'stop';
}
