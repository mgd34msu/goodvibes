/**
 * What was typed before, the newest first, in `cli-history.json`. A long prompt has a file of its own in `cli-history/`, which is
 * read when somebody wants it: neither the start nor a message takes longer for pastes of many megabytes.
 */
import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { constants, copyFileSync, createReadStream, linkSync, lstatSync, openSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import { redactCommandLineForHistory, type SlashCommandDef } from './commands.ts';
import {
  assertNotSymlinkOrDir, ensurePrivateStateDir, readRegularPrivateFile, writePrivateJsonAtomic, writePrivateTextAside, writePrivateTextAtomic,
} from './private-state-file.ts';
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
/** A window's turn to write takes milliseconds. */
const TRY_AGAIN_MS = 50;
/** So a window that was stopped in the middle of its turn doesn't keep another one from closing. */
const LAST_WAIT_MS = 5_000;

export class LongPrompt {
  constructor(private readonly path: string, readonly begin: string, readonly lines: number) {}

  static of(path: string, text: string, lines = countLineBreaks(text) + 1): LongPrompt {
    return new LongPrompt(path, firstChars(text, BEGIN_CHARS), lines);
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
  keepAt(path: string): boolean {
    if (!lstatSync(this.path, { throwIfNoEntry: false })?.isFile()) return false;
    rmSync(path, { force: true });
    try {
      linkSync(this.path, path);
    } catch {
      // Not every disk can give a file a second name.
      copyFileSync(this.path, path, constants.COPYFILE_FICLONE);
    }
    return true;
  }

  delete(): void {
    rmSync(this.path, { force: true });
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

function listIn(path: string): readonly unknown[] {
  try {
    const list: unknown = JSON.parse(readRegularPrivateFile(path) ?? '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function promptsIn(dataDir: string): EarlierPrompt[] {
  const folder = join(dataDir, LONG_PROMPTS);
  const files = new Set(filesIn(folder));
  const listed = listIn(join(dataDir, LIST)).flatMap((entry): EarlierPrompt[] => {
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

/**
 * Windows that send at the same moment write one after the other. The system ends the turn of one that is ended by force.
 * Nothing is written, and nothing returned, while another one has its turn and this can still be tried again.
 */
function inTurn<T>(dataDir: string, isLastTry: boolean, write: () => T): T | undefined {
  const folder = join(dataDir, 'locks');
  ensurePrivateStateDir(folder, LABEL);
  let turn: Database | undefined;
  try {
    turn = new Database(join(folder, 'cli-history.sqlite'), { create: true });
    turn.run(`PRAGMA busy_timeout = ${isLastTry ? LAST_WAIT_MS : 0}`);
    turn.run('BEGIN EXCLUSIVE');
  } catch (err) {
    if (!isLastTry && (err as { readonly code?: unknown }).code === 'SQLITE_BUSY') {
      turn?.close();
      return undefined;
    }
    // Better out of turn than not at all.
  }
  try {
    return write();
  } finally {
    turn?.close();
  }
}

/** A text on the disk that gets its name with its place in the list. Otherwise another window would take it for an old one. */
interface TextAside {
  readonly path: string;
  readonly lines: number;
}

/** A prompt that is not in the list yet. */
interface TypedPrompt {
  readonly text: string;
  aside?: TextAside | undefined;
}

const isLong = ({ text }: TypedPrompt): boolean => text.length > MAX_LISTED_CHARS;
const newFile = (dataDir: string): string => join(dataDir, LONG_PROMPTS, `${Date.now()}-${randomBytes(6).toString('hex')}.txt`);

async function writeAside(dataDir: string, text: string): Promise<TextAside> {
  let lines = 1;
  const path = await writePrivateTextAside(newFile(dataDir), text, LABEL, (part) => { lines += countLineBreaks(part); });
  return { path, lines };
}

/** Puts what was typed before what is there already, also from other windows. Returns it as it is stored. */
function save(dataDir: string, typed: readonly TypedPrompt[], isLastTry: boolean): readonly EarlierPrompt[] | undefined {
  const list = join(dataDir, LIST);
  ensurePrivateStateDir(dataDir, LABEL);
  assertNotSymlinkOrDir(list, LABEL);
  return inTurn(dataDir, isLastTry, () => {
    const prompts: (TypedPrompt | LongPrompt)[] = [
      ...typed,
      ...promptsIn(dataDir).map((prompt) => typeof prompt === 'string' ? { text: prompt } : prompt),
    ];
    const written: LongPrompt[] = [];
    try {
      const stored = prompts.slice(0, MAX_HISTORY_ENTRIES).map((prompt) => {
        if (prompt instanceof LongPrompt) return prompt;
        if (!isLong(prompt)) return prompt.text;
        const path = newFile(dataDir);
        const { text, aside } = prompt;
        const long = LongPrompt.of(path, text, aside?.lines);
        written.push(long);
        prompt.aside = undefined;
        if (aside) renameSync(aside.path, path);
        else writePrivateTextAtomic(path, text, LABEL);
        return long;
      });
      writePrivateJsonAtomic(list, `${JSON.stringify(stored, null, 2)}\n`, LABEL);
      for (const prompt of prompts.slice(MAX_HISTORY_ENTRIES)) if (prompt instanceof LongPrompt) prompt.delete();
      return stored.slice(0, typed.length);
    } catch (err) {
      // They are written again at the next try.
      for (const long of written) long.delete();
      throw err;
    }
  });
}

/** `typed` has the newest first. Commands are stored without their secrets. */
export function saveCliHistory(dataDir: string, typed: readonly string[], slashMap: ReadonlyMap<string, SlashCommandDef>): void {
  save(dataDir, typed.map((line) => ({ text: redactCommandLineForHistory(line, slashMap) })).filter(({ text }) => text.trim().length > 0), true);
}

/** What is typed in one chat window. It is written down right after it was sent: one that is ended by force would write nothing. */
export class TypedHistory {
  private readonly unsaved: TypedPrompt[] = [];
  private isWritingAside = false;
  private nextTry: ReturnType<typeof setTimeout> | undefined;

  constructor(
    /** All prompts, the newest first. */
    private readonly prompts: EarlierPrompt[],
    private readonly dataDir: string,
    private readonly slashMap: ReadonlyMap<string, SlashCommandDef>,
  ) {}

  add(typed: string): void {
    const line = redactCommandLineForHistory(typed, this.slashMap);
    if (!line.trim()) return;
    this.unsaved.unshift({ text: line });
    this.prompts.unshift(line);
    if (this.prompts.length > MAX_HISTORY_ENTRIES) this.prompts.length = MAX_HISTORY_ENTRIES;
    setImmediate(() => void this.saveSoon());
  }

  /** While keys are taken and the message goes out. The oldest comes first, and what is typed after a long one waits for it. */
  private async saveSoon(): Promise<void> {
    if (this.isWritingAside) return;
    this.isWritingAside = true;
    try {
      for (;;) {
        const next = this.unsaved.findLast((prompt) => isLong(prompt) && !prompt.aside);
        this.save(false, next ? this.unsaved.indexOf(next) + 1 : 0);
        if (!next) return;
        const aside = await writeAside(this.dataDir, next.text);
        if (this.unsaved.includes(next)) next.aside = aside;
        // The window was closed in the meantime, and stored it itself.
        else rmSync(aside.path, { force: true });
      }
    } catch {
      // Tried again with the next one, and when the window closes.
    } finally {
      this.isWritingAside = false;
    }
  }

  /** At once, without the `newest`. */
  save(isLastTry = true, newest = 0): void {
    clearTimeout(this.nextTry);
    const ready = this.unsaved.slice(newest);
    if (ready.length === 0) return;
    try {
      const stored = save(this.dataDir, ready, isLastTry);
      if (!stored) {
        this.nextTry = setTimeout(() => void this.saveSoon(), TRY_AGAIN_MS);
        return;
      }
      this.prompts.splice(newest, stored.length, ...stored);
      this.unsaved.length = newest;
    } catch {
      // Tried again with the next one, and when the window closes.
    }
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
