/** Keeps the text of an attached Office file next to it, for programs that cannot open the file itself. */
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { freeMemory } from '@goodvibes/sandbox';
import { inMediaWorker } from './media-worker.ts';
import { officeKindOf } from './office-text.ts';
import type { OfficeKind } from './office.ts';
import { writeWhole } from './whole-files.ts';

const RETRY_AFTER_MS = 1_000;
const MAX_REMEMBERED = 1024;
/** A file takes up about this many times its unpacked size while it is read. */
const IN_MEMORY = 6;

class RejectedDocument extends Error {}

/** A file that is being read, for as long as somebody waits for its text. */
interface Reading {
  readonly text: Promise<string | undefined>;
  readonly end: AbortController;
  waiting: number;
}

const running = new Map<string, Reading>();
/** Files that gave no text: why, and from when on they may be tried again. */
const failed = new Map<string, { readonly why: string; readonly again: number }>();
/** Word and Excel files whose text was made by a version that still wrote reading aids into it. */
const outdated = new Set<string>();

async function readText(kind: OfficeKind, file: string | Uint8Array, signal: AbortSignal | undefined): Promise<string> {
  const read = await inMediaWorker('officeText', { kind, file, maxUnpackedBytes: Math.floor(freeMemory() / IN_MEMORY) }, signal);
  if ('problem' in read) throw new RejectedDocument(read.problem);
  return read.text;
}

async function extract(path: string, kind: OfficeKind, textPath: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    if ((await stat(path)).size > freeMemory()) throw new Error('There is not enough free memory to open it.');
    await writeWhole(textPath, await readText(kind, path, signal));
    failed.delete(path);
    return textPath;
  } catch (err) {
    if (signal.aborted) return undefined;
    const oldest = failed.keys().next();
    if (failed.size >= MAX_REMEMBERED && !oldest.done) failed.delete(oldest.value);
    const why = err instanceof Error ? err.message : String(err);
    failed.set(path, { why, again: err instanceof RejectedDocument ? Infinity : Date.now() + RETRY_AFTER_MS });
    return undefined;
  }
}

/**
 * The text of a `.docx`, `.xlsx` or `.pptx` that is not kept as a file; `undefined` for another kind of file. Fails with the
 * reason when there is none, and as soon as `signal` says stop.
 */
export async function officeTextIn(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<string | undefined> {
  const kind = officeKindOf(name);
  return kind && readText(kind, bytes, signal);
}

function beginReading(path: string, kind: OfficeKind, textPath: string): Reading {
  const end = new AbortController();
  const text = extract(path, kind, textPath, end.signal).then((made) => {
    if (running.get(path) === reading) running.delete(path);
    if (end.signal.aborted) return undefined;
    // A text from before is still better than none.
    const kept = made ?? (outdated.has(path) && existsSync(textPath) ? textPath : undefined);
    outdated.delete(path);
    return kept;
  });
  const reading: Reading = { text, end, waiting: 0 };
  running.set(path, reading);
  return reading;
}

/**
 * The file with the text of a `.docx`, `.xlsx` or `.pptx`, made if it is not there; `undefined` when there is none. That takes
 * as long as it takes. It fails as soon as `signal` says stop, and the reading ends with the last who waits for it.
 */
export async function officeTextFile(path: string, signal?: AbortSignal): Promise<string | undefined> {
  const kind = officeKindOf(path);
  if (!kind) return undefined;
  const textPath = `${path}.txt`;
  if (existsSync(textPath) && !outdated.has(path)) return textPath;
  if ((failed.get(path)?.again ?? 0) > Date.now()) return undefined;
  signal?.throwIfAborted();
  const reading = running.get(path) ?? beginReading(path, kind, textPath);
  const stopped = Promise.withResolvers<never>();
  const stop = (): void => stopped.reject(signal?.reason);
  signal?.addEventListener('abort', stop, { once: true });
  reading.waiting += 1;
  try {
    return await Promise.race([reading.text, stopped.promise]);
  } finally {
    signal?.removeEventListener('abort', stop);
    reading.waiting -= 1;
    if (reading.waiting === 0 && running.get(path) === reading) {
      running.delete(path);
      reading.end.abort();
    }
  }
}

/** Why `officeTextFile` gave no text for this file. */
export const whyNoOfficeText = (path: string): string | undefined => failed.get(path)?.why;

/**
 * Makes the texts of the Word and Excel files in this folder anew, once: earlier versions wrote the reading aids of
 * Japanese and Chinese into them. Who asks for one of them meanwhile gets the new one.
 */
export async function renewOfficeTexts(folder: string): Promise<void> {
  const done = join(folder, '.texts-without-reading-aids');
  if (existsSync(done)) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const names = new Set(readdirSync(folder, { recursive: true, encoding: 'utf8' }));
  const files = [...names].filter((name) => /\.(?:docx|xlsx)$/i.test(name) && names.has(`${name}.txt`)).map((name) => join(folder, name));
  for (const file of files) outdated.add(file);
  for (const file of files) await officeTextFile(file);
  // What only could not be read just now is tried again after the next start.
  if (files.every((file) => (failed.get(file)?.again ?? Infinity) === Infinity)) await writeFile(done, '', { mode: 0o600 });
}
