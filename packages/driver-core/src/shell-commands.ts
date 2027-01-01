/** The commands an outside program runs, to tell of each once it has ended. */
import { statSync } from 'node:fs';
import { walkShellCommand } from '@goodvibes/policy';

export interface DriverShellCommand {
  /** As the shell got it, when the program says so. */
  readonly text?: string | undefined;
  /** What it has written, when the program doesn't say what ran. */
  readonly output?: string | undefined;
  /** Where it was started, when the program says so. */
  readonly folder?: string | undefined;
  readonly startedAt: number;
  readonly isDone: boolean;
  /** The program went on meanwhile. */
  readonly isBackground?: boolean | undefined;
  /** What a helper has run, when the program keeps a record of it. */
  readonly ran?: readonly RanCommand[] | undefined;
}

/** A command of a helper. */
export interface RanCommand {
  readonly text: string;
  readonly folder?: string | undefined;
  readonly startedAt: number;
  readonly isDone: boolean;
}

interface RunningCommand extends Omit<DriverShellCommand, 'isDone' | 'output' | 'ran'> {
  readonly readRan?: (() => Promise<readonly RanCommand[]>) | undefined;
}

const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);

/** Where a shell is after a command, as far as its text says. */
export function folderAfter(command: string, folder: string): string {
  if (!/\b(?:cd|pushd)\b/.test(command)) return folder;
  const end = walkShellCommand(`${command}\n:`, { cwd: folder, readScripts: false }).programs.at(-1)?.cwd ?? folder;
  return statSync(end, { throwIfNoEntry: false })?.isDirectory() ? end : folder;
}

export class ShellCommands {
  private readonly running = new Map<string, RunningCommand>();

  constructor(private readonly tell: ((command: DriverShellCommand) => void) | undefined) {}

  /**
   * A command runs, or there is more to say about one. `text` and `folder` as the program gives them. `readRan` is for a
   * helper, and gives what it has run once it has ended.
   */
  note(
    id: string,
    { text, folder, isBackground, readRan }: {
      readonly text?: unknown;
      readonly folder?: unknown;
      readonly isBackground?: boolean | undefined;
      readonly readRan?: RunningCommand['readRan'];
    },
    startedAt = Date.now(),
  ): void {
    const known = this.running.get(id);
    this.running.set(id, {
      text: words(text) ?? known?.text,
      folder: words(folder) ?? known?.folder,
      startedAt: known?.startedAt ?? startedAt,
      isBackground: isBackground ?? known?.isBackground,
      readRan: readRan ?? known?.readRan,
    });
  }

  /** The command goes on after the reply. Does nothing for a call that is no command. */
  leave(id: string): void {
    if (this.running.has(id)) this.note(id, { isBackground: true });
  }

  textOf(id: string): string | undefined {
    return this.running.get(id)?.text;
  }

  isLeft(id: string): boolean {
    return this.running.get(id)?.isBackground === true;
  }

  /**
   * Does nothing for a call that is no command, otherwise gives what is known of it. `readOutput` is for a program that
   * can leave out what ran.
   */
  end(id: string, isDone: boolean, readOutput?: () => string | undefined): RunningCommand | undefined {
    const command = this.running.get(id);
    if (!command) return undefined;
    this.running.delete(id);
    const { tell } = this;
    if (!tell) return command;
    const { readRan, ...known } = command;
    const tellOf = (ran?: readonly RanCommand[]): void => {
      try {
        tell({ ...known, isDone, ran, ...(command.text === undefined && readOutput ? { output: readOutput() } : {}) });
      } catch {
        // Its own affair.
      }
    };
    if (readRan) void readRan().then(tellOf, () => tellOf());
    else tellOf();
    return command;
  }

  /** The end of the others isn't reported any more: the reply was stopped, or the program is gone. */
  endAll({ exceptLeft = false } = {}): void {
    for (const [id, { isBackground }] of [...this.running]) if (!exceptLeft || !isBackground) this.end(id, false);
  }
}
