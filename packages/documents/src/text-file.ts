/** Keeps the text of an attached Office file next to it, for programs that cannot open the file itself. */
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_DOCUMENT_BYTES } from './archive.ts';
import { officeKindOf } from './office-text.ts';
import type { OfficeKind } from './office.ts';
import type { OfficeTextAnswer, OfficeTextRequest } from './office-text-worker-entry.ts';

const TIMEOUT_MS = 15_000;
const RETRY_AFTER_MS = 1_000;
/** A large file takes much memory while it is read. */
const MAX_AT_ONCE = 2;
const MAX_REMEMBERED = 1024;
const BUNDLED_WORKER = '/$bunfs/root/packages/documents/src/office-text-worker-entry.js';

class RejectedDocument extends Error {}

const running = new Map<string, Promise<string | undefined>>();
const waiting: Array<() => void> = [];
let active = 0;
/** Files that gave no text, with the time from which they may be tried again. */
const failed = new Map<string, number>();
/** Word and Excel files whose text was made by a version that still wrote reading aids into it. */
const outdated = new Set<string>();

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./office-text-worker-entry.ts', import.meta.url);
}

async function readText(request: OfficeTextRequest): Promise<string> {
  const worker = new Worker(workerFile(), { type: 'module' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('The document took too long to read')), TIMEOUT_MS);
      worker.onmessage = ({ data }: MessageEvent<OfficeTextAnswer>) => {
        if ('text' in data) resolve(data.text);
        else reject(data.isRejected ? new RejectedDocument(data.error) : new Error(data.error));
      };
      worker.onerror = (event) => reject(new Error(event.message || 'The document could not be read'));
      worker.postMessage(request);
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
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

async function extract(path: string, kind: OfficeKind, textPath: string): Promise<string | undefined> {
  const pending = `${textPath}.part`;
  try {
    if ((await stat(path)).size > MAX_DOCUMENT_BYTES) return undefined;
    await writeFile(pending, await readText({ file: path, kind }), { mode: 0o600 });
    await rename(pending, textPath);
    return textPath;
  } catch (err) {
    await rm(pending, { force: true }).catch(() => {});
    const oldest = failed.keys().next();
    if (failed.size >= MAX_REMEMBERED && !oldest.done) failed.delete(oldest.value);
    failed.set(path, err instanceof RejectedDocument ? Infinity : Date.now() + RETRY_AFTER_MS);
    return undefined;
  }
}

/** The text of a `.docx`, `.xlsx` or `.pptx` that is not kept as a file; `undefined` when there is none. */
export async function officeTextIn(name: string, bytes: Uint8Array): Promise<string | undefined> {
  const kind = officeKindOf(name);
  if (!kind || bytes.byteLength > MAX_DOCUMENT_BYTES) return undefined;
  return inTurn(() => readText({ file: bytes, kind })).catch(() => undefined);
}

/** The file with the text of a `.docx`, `.xlsx` or `.pptx`, made if it is not there; `undefined` when there is none. */
export async function officeTextFile(path: string): Promise<string | undefined> {
  const kind = officeKindOf(path);
  if (!kind) return undefined;
  const textPath = `${path}.txt`;
  if (existsSync(textPath) && !outdated.has(path)) return textPath;
  if ((failed.get(path) ?? 0) > Date.now()) return undefined;
  const known = running.get(path);
  if (known) return known;
  const made = inTurn(() => extract(path, kind, textPath)).then((text) => {
    // A text from before is still better than none.
    const kept = text ?? (outdated.has(path) && existsSync(textPath) ? textPath : undefined);
    outdated.delete(path);
    return kept;
  }).finally(() => running.delete(path));
  running.set(path, made);
  return made;
}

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
  // What was only too slow just now is tried again after the next start.
  if (files.every((file) => (failed.get(file) ?? Infinity) === Infinity)) await writeFile(done, '', { mode: 0o600 });
}
