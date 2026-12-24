import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { shellGlobMatches, walkShellCommand } from '../shell-ast/index.ts';
import { namedInputs, textSentOverSsh } from './command-inputs.ts';
import type { TaintFinding } from './content-taint.ts';
import type { RetainedTaintSource } from './untrusted-content.ts';

/**
 * A command that sends a file does not show what is in it, so the files it names are compared with
 * the text the session read outside. All of it gives way to other work in between, since there can
 * be megabytes on both sides.
 */

const MAX_FILES = 2_000;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_FOLDERS = 2_000;
const MAX_GLOB_MATCHES = 512;
/** Enough of a file to tell whether it is text. */
const PROBE_BYTES = 8 * 1024;
/** Text is gone through this much at a time. */
const STRETCH_CHARS = 256 * 1024;
/** Clocks of files run a little behind. */
const FILE_TIME_SLACK_MS = 1_000;

/** Shorter runs are shared by chance: imports, headings, stock phrases. */
const MIN_PASSAGE_CHARS = 120;
/** A passage that long holds at least one whole piece this size, wherever in the file it starts. */
const PIECE_CHARS = MIN_PASSAGE_CHARS / 2;
/** Rulers and padding are long but say nothing. */
const MIN_DISTINCT_CHARS = 12;
/** A named file shorter than a passage counts when all of it was read outside. */
const MIN_WHOLE_FILE_CHARS = 28;

export interface SendingCommand {
  readonly command: string;
  readonly cwd: string;
  /** Compare the text the command itself writes too, when nothing else does. */
  readonly comparesText: boolean;
}

interface SentText {
  readonly name: string;
  /** Normalized. */
  readonly text: string;
  /** For a file found in a folder: what was read after it was last written cannot be in it. */
  readonly modifiedAt?: number | undefined;
}

const pause = (): Promise<void> => new Promise((done) => { setImmediate(done); });

async function normalize(text: string): Promise<string> {
  const parts: string[] = [];
  for (let at = 0; at < text.length;) {
    let end = Math.min(text.length, at + STRETCH_CHARS);
    // Never between two spaces, which become one.
    while (end < text.length && /\s/.test(text[end]!)) end += 1;
    parts.push(text.slice(at, end).toLowerCase().replace(/\s+/g, ' '));
    at = end;
    if (at < text.length) await pause();
  }
  return parts.join('').trim();
}

async function matchPaths(pattern: string): Promise<string[]> {
  let paths = ['/'];
  for (const segment of pattern.split('/').filter(Boolean)) {
    if (!/[*?[]/.test(segment)) {
      paths = paths.map((path) => join(path, segment));
      continue;
    }
    const found: string[] = [];
    for (const path of paths) {
      const entries = await readdir(path).catch((): string[] => []);
      for (const entry of entries) {
        if (entry.startsWith('.') && !segment.startsWith('.')) continue;
        if (shellGlobMatches(segment, entry)) found.push(join(path, entry));
        if (found.length >= MAX_GLOB_MATCHES) return found;
      }
    }
    paths = found;
  }
  return paths;
}

/** Version history and installed packages are not written by a session. */
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set(['.git', 'node_modules']);

/** The files in a folder that were written at `since` or later. */
async function filesIn(
  folder: string,
  excludes: readonly string[],
  since: number,
): Promise<{ readonly path: string; readonly modifiedAt: number }[]> {
  const files: { readonly path: string; readonly modifiedAt: number }[] = [];
  const folders = [folder];
  for (let i = 0; i < folders.length; i += 1) {
    const entries = await readdir(folders[i]!, { withFileTypes: true }).catch(() => []);
    const found = await Promise.all(entries.map(async (entry) => {
      const path = join(folders[i]!, entry.name);
      const inside = path.slice(folder.length).replace(/^\/+/, '');
      if (excludes.some((e) => (e.includes('/') ? shellGlobMatches(e.replace(/^\/+/, ''), inside) : shellGlobMatches(e, entry.name)))) return undefined;
      if (entry.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry.name) && folders.length < MAX_FOLDERS) folders.push(path);
        return undefined;
      }
      const modifiedAt = entry.isFile() ? (await stat(path).catch(() => undefined))?.mtimeMs : undefined;
      return modifiedAt !== undefined && modifiedAt >= since ? { path, modifiedAt } : undefined;
    }));
    for (const file of found) if (file) files.push(file);
  }
  return files;
}

