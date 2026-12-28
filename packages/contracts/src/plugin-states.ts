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

interface PluginRow {
  readonly id: string;
  readonly kind?: string | undefined;
}

/** The event with the status of one as it is now, whenever that is another one. */
export const PLUGIN_STATUS = 'plugin.status';
/** Reasons of `plugin.changed` for one whose status comes in that event. */
export type PluginStep = 'loading' | 'loaded' | 'ended';
const STEPS: ReadonlySet<unknown> = new Set<PluginStep>(['loading', 'loaded', 'ended']);

/** What an event says about a list of plugins: which row is another one now, or that the list has to be read again. */
export function pluginRowIn<T extends PluginRow>(event: { readonly type: string }): T | 'read' | undefined {
  const { type, reason, plugin } = event as { readonly type: string; readonly reason?: string; readonly plugin?: T };
  if (type === PLUGIN_STATUS) return plugin;
  return type === 'plugin.changed' && !STEPS.has(reason) ? 'read' : undefined;
}

/** The list with this row as it is now. A plugin and a skill may have the same id. */
export function withPluginRow<T extends PluginRow>(rows: readonly T[], row: T): T[] {
  const { id, kind = 'plugin' } = row;
  const at = rows.findIndex((one) => one.id === id && (one.kind ?? 'plugin') === kind);
  return at < 0 ? [...rows, row] : rows.with(at, row);
}

/** What the service answers about the pages of plugins. */
export interface PluginPanelsAnswer<T> {
  readonly panels?: readonly T[] | undefined;
  /** The plugins that are still being loaded, or only gone until their new version has begun. Their pages aren't listed yet. */
  readonly stillLoading?: readonly string[] | undefined;
}

/**
 * The pages as they are now, with those of `before` whose plugins are still being loaded: one that isn't in the list is
 * closed, and what is typed there is lost.
 */
export function panelsNow<T extends { readonly pluginId: string }>(
  before: readonly T[],
  { panels = [], stillLoading = [] }: PluginPanelsAnswer<T>,
  keyOf: (panel: T) => string,
): T[] {
  if (stillLoading.length === 0) return [...panels];
  const now = new Map(panels.map((panel) => [keyOf(panel), panel]));
  for (const panel of before) {
    const key = keyOf(panel);
    if (!now.has(key) && stillLoading.includes(panel.pluginId)) now.set(key, panel);
  }
  const places = new Map(before.map((panel, at) => [keyOf(panel), at]));
  const placeOf = (key: string): number => places.get(key) ?? before.length;
  return [...now].sort(([a], [b]) => placeOf(a) - placeOf(b)).map(([, panel]) => panel);
}

/** What the owner can do with one now. One that is held back runs only once its reason is gone. */
export function pluginLoadAction(state: string | undefined): 'load' | 'stop' | undefined {
  if (state === 'disabled' || state === 'error') return 'load';
  return state === 'quarantined' ? undefined : 'stop';
}
