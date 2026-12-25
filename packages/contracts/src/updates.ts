/** An update of GoodVibes the user has asked for, and how it ended. */
export interface UpdateJob {
  readonly status: 'running' | 'done' | 'failed';
  readonly message: string;
}

/** What `daemon.update.check`, `daemon.update.install` and `daemon.update.status` answer about the version. */
export interface UpdateOverview {
  /** The version that runs. From a Git checkout with its commit: `4.5.0 (1a2b3c4)`. */
  readonly installed: string;
  /** Absent while nobody has looked. */
  readonly newest?: string | undefined;
  readonly isNewer: boolean;
  readonly job?: UpdateJob | undefined;
}
