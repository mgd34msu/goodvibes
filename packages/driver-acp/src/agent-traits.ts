/** What one agent does beyond the protocol, or needs that others do not. */
import type { AcpLongWork } from './open-turn.ts';

/** Looks at an agent's reports before they are shown. Each program gets its own. */
export interface AcpReportFilter {
  /** A prompt goes to the agent. */
  promptSent(): void;
  /** The report as it is shown, or nothing when it is not for the user. */
  report(update: Readonly<Record<string, unknown>>, sessionId: string): Readonly<Record<string, unknown>> | undefined;
  /** The agent asked for the text of a file, and got it or not. What is returned is shown as one more report. */
  fileRead(path: string, served: boolean): Readonly<Record<string, unknown>> | undefined;
}

/** What is kept of one run of the program. */
export interface AcpProgramTraits {
  readonly reports: AcpReportFilter;
  /** The agent goes on with work after it has answered a prompt, and ends each reply with a `usage_update`. */
  readonly longWork?: AcpLongWork | undefined;
}

export interface AcpAgentTraits {
  /** The agent asks GoodVibes for the text of files instead of opening them. */
  readonly readsFilesThroughUs?: boolean | undefined;
  /** The agent takes MCP servers over HTTP, also in a version whose opening answer says nothing about them. */
  readonly takesHttpServers?: boolean | undefined;
  readonly program?: (() => AcpProgramTraits) | undefined;
  /**
   * The sign-in page named in a line the agent writes, between its messages or on stderr. Throws for
   * one that cannot be used.
   */
  readonly signInLink?: ((line: string, from: 'stdout' | 'stderr') => string | undefined) | undefined;
  /** The agent decides which models it takes: its refusal is the answer, also for one it did not list. */
  readonly decidesOnModels?: boolean | undefined;
  /** Stored conversations are reopened with `session/resume` and never with `session/load`. */
  readonly onlyResumes?: boolean | undefined;
  /**
   * A reply the user stopped stays open until the agent has ended it, or until this long has passed and
   * the program was ended for it. The program is replaced after every Stop.
   */
  readonly stopLimitMs?: number | undefined;
  /** The input tokens the agent reports leave out the ones read from the cache. */
  readonly countsCachedApart?: boolean | undefined;
  /** What the agent takes along when a conversation is set up; it depends on its answer to the opening message. */
  readonly sessionExtras?: ((
    answer: Readonly<Record<string, unknown>>,
    given: { readonly instructions: string; readonly mcpServers: readonly string[] },
  ) => AcpSessionExtras) | undefined;
}

export interface AcpSessionExtras {
  readonly meta?: Readonly<Record<string, unknown>> | undefined;
  /** The instructions are in `meta`. Otherwise they go with the first message. */
  readonly takesInstructions: boolean;
}
