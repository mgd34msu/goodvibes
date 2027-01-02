/** Keeps the text of an attached Office file next to it, for programs that cannot open the file itself. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { endThread, freeSpaceIn, freeText, KeptInMemory, sizeText, startThread, unrefTimer } from '@goodvibes/sandbox';
import { isArchive } from './archive.ts';
import { officeKindOf } from './office-text.ts';
import type { OfficeTextAnswer, OfficeTextRequest } from './office-text-worker-entry.ts';
import { unfinishedPath } from './atomic-files.ts';

/** A file of any size is read as long as something comes. After this long without a sign the thread hangs. */
const SILENT_MS = 60_000;
/** What everything else on the disk needs. */
const SPACE_LEFT_BYTES = 1024 ** 3;
const RETRY_AFTER_MS = 1_000;
/** The texts all sheets of a file share are in memory while it is read. */
const MAX_AT_ONCE = 2;
const MAX_REMEMBERED = 1024;
const BUNDLED_WORKER = '/$bunfs/root/packages/documents/src/office-text-worker-entry.js';

class RejectedDocument extends Error {}

/** The file with the text, or why there is none, in a sentence. */
export type OfficeText = { readonly path: string; readonly problem?: undefined } | { readonly path?: undefined; readonly problem: string };

/** It ends when nobody waits for its text any more. */
interface Reading {
  readonly text: Promise<OfficeText>;
  readonly stop: AbortController;
  waiting: number;
}

const running = new Map<string, Reading>();
const waiting: Array<() => void> = [];
let active = 0;
/** Files that gave no text, with the reason and the time from which they may be tried again. */
const failed = new Map<string, { readonly problem: string; readonly until: number }>();
/** Files whose text was made by a version that wrote the numbers of Excel files without their formats. */
const outdated = new Set<string>();

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./office-text-worker-entry.ts', import.meta.url);
}

/** `got` is told of all that comes from the thread, and throws when that is to be the end. */
async function readText(request: OfficeTextRequest, got: (answer: OfficeTextAnswer) => void, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const worker = startThread(workerFile());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const waitOn = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => reject(new Error('The file can\'t be read: the reading hangs.')), SILENT_MS);
      };
      stop = () => reject(signal?.reason);
      signal?.addEventListener('abort', stop, { once: true });
      waitOn();
      worker.onmessage = ({ data }: MessageEvent<OfficeTextAnswer>) => {
        waitOn();
        if ('isDone' in data) return resolve();
        if ('error' in data) return reject(data.isRejected ? new RejectedDocument(data.error) : new Error(data.error));
        try {
          got(data);
        } catch (err) {
          reject(err);
        }
      };
      worker.onerror = (event) => reject(new Error(event.message || 'The document could not be read'));
      worker.postMessage(request);
    });
  } finally {
    clearTimeout(timer);
    if (stop) signal?.removeEventListener('abort', stop);
    void endThread(worker);
  }
}

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (active >= MAX_AT_ONCE) await new Promise<void>((resolve) => { waiting.push(resolve); });
  else active += 1;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }
}

/** Fails when the free memory has no room for what is read of the file. */
function memoryCheck(): (answer: OfficeTextAnswer) => void {
  const kept = new KeptInMemory('The file');
  return (answer) => {
    if ('text' in answer) kept.add(answer.text.length);
    else if ('isReading' in answer && answer.keeps !== undefined) kept.add(answer.keeps);
  };
}

async function extract(path: string, textPath: string, stop: AbortSignal): Promise<OfficeText> {
  const unfinished = unfinishedPath(textPath);
  const checkMemory = memoryCheck();
  try {
    await readText({ file: path, kind: officeKindOf(path)!, textPath: unfinished }, (answer) => {
      checkMemory(answer);
      const free = freeSpaceIn(dirname(textPath));
      if (free !== undefined && free < SPACE_LEFT_BYTES) {
        throw new Error(`Its disk is nearly full: ${freeText(free)} are free, and its text leaves ${sizeText(SPACE_LEFT_BYTES)} for everything else.`);
      }
    }, stop);
    await rename(unfinished, textPath);
    return { path: textPath };
  } catch (err) {
    await rm(unfinished, { force: true }).catch(() => {});
    const problem = err instanceof Error ? err.message : String(err);
    if (stop.aborted) return { problem };
    const oldest = failed.keys().next();
    if (failed.size >= MAX_REMEMBERED && !oldest.done) failed.delete(oldest.value);
    failed.set(path, { problem, until: err instanceof RejectedDocument ? Infinity : Date.now() + RETRY_AFTER_MS });
    return { problem };
  }
}

