/** How the agent's tools change a file, on this computer or on another: it is read, changed in memory, and put in its place whole. */
import { fileSizeText, type CallAhead } from '@goodvibes/contracts';
import { hasRoomForText, LONGEST_TEXT } from '@goodvibes/sandbox';
import { changeBytes, restoreBytes, type ChangedFile, type FileChange, type IsIntended, type RestoredFile } from './file-edit-bytes.ts';
import { isIntendedSite } from './edit-match.ts';
import type { ToolExecutionContext, ToolRunOutput } from './index.ts';
import { inThread, SMALL_BYTES } from './worker-offload.ts';
import { MAX_TEXT_READ_BYTES } from './file-read-output.ts';
import type { ChangeToTakeBack } from './edit-undo.ts';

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

/** Why a file of this size can't be changed as a whole, if so. */
export function whyTooLarge(path: string, sizeBytes: number): string | undefined {
  if (sizeBytes <= MAX_TEXT_READ_BYTES || hasRoomForText(sizeBytes)) return undefined;
  const what = `"${path}" has ${fileSizeText(sizeBytes)}`;
  return sizeBytes < LONGEST_TEXT
    ? `${what}, and there is not enough free memory to change it here. A command such as sed can.`
    : `${what}, and only files of up to ${fileSizeText(LONGEST_TEXT)} can be changed here. A command such as sed can change it.`;
}

type Context = Pick<ToolExecutionContext, 'judgmentPort' | 'signal'>;

async function computeChange(change: FileChange, bytes: Bytes, { judgmentPort, signal }: Context, isKept: boolean): Promise<ChangedFile | string> {
  const isIntended: IsIntended = judgmentPort && ((site) => isIntendedSite(judgmentPort, site, signal));
  if (bytes.byteLength + (change.tool === 'write' ? change.input.content.length : 0) <= SMALL_BYTES) return changeBytes(change, bytes, isIntended, isKept);
  const answer = await inThread({ change, bytes, isKept }, signal, isIntended);
  return 'changed' in answer ? answer.changed : 'The change could not be made.';
}

/** What a file is to hold when a change is taken back, or why it stays as it is. Without `now` it is gone. */
export async function restore(path: string, change: ChangeToTakeBack, now: Bytes | undefined, signal: AbortSignal): Promise<RestoredFile | string> {
  const size = [...change.before, change.added, ...(now ? [now] : [])].reduce((sum, { byteLength }) => sum + byteLength, 0);
  if (size <= SMALL_BYTES) return restoreBytes(path, change, now);
  const answer = await inThread({ takeBack: change, path, bytes: now }, signal);
  return 'restored' in answer ? answer.restored : 'The change could not be taken back.';
}

export interface HowToChange {
  /** Gives the file as it is now, or throws a `NotChanged`. After the last try nobody looks at a file any more that is only overwritten. */
  readonly open: (isLastTry: boolean) => Promise<FileToChange>;
  /** The change can be taken back. */
  readonly isKept?: boolean | undefined;
}

/** What a change would make of a file, or why it can't be made. Nothing is saved. */
export async function lookAtChange(change: FileChange, open: () => Promise<Pick<FileToChange, 'bytes' | 'leave'>>, ctx: Context): Promise<CallAhead> {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open();
    const { bytes } = file;
    const changed = await computeChange(change, bytes ?? new Uint8Array(), ctx, false);
    return typeof changed === 'string' ? { whyNot: changed } : { change: bytes && changed.shown };
  } catch (err) {
    if (err instanceof NotChanged) return { whyNot: err.message };
    throw err;
  } finally {
    await file?.leave?.();
  }
}

/** When another program is quicker, it is done again on what that has made. */
export async function changeFile(change: FileChange, { open, isKept = false }: HowToChange, ctx: Context): Promise<ToolRunOutput> {
  const failed = (error: string): ToolRunOutput => ({ ok: false, output: '', error });
  for (let tries = 1; ; tries += 1) {
    let file: FileToChange | undefined;
    try {
      file = await open(tries === MOST_TRIES);
      const changed = await computeChange(change, file.bytes ?? new Uint8Array(), ctx, isKept);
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
