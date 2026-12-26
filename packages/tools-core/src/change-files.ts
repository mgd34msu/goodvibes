/** How the agent's tools change a file, on this computer or on another: it is read, changed in memory, and put in its place whole. */
import { existsSync } from 'node:fs';
import { fileSizeText } from '@goodvibes/contracts';
import { endThread, hasRoomForText, LONGEST_TEXT, startThread } from '@goodvibes/sandbox';
import type { ChangeAnswer, ChangeRequest, SiteAnswer } from './change-worker-entry.ts';
import { changeBytes, restoreBytes, type ChangedFile, type FileChange, type IsIntended, type RestoredFile } from './changed-bytes.ts';
import { isIntendedSite } from './edit-match.ts';
import type { ToolExecutionContext, ToolRunOutput } from './index.ts';
import { MAX_TEXT_READ_BYTES } from './shown-file.ts';
import type { KeptChange } from './undo-change.ts';

type Bytes = Uint8Array<ArrayBuffer>;

export interface FileToChange {
  /** What is in it now. Undefined when it is too large to be looked at and only replaced, and empty when it is only made. */
  readonly bytes: Bytes | undefined;
  /** Puts the new content in its place, whole or not at all, and gives what there is to say about that. Throws a `NotChanged` when it can't. */
  readonly save: (changed: ChangedFile) => Promise<string | undefined>;
  /** When nothing is saved. */
  readonly leave?: (() => Promise<void>) | undefined;
}

/** Why a file stays as it is, for the agent. */
export class NotChanged extends Error {}

/** Another program has changed it since it was opened. */
export class ChangedMeanwhile extends NotChanged {
  constructor(path: string) {
    super(`"${path}" changed concurrently on disk during edit; re-read and retry.`);
  }
}

const MOST_TRIES = 3;
/** What is larger is changed in a thread, as it takes longer than others can wait. */
const SMALL_BYTES = 1024 * 1024;
const BUNDLED_WORKER = '/$bunfs/root/packages/tools-core/src/change-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./change-worker-entry.ts', import.meta.url);
}

/** Why a file of this size can't be changed as a whole, if so. */
export function whyTooLarge(path: string, sizeBytes: number): string | undefined {
  if (sizeBytes <= MAX_TEXT_READ_BYTES || hasRoomForText(sizeBytes)) return undefined;
  const what = `"${path}" has ${fileSizeText(sizeBytes)}`;
  return sizeBytes < LONGEST_TEXT
    ? `${what}, and there is not enough free memory to change it here. A command such as sed can.`
    : `${what}, and only files of up to ${fileSizeText(LONGEST_TEXT)} can be changed here. A command such as sed can change it.`;
}

type LastAnswer = Exclude<ChangeAnswer, { readonly asked: unknown }>;

/** Asks a thread. `bytes` belong to it from then on, when they have their memory for themselves. */
async function inThread(request: ChangeRequest, signal: AbortSignal, isIntended?: IsIntended): Promise<LastAnswer> {
  signal.throwIfAborted();
  const worker = startThread(workerFile());
  const { promise, resolve, reject } = Promise.withResolvers<LastAnswer>();
  const stop = (): void => reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  worker.onmessage = ({ data }: MessageEvent<ChangeAnswer>) => {
    if ('problem' in data) return reject(new Error(data.problem));
    if (!('asked' in data)) return resolve(data);
    const tell = (answer: boolean): void => worker.postMessage({ isIntended: answer } satisfies SiteAnswer);
    void (isIntended?.(data.asked) ?? Promise.resolve(false)).then(tell, () => tell(false));
  };
  worker.onerror = ({ message }) => reject(new Error(message || 'The change could not be made.'));
  try {
    const { bytes } = request;
    worker.postMessage(request, bytes && bytes.byteLength === bytes.buffer.byteLength ? [bytes.buffer] : []);
    return await promise;
  } finally {
    signal.removeEventListener('abort', stop);
    void endThread(worker);
  }
}

type Context = Pick<ToolExecutionContext, 'judgmentPort' | 'signal'>;

async function computeChange(change: FileChange, bytes: Bytes, { judgmentPort, signal }: Context, maxKept: number): Promise<ChangedFile | string> {
  const isIntended: IsIntended = judgmentPort && ((site) => isIntendedSite(judgmentPort, site, signal));
  if (bytes.byteLength + (change.tool === 'write' ? change.input.content.length : 0) <= SMALL_BYTES) return changeBytes(change, bytes, isIntended, maxKept);
  const answer = await inThread({ change, bytes, maxKept }, signal, isIntended);
  return 'changed' in answer ? answer.changed : 'The change could not be made.';
}

/** What a file is to hold when a change is taken back, or why it stays as it is. Without `now` it is gone. */
export async function restore(path: string, change: KeptChange, now: Bytes | undefined, signal: AbortSignal): Promise<RestoredFile | string> {
  if ((now?.byteLength ?? 0) + change.bytes <= SMALL_BYTES) return restoreBytes(path, change, now);
  const answer = await inThread({ takeBack: change, path, bytes: now }, signal);
  return 'restored' in answer ? answer.restored : 'The change could not be taken back.';
}

export interface HowToChange {
  /** Gives the file as it is now, or throws a `NotChanged`. After the last try nobody looks at a file any more that is only overwritten. */
  readonly open: (isLastTry: boolean) => Promise<FileToChange>;
  /** How much memory it may take to keep what was there before, for a file whose changes can be taken back. */
  readonly maxKept?: number | undefined;
}

/** When another program is quicker, it is done again on what that has made. */
export async function changeFile(change: FileChange, { open, maxKept }: HowToChange, ctx: Context): Promise<ToolRunOutput> {
  const failed = (error: string): ToolRunOutput => ({ ok: false, output: '', error });
  for (let tries = 1; ; tries += 1) {
    let file: FileToChange | undefined;
    try {
      file = await open(tries === MOST_TRIES);
      const changed = await computeChange(change, file.bytes ?? new Uint8Array(), ctx, maxKept ?? 0);
      if (typeof changed === 'string') return failed(changed);
      ctx.signal.throwIfAborted();
      const { save, bytes } = file;
      const note = await save(changed);
      file = undefined;
      const { output, summary, shown } = changed;
      return { ok: true, output: note === undefined ? output : `${output}\n${note}`, summary, shown: bytes && shown };
    } catch (err) {
      if (!(err instanceof NotChanged)) throw err;
      if (!(err instanceof ChangedMeanwhile) || tries === MOST_TRIES) return failed(err.message);
    } finally {
      await file?.leave?.();
    }
  }
}