/** A long text is asked for part by part, and to read the file again for each would take long. */
const KEPT_MS = 5 * 60_000;
const MOST_KEPT = 4;
const kept = new Map<string, { readonly text: string; readonly timer: ReturnType<typeof setTimeout> }>();

function keepText(key: string, text: string): void {
  for (const old of [key, ...(kept.size >= MOST_KEPT ? [...kept.keys()].slice(0, 1) : [])]) {
    clearTimeout(kept.get(old)?.timer);
    kept.delete(old);
  }
  const timer = setTimeout(() => kept.delete(key), KEPT_MS);
  unrefTimer(timer);
  kept.set(key, { text, timer });
}

/** The text of a `.docx`, `.xlsx` or `.pptx` that is not kept as a file; `undefined` for other files. Throws when it has none. */
export async function officeTextIn(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<string | undefined> {
  const kind = officeKindOf(name);
  if (!kind || !isArchive(bytes)) return undefined;
  const key = `${kind} ${createHash('sha256').update(bytes).digest('hex')}`;
  const known = kept.get(key)?.text;
  const text = known ?? await inTurn(async () => {
    const parts: string[] = [];
    const checkMemory = memoryCheck();
    await readText({ file: bytes, kind }, (answer) => {
      checkMemory(answer);
      if ('text' in answer) parts.push(answer.text);
    }, signal);
    return parts.join('');
  });
  keepText(key, text);
  return text;
}

async function waitFor(path: string, reading: Reading, signal: AbortSignal | undefined): Promise<OfficeText> {
  const stopped = Promise.withResolvers<never>();
  const stop = (): void => stopped.reject(signal?.reason);
  reading.waiting += 1;
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([reading.text, stopped.promise]);
  } finally {
    signal?.removeEventListener('abort', stop);
    reading.waiting -= 1;
    if (reading.waiting === 0) {
      if (running.get(path) === reading) running.delete(path);
      reading.stop.abort();
    }
  }
}

/** The file with the text of a `.docx`, `.xlsx` or `.pptx`, made if it is not there; `undefined` for other files. Throws once `signal` ends the wait. */
export async function officeTextFile(path: string, signal?: AbortSignal): Promise<OfficeText | undefined> {
  if (!officeKindOf(path)) return undefined;
  const textPath = `${path}.txt`;
  if (existsSync(textPath) && !outdated.has(path)) return { path: textPath };
  if (!isArchive(await Bun.file(path).slice(0, 2).bytes())) return undefined;
  const last = failed.get(path);
  if (last && last.until > Date.now()) return { problem: last.problem };
  signal?.throwIfAborted();
  const known = running.get(path);
  if (known) return waitFor(path, known, signal);
  const stop = new AbortController();
  const text = inTurn(() => extract(path, textPath, stop.signal)).then((made) => {
    if (stop.signal.aborted) return made;
    // A text from before is still better than none.
    const isOldThere = made.path === undefined && outdated.has(path) && existsSync(textPath);
    outdated.delete(path);
    return isOldThere ? { path: textPath } : made;
  });
  const reading = { text, stop, waiting: 0 };
  running.set(path, reading);
  return waitFor(path, reading, signal);
}

/**
 * Makes the texts of the Office files in this folder anew, once: earlier versions wrote the numbers of Excel files without
 * their currency, units and leading zeros. Who asks for one of them meanwhile gets the new one.
 */
export async function renewOfficeTexts(folder: string): Promise<void> {
  const done = join(folder, '.texts-with-number-formats');
  if (existsSync(done)) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const names = new Set(readdirSync(folder, { recursive: true, encoding: 'utf8' }));
  const files = [...names].filter((name) => officeKindOf(name) && names.has(`${name}.txt`)).map((name) => join(folder, name));
  for (const file of files) outdated.add(file);
  for (const file of files) await officeTextFile(file);
  // What was only too slow just now is tried again after the next start.
  if (files.some((file) => (failed.get(file)?.until ?? Infinity) !== Infinity)) return;
  await writeFile(done, '', { mode: 0o600 });
  // Says the same of an older version.
  await rm(join(folder, '.texts-without-reading-aids'), { force: true });
}
