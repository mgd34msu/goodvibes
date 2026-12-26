/** Commands on the registered SSH hosts. Without zod, so the web app's first load stays small. */

/** One of them, running or over. They are known until GoodVibes ends. */
export interface SshRun {
  readonly id: string;
  readonly hostId: string;
  /** The name of the host. */
  readonly host: string;
  readonly command: string;
  /** The conversation whose agent runs it. */
  readonly sessionId?: string | undefined;
  readonly state: 'running' | 'stopping' | 'ended';
  readonly startedAt: number;
  readonly endedAt?: number | undefined;
  /** Missing when it was stopped, and when nobody could learn it. */
  readonly exitCode?: number | undefined;
  /** How it ended, as a sentence. */
  readonly ending?: string | undefined;
  /** GoodVibes has nothing more to do with it, and could not find out whether it has ended on the host. */
  readonly mayStillRun?: true | undefined;
  /** How much it has written, and how much of that can be read. */
  readonly bytes: number;
  readonly kept: number;
}

/** A part of what a command has written. */
export interface SshRunOutput {
  readonly run: SshRun;
  /** Where this part begins, and where the next one does. */
  readonly from: number;
  readonly next: number;
  /** In the order it came. 1 is what the command writes as errors. */
  readonly pieces: ReadonlyArray<{ readonly stream: 0 | 1; readonly base64: string }>;
}

/** The type of the event that tells the apps that a command has begun, ended or been removed. */
export const SSH_RUNS_CHANGED = 'ssh.runs';
