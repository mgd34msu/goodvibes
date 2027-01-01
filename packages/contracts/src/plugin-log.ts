export interface PluginLogLine {
  /** Mostly `debug`, `info`, `warn` or `error`; a plugin may write any word. */
  readonly level: string;
  readonly message: string;
  readonly timestamp: number;
}

/** The last lines a plugin wrote to its log, with what the service noted about it. */
export interface PluginLog {
  /** The oldest first. */
  readonly lines: readonly PluginLogLine[];
  /** How many older lines are gone, because only the last ones are kept. */
  readonly dropped: number;
}

/** Whose log it is. A plugin has its own under its ID. A skill, hook or policy pack may have the same ID, so its kind stands before it. */
export const pluginLogName = (id: string, kind = 'plugin'): string => (kind === 'plugin' ? id : `${kind}:${id}`);

/** The event that says a log goes on, with its name as `pluginId`. It comes once after each reading of that log. */
export const PLUGIN_LOGGED = 'plugin.logged';
