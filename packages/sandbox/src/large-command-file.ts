/**
 * Linux starts no program with a word of 128 KB or more. So the text of a longer command goes into a file that nobody but the person
 * can read, and the shell or program runs that. The input of the command stays free for the programs in it.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realPath } from './paths.ts';
import { removeIfPossible } from './file-permission-repair.ts';

/** With room for what goes before a text. The program that runs the commands of a chat with `--ssh` goes by it as well. */
export const LONGEST_ARGUMENT_BYTES = 120_000;

const isLong = (text: string): boolean => text.length > LONGEST_ARGUMENT_BYTES / 3 && Buffer.byteLength(text) > LONGEST_ARGUMENT_BYTES;

/** Where the file goes, and where the command sees it. */
interface FilePlace {
  /** A temporary folder of the command. Without one, the file gets a folder of its own. */
  readonly folder?: string | undefined;
  readonly shownAs?: ((name: string) => string) | undefined;
}

/** For a program that isn't a shell and whose last word is a text to run: a short one that runs it from the file at `path`. */
export type RunFromFile = (path: string) => string;

/** The file for the text of one command, if it needs one. */
export class CommandFile {
  /** Where it is. */
  path: string | undefined;
  /** What goes when the command has ended. */
  private made: string | undefined;

  constructor(private readonly runFromFile?: RunFromFile | undefined) {}

  /** The command as it can be started. */
  startOf(argv: readonly string[], { folder, shownAs }: FilePlace = {}): readonly string[] {
    const { runFromFile } = this;
    const [shell = '', option = ''] = argv;
    const text = argv.at(-1) ?? '';
    if (!isLong(text) || !(runFromFile || (argv.length === 3 && option === '-c' && /^(?:.*\/)?\w*sh$/.test(shell)))) return argv;
    const name = `command-${randomUUID().slice(0, 8)}${runFromFile ? '' : '.sh'}`;
    const place = folder ?? realPath(mkdtempSync(join(tmpdir(), 'gv-sb-')));
    this.path = join(place, name);
    this.made = folder === undefined ? place : this.path;
    writeFileSync(this.path, text, { flag: 'wx', mode: 0o600 });
    const path = shownAs?.(name) ?? this.path;
    return runFromFile ? [...argv.slice(0, -1), runFromFile(path)] : [shell, path];
  }

  end(): void {
    if (this.made !== undefined) removeIfPossible(this.made);
    this.made = undefined;
  }
}

/**
 * Whichever shell the person has there reads this line, and runs the file as it would have run the text. The file has the number of the
 * connection in its name, for whoever ends all that is below that by force.
 */
const FROM_INPUT = 'exec sh -c \'usual=$(umask); umask 077; file=$(mktemp "${TMPDIR:-/tmp}/gv-$PPID-XXXXXXXX") || exit; end() { rm -f "$file"; }; '
  + 'trap end EXIT; trap "exit 143" HUP INT TERM; cat > "$file" || exit; umask "$usual"; "${SHELL:-/bin/sh}" "$file" < /dev/null\'';

/** The same for another computer: what its shell gets to run, and the text as the input of that. */
export const overSsh = (command: string): { readonly command: string; readonly input?: Uint8Array | undefined } =>
  (isLong(command) ? { command: FROM_INPUT, input: Buffer.from(command) } : { command });
