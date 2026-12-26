/** An update of GoodVibes the user has asked for, and how it ended. */
export interface UpdateJob {
  readonly status: 'running' | 'done' | 'failed';
  readonly message: string;
  /** Nobody has been shown yet how it ended. */
  readonly isUntold?: boolean | undefined;
}

/** Why the newest version is not installed here. */
export interface UpdateProblem {
  readonly message: string;
  /** This version is not tried again; the next one is. */
  readonly isFinal: boolean;
}

/** What `daemon.update.check`, `daemon.update.install` and `daemon.update.status` answer about the version. */
export interface UpdateOverview {
  /** The version that runs. From a Git checkout with its commit: `4.5.0 (1a2b3c4)`. */
  readonly installed: string;
  /** Absent while nobody has looked. */
  readonly newest?: string | undefined;
  readonly isNewer: boolean;
  readonly job?: UpdateJob | undefined;
  /** Set when an earlier update to the newest version has failed. */
  readonly problem?: UpdateProblem | undefined;
  /** Where the desktop app is that this service came with. Both are updated together. */
  readonly desktopApp?: string | undefined;
}
