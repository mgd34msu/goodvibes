/** Shows a command typed with `!` where what is written stays: with `--inline`, with `--accessible` and without a terminal. */
import { asDrawn, formatRunning, linesAsDrawn } from '@goodvibes/client-runtime';
import { firstChars } from '@goodvibes/contracts';
import { sanitizeDisplayText } from '../tui/ansi-sanitize.ts';
import type { CommandView, RunningCommand } from '../shell-command-runner.ts';

/** After as long without output, the line that says what runs is below it again. */
const QUIET_MS = 300;
const FIRST_NOTE_MS = 10_000;
const MAX_NAME_CHARS = 40;
/** A begun line that is as long is written without its end. */
const MAX_BEGUN_CHARS = 8192;

/** Whether a new line begins after `text`. Undefined when that has only colors, or says when to show what was drawn. */
export function endsLine(text: string): boolean | undefined {
  const end = text.slice(-200).replace(/\x1b\[(?:[\d;:]*m|\?2026[hl])/g, '');
  return end === '' ? undefined : end.endsWith('\n');
}

export interface LinePlace {
  readonly write: (text: string, isError: boolean) => void;
  /** Whether what was written last has ended its line. */
  readonly isAtLineStart: () => boolean;
  /** The terminal can write over a line, so it gets everything as it comes. Otherwise it gets whole lines. */
  readonly canDraw: boolean;
  /** Somebody sits here who can stop the command. */
  readonly isTyped: boolean;
  /** Has `label` in front of the line that is being typed. */
  readonly drawPrompt: (label: string) => void;
}

export function commandInLines({ write, isAtLineStart, canDraw, isTyped, drawPrompt }: LinePlace): CommandView {
  const begun = ['', ''];
  let isColored = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let show = (): void => {};
  const later = (ms: number): void => {
    clearTimeout(timer);
    timer = setTimeout(show, ms);
  };
  return {
    onStart: ({ command, startedAt }: RunningCommand) => {
      if (!isTyped) return;
      const whole = sanitizeDisplayText(command);
      const name = whole.length > MAX_NAME_CHARS ? `${firstChars(whole, MAX_NAME_CHARS)}…` : whole;
      show = () => {
        const ranMs = Date.now() - startedAt;
        const ran = formatRunning(ranMs);
        if (!canDraw) {
          write(`[Still running after ${ran}: ${name}. Ctrl+C stops it.]\n`, false);
          // A screen reader reads it out, so it is said ever less often.
          later(ranMs);
          return;
        }
        if (isAtLineStart()) drawPrompt(`[${name} · ${ran} · Ctrl+C stops it] `);
        later(1000);
      };
      later(canDraw ? 1000 : FIRST_NOTE_MS);
    },
    onText: (text, stream) => {
      const isError = stream === 1;
      if (canDraw) {
        write(text, isError);
        isColored ||= text.includes('\x1b[');
        if (isTyped) later(QUIET_MS);
        return;
      }
      const all = `${begun[stream] ?? ''}${text}`;
      const end = all.lastIndexOf('\n') + 1;
      const isLong = all.length - end > MAX_BEGUN_CHARS;
      begun[stream] = isLong ? '' : all.slice(end);
      write(linesAsDrawn(isLong ? all : all.slice(0, end)), isError);
    },
    onEnd: (_command, note) => {
      clearTimeout(timer);
      for (const [stream, line] of begun.entries()) if (line) write(asDrawn(line), stream === 1);
      if (isColored) write('\x1b[0m', false);
      if (!isAtLineStart()) write('\n', false);
      if (note) write(`${note}\n`, false);
    },
  };
}
