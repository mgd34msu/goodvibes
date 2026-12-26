/** The state of a plugin, skill, hook pack or policy pack in the words of the screens. */
const WORDS: Readonly<Record<string, string>> = {
  loading: 'starting',
  active: 'runs',
  disabled: 'stopped',
  quarantined: 'held back',
  error: "didn't start",
};

export const pluginStateLabel = (state: string | undefined): string => WORDS[state ?? ''] ?? state ?? 'unknown';

/** What became of one, with the reason when there is one. Of one that runs, that is what of it doesn't work. */
export function pluginStateSentence(name: string, state: string | undefined, reason?: string): string {
  if (state === 'active' && reason) return `"${name}" runs. ${reason}`;
  const isWhole = state === 'active' || state === 'error';
  return `"${name}" ${isWhole ? '' : 'is '}${pluginStateLabel(state)}${reason ? `: ${reason}` : '.'}`;
}

/**
 * What the owner can do with one now. One that is held back runs only once its reason is gone. `olderRuns`: a newer version
 * did not start, and the one before goes on.
 */
export function pluginLoadAction({ state, olderRuns }: { readonly state?: string | undefined; readonly olderRuns?: boolean | undefined }): 'load' | 'stop' | undefined {
  if (state === 'disabled' || (state === 'error' && !olderRuns)) return 'load';
  return state === 'quarantined' ? undefined : 'stop';
}
