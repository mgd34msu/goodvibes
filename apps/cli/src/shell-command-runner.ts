/** Runs a command typed with `!` until it ends or is stopped, and shows what it writes as it comes. */
import { join } from 'node:path';
import { formatElapsed, linesAsDrawn } from '@goodvibes/client-runtime';
import { JoinedOutput, newLinesIn, sessionFolder } from '@goodvibes/sandbox';
import type { ShellOutputs } from './shell-command-context.ts';
import { RemoteCommandError } from './ssh-commands.ts';
import { stripAllAnsi, stripDangerousAnsi } from './tui/ansi-sanitize.ts';

/** What a window shows of one output, as its beginning and its end. */
const SHOWN_ON_SCREEN = 256 * 1024;
/** The same as lines. An output that has as many is in a file. */
const LINES_ON_SCREEN = 4 * 1024;

export interface RunningCommand {
  readonly command: string;
  readonly startedAt: number;
  /** Ends it with everything it has started. */
  readonly stop: () => void;
  /** What it has written so far, or the beginning and the end of that. */
  readonly text: (shown?: number) => string;
}

/** How a window shows such a command. */
export interface CommandView {
  readonly onStart: (command: RunningCommand) => void;
  /** Gets everything the command writes, as it comes, from its first or its second stream. Only `\r` and colors are left in it. */
  readonly onText?: ((text: string, stream: number) => void) | undefined;
  /** It has written something. */
  readonly onOutput?: (() => void) | undefined;
  /** It has ended. `note` says how, and what becomes of its output. */
  readonly onEnd: (command: RunningCommand, note: string) => void;
}

/** Gives every piece of the output to `onPiece`, and goes on no faster than what that returns. `folder` is for files of the chat. */
export type CommandStarter = (
  onPiece: (piece: Uint8Array, stream: number) => Promise<void>,
  signal: AbortSignal,
  folder: string | undefined,
) => Promise<{
  readonly exitCode: number | null;
  /** How it ended, where there are words for that. */
  readonly ending?: string | undefined;
  /** What else there is to know, below its output. */
  readonly note?: string | undefined;
}>;

const BEGUN_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]{0,4096}\x1b?)?$/;

/** Makes text of what comes in pieces: a character or an escape sequence that has only begun waits for the rest of it. */
export class PieceText {
  private readonly decoder = new TextDecoder();
  private begun = '';

  constructor(private readonly clean: (text: string) => string) {}

  add(piece: Uint8Array): string {
    const text = this.begun + this.decoder.decode(piece, { stream: true });
    const at = text.search(BEGUN_SEQUENCE);
    this.begun = at < 0 ? '' : text.slice(at);
    return (at < 0 ? text : text.slice(0, at)).split('\r').map(this.clean).join('\r');
  }
}

export async function runTypedCommand(options: {
  readonly command: string;
  readonly sessionId: string;
  /** Without it, a long output is not kept as a file. */
  readonly dataDir: string | undefined;
  /** What another computer writes is shown without its colors. */
  readonly isRemote: boolean;
  readonly start: CommandStarter;
  readonly view: CommandView;
  /** Where the output waits for the next message, unless it doesn't go with that. */
  readonly nextMessage?: {
    readonly outputs: ShellOutputs;
    /** How many tokens the model takes, if that is known. */
    readonly room: () => Promise<number | undefined>;
    readonly note: string;
  } | undefined;
}): Promise<void> {
  const { command, sessionId, dataDir, isRemote, start, view, nextMessage } = options;
  const folder = dataDir === undefined ? undefined : sessionFolder(sessionId, dataDir);
  const tmp = folder && join(folder, 'tmp');
  const output = new JoinedOutput(SHOWN_ON_SCREEN, tmp === undefined ? undefined : { folder: tmp, shownAs: tmp, from: LINES_ON_SCREEN });
  const stopper = new AbortController();
  const clean = isRemote ? stripAllAnsi : stripDangerousAnsi;
  const asText = (text: string): string => clean(linesAsDrawn(text));
  /** As many bytes as had no more lines than that the last time. */
  let fits = SHOWN_ON_SCREEN;
  const running: RunningCommand = {
    command,
    startedAt: Date.now(),
    stop: () => stopper.abort(),
    text: (shown = SHOWN_ON_SCREEN) => {
      for (let most = Math.min(shown, 2 * fits); ;) {
        const text = output.text(most);
        const lines = newLinesIn(Buffer.from(text));
        if (most <= LINES_ON_SCREEN || lines <= LINES_ON_SCREEN) {
          fits = Math.max(most, LINES_ON_SCREEN);
          return asText(text);
        }
        most = Math.max(LINES_ON_SCREEN, Math.floor(0.9 * most * LINES_ON_SCREEN / lines));
      }
    },
  };
  const pieces = [new PieceText(clean), new PieceText(clean)];
  const take = (piece: Uint8Array, stream: number): Promise<void> => {
    const text = view.onText && pieces[stream]?.add(piece);
    if (text) view.onText?.(text, stream);
    const written = output.addFrom(stream, piece);
    view.onOutput?.();
    return written;
  };
  view.onStart(running);

  let exit = 'failed';
  const notes: string[] = [];
  try {
    // The window can be closed before the command's turn comes.
    if (stopper.signal.aborted) {
      notes.push('[Not run]');
      return;
    }
    try {
      const { exitCode, ending, note } = await start(take, stopper.signal, tmp);
      if (note) {
        await output.endOf(0);
        await output.endOf(1);
        const said = output.text();
        await take(Buffer.from(`${said === '' || said.endsWith('\n') ? '' : '\n'}[${note}]\n`), 0);
      }
      exit = String(exitCode);
      if (exitCode !== 0 && !stopper.signal.aborted) notes.push(`[${ending ?? `exit ${exit}`}]`);
    } catch (err) {
      const mayStillRun = err instanceof RemoteCommandError && err.hasEnded !== true;
      if (!stopper.signal.aborted || mayStillRun) {
        // It couldn't even begin.
        if (output.text() === '' && !(err instanceof RemoteCommandError)) throw err;
        notes.push(`[${stripAllAnsi(err instanceof Error ? err.message : String(err))}]`);
      }
    }
    if (stopper.signal.aborted) {
      exit = 'stopped';
      notes.push(`[Stopped after ${formatElapsed(Date.now() - running.startedAt)}]`);
    }
    await output.endOf(0);
    await output.endOf(1);
    await output.finish();
    if (nextMessage) {
      const isShortened = await nextMessage.outputs.add(sessionId, { command, exit, output, asText }, nextMessage.room);
      if (isShortened) notes.push(`[The outputs that go with your next message were too long together, so it has the beginning and the end of the long ones${tmp ? `, and all of each is in ${tmp}` : ''}]`);
      if (nextMessage.note) notes.push(nextMessage.note);
    }
  } finally {
    view.onEnd(running, notes.join('\n'));
  }
}
