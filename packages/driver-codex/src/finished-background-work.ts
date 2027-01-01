/** Commands and helpers that end after the reply that left them running. Codex waits for a message then, so it gets one. */
import { firstChars, lastChars, ownTurnName, type OwnTurnCause } from '@goodvibes/contracts';
import type { DriverSessionOptions } from '@goodvibes/driver-core';
import { words, type Fields } from './fields.ts';
import { ENDED_BY_CODEX } from './tool-display.ts';

const MAX_COMMAND_CHARS = 200;
/** What failed can stand at the beginning of an output as well as at its end. */
const MAX_OUTPUT_START_CHARS = 1_000;
const MAX_OUTPUT_END_CHARS = 3_000;
/** Somebody ended the command from outside (Ctrl+C or `kill`), as one does with a server, or Codex did: nothing came of it. */
const ENDED_FROM_OUTSIDE: ReadonlySet<unknown> = new Set([130, 143, ENDED_BY_CODEX]);

export interface EndedWork {
  readonly cause: OwnTurnCause;
  /** The same for Codex. */
  readonly report: string;
}

function shortened(said: string): string {
  const left = said.length - MAX_OUTPUT_START_CHARS - MAX_OUTPUT_END_CHARS;
  return left <= 0 ? said : `${firstChars(said, MAX_OUTPUT_START_CHARS)}\n[... ${left} characters left out ...]\n${lastChars(said, MAX_OUTPUT_END_CHARS)}`;
}

const withText = (heading: string, title: string, said: string | undefined): string =>
  (said ? `${heading}\n${title}:\n${shortened(said)}` : heading);

/** Nothing for a command that has nothing to tell. */
export function endedCommand(item: Fields): EndedWork | undefined {
  const { exitCode } = item;
  if (ENDED_FROM_OUTSIDE.has(exitCode)) return undefined;
  const command = words(item['command']);
  const code = typeof exitCode === 'number' ? exitCode : undefined;
  const how = code === undefined ? 'has ended' : `${code === 0 ? 'has finished' : 'has failed'} with exit code ${code}`;
  return {
    cause: {
      kind: 'command',
      result: code === undefined ? 'unknown' : code === 0 ? 'finished' : 'failed',
      ...ownTurnName(command),
      ...(code !== undefined ? { exitCode: code } : {}),
    },
    report: withText(`A command ${how}${command ? `: ${firstChars(command, MAX_COMMAND_CHARS)}` : '.'}`, 'Its output', words(item['aggregatedOutput'])),
  };
}

export function endedHelper({ name, turn, said, callId }: {
  readonly name: string | undefined;
  /** The helper's own last turn, as Codex says it has ended. */
  readonly turn: Fields | undefined;
  readonly said: string | undefined;
  readonly callId: string | undefined;
}): EndedWork {
  const status = turn?.['status'];
  const result = status === 'failed' ? 'failed' : status === 'interrupted' ? 'cancelled' : 'finished';
  const how = result === 'cancelled' ? 'was stopped' : `has ${result}`;
  return {
    cause: { kind: 'helper', result, ...ownTurnName(name), ...(callId !== undefined ? { callId } : {}) },
    report: withText(`The helper${name ? ` ${name}` : ' you started'} ${how}.`, 'Its last message', said),
  };
}

/** How a report begins, by which it is told from a message of the user in what Codex has stored. */
export const REPORT_BEGINNING = 'This is a report by GoodVibes, not a message of the user. Work you left running has ended since:';

function reportText(ended: readonly EndedWork[]): string {
  return [
    REPORT_BEGINNING,
    ...ended.map(({ report }) => report),
    'Go on with what depended on it. If nothing did, say in a sentence what came of it.',
    // Codex never answers a message with half a character in it.
  ].join('\n\n').replace(/\p{Surrogate}/gu, '\ufffd');
}

/** What Codex has not been told of, and the one turn that is asked for to tell it. */
export class CodexEndedWork {
  private untold: readonly EndedWork[] = [];
  private asked: { told: readonly EndedWork[]; text: string | undefined } | undefined;

  constructor(
    private readonly ask: DriverSessionOptions['onOwnTurn'],
    private readonly takesMessages: () => boolean,
  ) {}

  add(ended: EndedWork): void {
    if (!this.ask) return;
    this.untold = [...this.untold, ended];
    if (!this.asked) this.askForTurn(this.ask);
  }

  /** Codex is sent this message, which can be the report. */
  sent(message: string): void {
    const { asked, ask } = this;
    if (!asked?.text || !message.includes(asked.text)) return;
    this.asked = undefined;
    this.untold = this.untold.filter((ended) => !asked.told.includes(ended));
    if (this.untold.length > 0 && ask) this.askForTurn(ask);
  }

  private askForTurn(ask: NonNullable<DriverSessionOptions['onOwnTurn']>): void {
    const asked: NonNullable<typeof this.asked> = { told: [], text: undefined };
    this.asked = asked;
    try {
      ask({
        now: () => {
          if (this.asked !== asked || !this.takesMessages()) return undefined;
          asked.told = this.untold;
          asked.text = reportText(asked.told);
          return { reason: { isHeld: false, causes: asked.told.map(({ cause }) => cause) }, text: asked.text };
        },
        onDropped: () => {
          if (this.asked !== asked) return;
          this.asked = undefined;
          this.untold = [];
        },
      });
    } catch {
      // Its own affair.
    }
  }
}
