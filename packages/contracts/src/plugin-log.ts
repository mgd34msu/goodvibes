export interface PluginLogLine {
  /** Mostly `debug`, `info`, `warn` or `error`; a plugin may write any word. */
  readonly level: string;
  readonly message: string;
  readonly timestamp: number;
}

/** What a plugin wrote to its log since the service was started, with what the service noted about it. */
export interface PluginLog {
  /** The oldest first. */
  readonly lines: readonly PluginLogLine[];
  /** How many older lines are gone, because only the last ones are kept. */
  readonly dropped: number;
}

/** The event that says a plugin's log goes on. It comes once after each reading of that log. */
export const PLUGIN_LOGGED = 'plugin.logged';
