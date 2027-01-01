/**
 * What was typed before, the newest first, in `cli-history.json`. A long prompt has a file of its own in `cli-history/`, which is
 * read when somebody wants it: neither the start nor a message takes longer for pastes of many megabytes.
 */
import { randomBytes } from 'node:crypto';
import { constants, createReadStream, lstatSync, openSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { redactCommandLineForHistory, type SlashCommandDef } from './commands.ts';
import {
  FilesBeside, giveName, inTurn, privateFile, privateFolder, privateTextAside, remove, sameFileAt, type Steps,
} from './async-file-writer.ts';
import { assertNotSymlinkOrDir, readPrivateJson, readRegularPrivateFile, whyNotReadable, type PrivateJson } from './private-state-file.ts';
import { countLineBreaks } from './tui/composer.ts';
import type { PickerItem } from './tui/palette.ts';

export const MAX_HISTORY_ENTRIES = 500;
const LABEL = 'cli history';
const LIST = 'cli-history.json';
const LONG_PROMPTS = 'cli-history';
/** The time comes first, so the names are in the order in which the prompts were typed. */
const FILE_NAME = /^\d+-[0-9a-f]+\.txt$/;
/** The list is read at every start and written after every prompt. GoodVibes 4.4.0 reads one of up to 2 MB, and passes over the long ones. */
const MAX_LISTED_CHARS = 2_000;
/** As much as Ctrl+R shows. */
const BEGIN_CHARS = 1_000;
/** Read at once, while keys are typed. */
const ASIDE_BYTES = 1024 * 1024;
/** A character of the text takes at most this many bytes in a file. */
const MAX_CHAR_BYTES = 3;

export class LongPrompt {
  constructor(private readonly path: string, readonly begin: string, readonly lines: number) {}

  static of(path: string, text: string): LongPrompt {
    return new LongPrompt(path, firstChars(text, BEGIN_CHARS), countLineBreaks(text) + 1);
  }

  /** Whether it is certain, without reading it, that it has more characters. */
  isLongerThan(chars: number): boolean {
    return (lstatSync(this.path, { throwIfNoEntry: false })?.size ?? 0) > chars * MAX_CHAR_BYTES;
  }

  read(): string {
    // Its file is deleted when 500 others have been typed, in other windows too.
    return readRegularPrivateFile(this.path) ?? `${this.begin}\n[The rest of this prompt is no longer stored.]`;
  }

  /** The whole text in small letters, read while other work goes on. */
  async readSmall(): Promise<string> {
    const parts: string[] = [];
    try {
      const fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      for await (const part of createReadStream(this.path, { encoding: 'utf8', fd, highWaterMark: ASIDE_BYTES })) {
        parts.push(String(part).toLowerCase());
      }
      return parts.join('');
    } catch {
      return this.begin.toLowerCase();
    }
  }

  /** Puts its text also at `path`, where it stays when the history lets go of it. Whether that is so. */
  *keepAt(path: string): Steps<boolean> {
    if (!lstatSync(this.path, { throwIfNoEntry: false })?.isFile()) return false;
    yield* sameFileAt(this.path, path);
    return true;
  }

  delete(): Steps {
    return remove(this.path);
  }

  /** As it stands in the list. */
  toJSON(): { readonly file: string; readonly begin: string; readonly lines: number } {
    return { file: basename(this.path), begin: this.begin, lines: this.lines };
  }
}

export type EarlierPrompt = string | LongPrompt;

export const textOfPrompt = (prompt: EarlierPrompt): string => typeof prompt === 'string' ? prompt : prompt.read();

function filesIn(folder: string): readonly string[] {
  try {
    return lstatSync(folder).isDirectory() ? readdirSync(folder).filter((name) => FILE_NAME.test(name)) : [];
  } catch {
    return [];
  }
}

const asList = (value: unknown): readonly unknown[] | undefined => (Array.isArray(value) ? value : undefined);
const listIn = (dataDir: string): PrivateJson<readonly unknown[]> => readPrivateJson(join(dataDir, LIST), asList);

/** What is said when it can't be read. */
export const historyProblem = (dataDir: string): string | undefined => whyNotReadable(join(dataDir, LIST), asList);

function promptsIn(dataDir: string, { value: list = [] } = listIn(dataDir)): EarlierPrompt[] {
  const folder = join(dataDir, LONG_PROMPTS);
  const files = new Set(filesIn(folder));
  const listed = list.flatMap((entry): EarlierPrompt[] => {
    if (typeof entry === 'string') return entry.trim() ? [entry] : [];
    const { file, begin, lines } = (entry ?? {}) as { readonly file?: unknown; readonly begin?: unknown; readonly lines?: unknown };
    if (typeof file !== 'string' || typeof begin !== 'string' || typeof lines !== 'number' || !files.delete(file)) return [];
    return [new LongPrompt(join(folder, file), begin, lines)];
  });
  // GoodVibes 4.4.0 writes the list without the long ones, and a window that was ended by force did not come to it.
  const unlisted = [...files].sort().reverse().flatMap((file) => {
    const path = join(folder, file);
    const text = readRegularPrivateFile(path);
    return text ? [LongPrompt.of(path, text)] : [];
  });
  return [...listed, ...unlisted];
}

export const loadCliHistory = (dataDir: string): EarlierPrompt[] => promptsIn(dataDir).slice(0, MAX_HISTORY_ENTRIES);

/** A prompt that is not in the list yet. */
interface TypedPrompt {
  readonly text: string;
}

const isLong = (text: string): boolean => text.length > MAX_LISTED_CHARS;
const newFile = (dataDir: string): string => join(dataDir, LONG_PROMPTS, `${Date.now()}-${randomBytes(6).toString('hex')}.txt`);

/** Puts what was typed before what is there already, also from other windows. Returns it as it is stored. */
function* store(dataDir: string, typed: readonly string[]): Steps<readonly EarlierPrompt[]> {
  const list = join(dataDir, LIST);
  yield* privateFolder(dataDir, LABEL);
  assertNotSymlinkOrDir(list, LABEL);
  // A long text gets its name with its place in the list. Otherwise another window would take it for an old one.
  const aside = new Map<string, string>();
  const written: LongPrompt[] = [];
  try {
    for (const text of new Set(typed)) if (isLong(text)) aside.set(text, yield* privateTextAside(newFile(dataDir), text, LABEL));
    return yield* inTurn(dataDir, 'cli-history', LABEL, function* () {
      const before = listIn(dataDir);
      const prompts = [...typed, ...promptsIn(dataDir, before)];
      const stored: EarlierPrompt[] = [];
      for (const prompt of prompts.slice(0, MAX_HISTORY_ENTRIES)) {
        if (typeof prompt !== 'string' || !isLong(prompt)) {
          stored.push(prompt);
          continue;
        }
        const path = newFile(dataDir);
        const long = LongPrompt.of(path, prompt);
        const ready = aside.get(prompt);
        aside.delete(prompt);
        written.push(long);
        if (ready) yield giveName(ready, path);
        else yield* privateFile(path, prompt, LABEL);
        stored.push(long);
      }
      yield* privateFile(list, `${JSON.stringify(stored, null, 2)}\n`, LABEL, before);
      written.length = 0;
      for (const prompt of prompts.slice(MAX_HISTORY_ENTRIES)) if (typeof prompt !== 'string') yield* prompt.delete();
      return stored.slice(0, typed.length);
    });
  } catch (err) {
    // They are written again at the next try.
    for (const path of aside.values()) yield* remove(path);
    for (const long of written) yield* long.delete();
    throw err;
  }
}

/** What is typed in one chat window. It is written down right after it was sent: one that is ended by force would write nothing. */
export class TypedHistory {
  private readonly unsaved: TypedPrompt[] = [];
  /** What is typed after a long prompt waits for it, but nothing else does. */
  private readonly files = new FilesBeside();

  constructor(
    /** All prompts, the newest first. */
    private readonly prompts: EarlierPrompt[],
    private readonly dataDir: string,
    private readonly slashMap: ReadonlyMap<string, SlashCommandDef>,
  ) {}

  add(typed: string): void {
    const line = redactCommandLineForHistory(typed, this.slashMap);
    if (!line.trim()) return;
    const prompt = { text: line };
    this.unsaved.unshift(prompt);
    this.prompts.unshift(line);
    if (this.prompts.length > MAX_HISTORY_ENTRIES) this.prompts.length = MAX_HISTORY_ENTRIES;
    this.files.order(() => this.save(prompt));
  }

  /** Writes down at once what is not written yet, for the end of the window. */
  finish(): void {
    this.files.finish();
    // It could not be written before.
    const [newest] = this.unsaved;
    if (!newest) return;
    this.files.order(() => this.save(newest));
    this.files.finish();
  }

  /** With those typed before it that could not be written. */
  private *save(newest: TypedPrompt): Steps {
    const typed = this.unsaved.slice(this.unsaved.indexOf(newest));
    const stored = yield* store(this.dataDir, typed.map(({ text }) => text));
    const at = this.unsaved.indexOf(newest);
    this.prompts.splice(at, stored.length, ...stored);
    this.unsaved.length = at;
  }
}

/** The prompts for the list of Ctrl+R. Of the long ones only the beginning is searched until they are read. */
export function promptsToPick(prompts: readonly EarlierPrompt[]): { readonly items: PickerItem[]; readonly later?: Promise<PickerItem[]> } {
  const items = prompts.map((prompt, i): PickerItem =>
    ({ id: String(i), label: typeof prompt === 'string' ? prompt : prompt.begin, category: 'History' }));
  if (prompts.every((prompt) => typeof prompt === 'string')) return { items };
  const readAll = async (): Promise<PickerItem[]> => {
    const whole = [...items];
    for (const [i, prompt] of prompts.entries()) if (typeof prompt !== 'string') whole[i] = { ...items[i]!, wholeSmall: await prompt.readSmall() };
    return whole;
  };
  return { items, later: readAll() };
}
