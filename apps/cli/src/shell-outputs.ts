/** What the commands typed with `!` have put out goes with the next message in their chat, also after GoodVibes was closed. */
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { madeSessionFolder, type JoinedOutput } from '@goodvibes/sandbox';
import { readRegularPrivateFile, writePrivateJsonAtomic } from './private-state-file.ts';

/** As much as a model gets to see of what one of its own commands put out. */
export const SHOWN_TO_MODEL = 32 * 1024;
/** What a model gets of all outputs that go with one message, unless it takes less. */
const SHOWN_TOGETHER = 128 * 1024;

export interface ShellOutput {
  readonly id: string;
  readonly command: string;
  /** The exit code, or how else it ended. */
  readonly exit: string;
  /** What the model gets: all of it, or its beginning and its end with where the rest is. */
  readonly text: string;
  /** The file with all of it, if the output is long. */
  readonly file?: string | undefined;
  /** It was in a message of which nobody knows whether it arrived. */
  readonly wasSent?: boolean | undefined;
}

/** What the tools of the agent that gets a message have access to. */
export type OutputReader =
  /** GoodVibes' own agent on this computer. */
  | 'own-agent'
  /** Another program on this computer. */
  | 'program'
  /** An agent on another computer, or one whose tools work there. */
  | 'elsewhere';

const PLACE_FOR: Readonly<Record<OutputReader, (file: string) => string>> = {
  'own-agent': (file) => `$TMPDIR/${basename(file)}`,
  program: (file) => `${file} (/tmp/${basename(file)} if you run in a sandbox)`,
  elsewhere: (file) => `${file} on the user's computer (out of reach of your tools)`,
};

const inAttribute = (text: string): string => text
  .replace(/[\r\n]+/g, ' ')
  .replace(/&/g, '&amp;')
  .replace(/"/g, '&quot;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

/** An output as it stands in a message. `readSentPrompt` knows it again. */
export function shellContext({ command, exit, text, file }: ShellOutput, reader: OutputReader): string {
  const named = file ? text.replaceAll(file, () => PLACE_FOR[reader](file)) : text;
  const body = named.replace(/<\/shell_context>/gi, '<\\/shell_context>');
  return `<shell_context command="${inAttribute(command)}" exitCode="${inAttribute(exit)}">\n${body}\n</shell_context>`;
}

function parseOutputs(raw: string | null | undefined): readonly ShellOutput[] {
  try {
    const kept: unknown = raw ? JSON.parse(raw) : [];
    return !Array.isArray(kept) ? [] : kept.filter((one: Partial<ShellOutput> | null): one is ShellOutput =>
      [one?.id, one?.command, one?.exit, one?.text].every((part) => typeof part === 'string')
      && (one?.file === undefined || typeof one.file === 'string'));
  } catch {
    return [];
  }
}

export class ShellOutputs {
  /** Of the commands that ran in this window: what gives less of an output. */
  private readonly shorter = new Map<string, (shown: number) => Promise<Pick<ShellOutput, 'text' | 'file'>>>();
  /** What could not be written to disk. */
  private readonly unsaved = new Map<string, readonly ShellOutput[]>();

  constructor(private readonly dataDir: string) {}

  /**
   * `room` is asked for how many tokens the model takes in all, when the outputs are long. Returns whether some had to be
   * shortened so that all of them go along.
   */
  async add(
    sessionId: string,
    { command, exit, output, asText }: { readonly command: string; readonly exit: string; readonly output: JoinedOutput; readonly asText: (text: string) => string },
    room: () => Promise<number | undefined>,
  ): Promise<boolean> {
    const id = randomUUID();
    const upTo = (shown: number): Pick<ShellOutput, 'text' | 'file'> => ({ text: asText(output.text(shown)), file: output.all.path });
    this.shorter.set(id, async (shown) => {
      await output.keep();
      return upTo(shown);
    });
    const { outputs, isShortened } = await this.together([...this.read(sessionId), { id, command, exit, ...upTo(SHOWN_TO_MODEL) }], room);
    this.write(sessionId, outputs);
    return isShortened;
  }

  /** All that goes with the message that is sent now. `sent` are the messages of the person's that are in the chat. */
  take(sessionId: string, reader: OutputReader, sent: () => readonly string[]): readonly ShellOutput[] {
    const outputs = this.read(sessionId);
    if (outputs.length > 0) this.write(sessionId, []);
    return outputs.filter((output) => !output.wasSent || !sent().some((message) => message.includes(shellContext(output, reader))));
  }

  /** For a message that failed: what was in it goes with the next one, or with the same one sent again. */
  putBack(sessionId: string, outputs: readonly ShellOutput[]): void {
    if (outputs.length > 0) this.write(sessionId, [...outputs.map((output) => ({ ...output, wasSent: true })), ...this.read(sessionId)]);
  }

  /** Short outputs stay whole; the long ones share what is left, each with its beginning and its end. */
  private async together(
    outputs: readonly ShellOutput[],
    room: () => Promise<number | undefined>,
  ): Promise<{ readonly outputs: readonly ShellOutput[]; readonly isShortened: boolean }> {
    const sizes = new Map(outputs.map((output) => [output, Buffer.byteLength(output.text)]));
    const total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
    if (total <= SHOWN_TO_MODEL) return { outputs, isShortened: false };
    // A character for each token is about a quarter of what the model takes.
    let left = Math.min(SHOWN_TOGETHER, (await room()) ?? SHOWN_TOGETHER);
    if (total <= left) return { outputs, isShortened: false };
    const shortened = new Map<ShellOutput, ShellOutput>();
    const fromShort = [...sizes].sort(([, a], [, b]) => a - b);
    for (const [i, [output, size]] of fromShort.entries()) {
      const share = Math.max(1024, Math.floor(left / (fromShort.length - i)));
      const shorten = this.shorter.get(output.id);
      if (size > share && shorten) shortened.set(output, { ...output, ...await shorten(share) });
      left -= Math.min(size, share);
    }
    return { outputs: outputs.map((output) => shortened.get(output) ?? output), isShortened: shortened.size > 0 };
  }

  private read(sessionId: string): readonly ShellOutput[] {
    const unsaved = this.unsaved.get(sessionId);
    if (unsaved) return unsaved;
    const file = this.fileOf(sessionId);
    return file ? parseOutputs(readRegularPrivateFile(file, Number.MAX_SAFE_INTEGER)) : [];
  }

  private write(sessionId: string, outputs: readonly ShellOutput[]): void {
    this.unsaved.delete(sessionId);
    const file = this.fileOf(sessionId);
    try {
      if (outputs.length === 0) {
        if (file) rmSync(file, { force: true });
        return;
      }
      if (!file) throw new Error('There is no folder for the chat');
      writePrivateJsonAtomic(file, JSON.stringify(outputs), 'outputs for the next message');
    } catch {
      if (outputs.length > 0) this.unsaved.set(sessionId, outputs);
    }
  }

  /** Beside what the commands of the chat see as `/tmp`, so that it is gone when the chat is. */
  private fileOf(sessionId: string): string | undefined {
    const folder = madeSessionFolder(sessionId, this.dataDir);
    return folder && join(folder, `next-message-${encodeURIComponent(sessionId)}.json`);
  }
}
