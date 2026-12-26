import { open, realpath, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { runCommand, type CommandRunner } from './run-command.ts';

/** For how long an answer holds that the file itself does not vouch for. */
const LAUNCHER_KEPT_MS = 5 * 60_000;
const FAILURE_KEPT_MS = 60_000;

/** Start whichever version of a program is chosen elsewhere, so their own file says nothing about it. */
const LAUNCHERS = /^(?:mise|rtx|asdf|vp|volta|volta-shim)(?:\.exe)?$/i;
/** How a file begins that the system runs itself: ELF, Mach-O in its forms, and Windows. */
const NATIVE = ['7f454c46', 'feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe'];

/** Which file a program is now. An update moves the link to another file, or replaces the file. */
export async function programIdentity(path: string): Promise<string | undefined> {
  const file = await realpath(path).catch(() => undefined);
  const about = file && await stat(file).catch(() => undefined);
  return about ? `${file} #${about.ino}, ${about.size} bytes, written ${about.mtimeMs}` : undefined;
}

async function isNativeProgram(path: string): Promise<boolean> {
  try {
    const program = await realpath(path);
    if (LAUNCHERS.test(basename(program))) return false;
    const file = await open(program);
    try {
      const { buffer } = await file.read(Buffer.alloc(4), 0, 4, 0);
      return NATIVE.includes(buffer.toString('hex')) || buffer.toString('latin1', 0, 2) === 'MZ';
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

/** The first version number in what a program says about itself. */
export function versionIn(text: string): string | undefined {
  return /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(text)?.[0];
}

export interface ProgramCheck {
  /** Missing when it does not start, or was too slow to say. */
  readonly version?: string | undefined;
  /** Why it cannot be used. A slow one may still work. */
  readonly failure?: string | undefined;
}

export interface ProgramCheckOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** Arguments it has to take besides `--version`. */
  readonly mustTake?: readonly string[] | undefined;
}

/** Asks installed programs for their version, and again only when their file has changed. */
export class ProgramChecks {
  private readonly known = new Map<string, { readonly identity: string; readonly until: number; readonly answer: Promise<ProgramCheck> }>();

  constructor(private readonly run: CommandRunner = runCommand) {}

  async check(path: string, options: ProgramCheckOptions): Promise<ProgramCheck> {
    const identity = await programIdentity(path);
    if (identity === undefined) return { failure: 'The file cannot be read.' };
    const known = this.known.get(path);
    if (known?.identity === identity && Date.now() < known.until) return known.answer;
    const answer = this.ask(path, options);
    this.known.set(path, { identity, until: Number.POSITIVE_INFINITY, answer });
    const { version, failure } = await answer;
    const kept = failure !== undefined || version === undefined
      ? FAILURE_KEPT_MS
      : (await isNativeProgram(path)) ? Number.POSITIVE_INFINITY : LAUNCHER_KEPT_MS;
    if (this.known.get(path)?.answer === answer) this.known.set(path, { identity, until: Date.now() + kept, answer });
    return answer;
  }

  /** The program was installed or updated: its next check asks it. */
  forget(): void {
    this.known.clear();
  }

  private async ask(path: string, { env, timeoutMs, mustTake }: ProgramCheckOptions): Promise<ProgramCheck> {
    try {
      const [version, taken] = await Promise.all([
        this.run([path, '--version'], { env, timeoutMs }),
        mustTake ? this.run([path, ...mustTake], { env, timeoutMs }) : undefined,
      ]);
      for (const result of [version, taken]) {
        if (!result || result.stopped || result.exitCode === 0) continue;
        const said = firstChars((result.stderr.trim() || result.stdout.trim()).split('\n').at(-1)?.trim() ?? '', 200);
        return { failure: said || `It ended with exit code ${result.exitCode}.` };
      }
      return { version: version.stopped ? undefined : versionIn(version.stdout) ?? versionIn(version.stderr) };
    } catch (err) {
      return { failure: err instanceof Error ? err.message : String(err) };
    }
  }
}