/** Up to `limit` bytes of a file, when it is text. */
async function readText(path: string, limit: number): Promise<string | undefined> {
  const file = await open(path, 'r').catch(() => undefined);
  if (!file) return undefined;
  try {
    const probe = Buffer.alloc(PROBE_BYTES);
    const { bytesRead } = await file.read(probe, 0, PROBE_BYTES, 0);
    if (bytesRead === 0 || probe.subarray(0, bytesRead).includes(0)) return undefined;
    const bytes = Buffer.alloc(Math.min(limit, (await file.stat()).size));
    const { bytesRead: length } = await file.read(bytes, 0, bytes.length, 0);
    return bytes.toString('utf8', 0, length);
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}

/** What these commands could send: the text they write where asked, and the text files they name. */
async function sentTexts(commands: readonly SendingCommand[], oldestSource: number): Promise<SentText[]> {
  const texts: SentText[] = [];
  const files = new Map<string, { readonly name: string; readonly modifiedAt?: number }>();
  const folders = new Map<string, { readonly name: string; readonly excludes: readonly string[] }>();
  for (const { command, cwd, comparesText } of commands) {
    const walked = walkShellCommand(command, { cwd, readScripts: true });
    if (comparesText) {
      const text = await normalize(textSentOverSsh(walked.programs));
      if (text.length >= MIN_PASSAGE_CHARS) texts.push({ name: 'command', text });
    }
    for (const { name, path: named, hasGlob, folderExcludes } of namedInputs(walked.programs, walked.assignments, cwd)) {
      for (const path of hasGlob ? await matchPaths(named) : [named]) {
        if (files.has(path) || folders.has(path)) continue;
        const info = await stat(path).catch(() => undefined);
        if (info?.isFile()) files.set(path, { name });
        else if (info?.isDirectory() && folderExcludes) folders.set(path, { name, excludes: folderExcludes });
      }
    }
  }
  for (const [folder, { name, excludes }] of folders) {
    for (const { path, modifiedAt } of await filesIn(folder, excludes, oldestSource - FILE_TIME_SLACK_MS)) {
      if (!files.has(path)) files.set(path, { name: join(name, path.slice(folder.length)), modifiedAt });
    }
  }
  let bytesLeft = MAX_TOTAL_BYTES;
  for (const [path, { name, modifiedAt }] of [...files].slice(0, MAX_FILES)) {
    if (bytesLeft <= 0) break;
    const read = await readText(path, bytesLeft);
    if (read === undefined) continue;
    bytesLeft -= Buffer.byteLength(read);
    const text = await normalize(read);
    // Among the files of a folder there is always some short one that says what any other would.
    if (text.length >= (modifiedAt === undefined ? MIN_WHOLE_FILE_CHARS : MIN_PASSAGE_CHARS)) texts.push({ name, text, modifiedAt });
  }
  return texts;
}

/** Places remembered of a piece that comes back again and again. */
const MAX_PLACES = 4;
const HASH_BASE = 0x01000193;
/** The base to the power of a piece's length, to take the character that leaves the window out of the hash. */
const HASH_DROP = Array.from({ length: PIECE_CHARS }).reduce<number>((power) => Math.imul(power, HASH_BASE), 1);
const FILTER_MASK = (1 << 20) - 1;

interface Place {
  readonly sent: SentText;
  readonly at: number;
}

/** Every piece of the texts by its hash, so that a source is gone through once for all of them. */
async function indexPieces(texts: readonly SentText[]): Promise<{ readonly places: ReadonlyMap<number, readonly Place[]>; readonly filter: Uint8Array }> {
  const places = new Map<number, Place[]>();
  const filter = new Uint8Array(FILTER_MASK + 1);
  let since = 0;
  for (const sent of texts) {
    if (sent.text.length < MIN_PASSAGE_CHARS) continue;
    for (let at = 0; at + PIECE_CHARS <= sent.text.length; at += PIECE_CHARS) {
      let hash = 0;
      for (let i = at; i < at + PIECE_CHARS; i += 1) hash = (Math.imul(hash, HASH_BASE) + sent.text.charCodeAt(i)) | 0;
      const known = places.get(hash);
      if (!known) places.set(hash, [{ sent, at }]);
      else if (known.length < MAX_PLACES) known.push({ sent, at });
      filter[hash & FILTER_MASK] = 1;
      since += PIECE_CHARS;
      if (since < STRETCH_CHARS) continue;
      since = 0;
      await pause();
    }
  }
  return { places, filter };
}

/** The passage of `text` around `at` that is also in `source` around `from`, when it is long enough. */
function passageAt(text: string, at: number, source: string, from: number): string | undefined {
  const piece = text.slice(at, at + PIECE_CHARS);
  if (piece !== source.slice(from, from + PIECE_CHARS) || new Set(piece).size < MIN_DISTINCT_CHARS) return undefined;
  let before = 0;
  while (before < at && before < from && text[at - before - 1] === source[from - before - 1]) before += 1;
  let end = PIECE_CHARS;
  while (at + end < text.length && from + end < source.length && text[at + end] === source[from + end]) end += 1;
  return before + end >= MIN_PASSAGE_CHARS ? text.slice(at - before, at + end) : undefined;
}

/** The first thing these commands send that carries a passage of what was read outside. */
export async function findCopiedText(
  commands: readonly SendingCommand[],
  sources: readonly RetainedTaintSource[],
): Promise<TaintFinding | undefined> {
  if (commands.length === 0 || sources.length === 0) return undefined;
  const texts = await sentTexts(commands, sources.reduce((oldest, s) => Math.min(oldest, s.recordedAt), Infinity));
  if (texts.length === 0) return undefined;
  const { places, filter } = await indexPieces(texts);
  const short = texts.filter((t) => t.text.length < MIN_PASSAGE_CHARS);
  for (const source of sources) {
    const found = (sent: SentText, passage: string): TaintFinding => ({
      field: sent.name,
      surface: source.surface,
      origin: source.origin,
      excerpt: passage.length <= 120 ? passage : `${passage.slice(0, 120)}…`,
      kind: 'derived',
    });
    const from = await normalize(source.text);
    for (const sent of short) if (from.includes(sent.text)) return found(sent, sent.text);
    let hash = 0;
    for (let end = 0; end < from.length; end += 1) {
      hash = (Math.imul(hash, HASH_BASE) + from.charCodeAt(end)) | 0;
      if (end >= PIECE_CHARS) hash = (hash - Math.imul(HASH_DROP, from.charCodeAt(end - PIECE_CHARS))) | 0;
      if (end < PIECE_CHARS - 1 || filter[hash & FILTER_MASK] === 0) continue;
      for (const { sent, at } of places.get(hash) ?? []) {
        if (sent.modifiedAt !== undefined && sent.modifiedAt < source.recordedAt - FILE_TIME_SLACK_MS) continue;
        const passage = passageAt(sent.text, at, from, end - PIECE_CHARS + 1);
        if (passage !== undefined) return found(sent, passage);
      }
    }
    await pause();
  }
  return undefined;
}
