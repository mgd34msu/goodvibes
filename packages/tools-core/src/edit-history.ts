/** The edits of a chat that `undo_edit` can take back: all of them, however far back, for as long as there is the chat. */
import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { NotChanged } from './atomic-file-edit.ts';
import type { ChatMemory, ItemToKeep, KeptItem } from './chat-memory.ts';
import { changedAt, hashOf, type ChangeToTakeBack, type FileInPieces, type KeptChange, type NotedChange } from './edit-undo.ts';

type Bytes = Uint8Array<ArrayBuffer>;

/**
 * After so many edits of a file all of it is stored again, and also when what they changed comes to as much as the file
 * has. So neither storing nor taking back costs more with every edit.
 */
const MOST_STEPS = 100;

/**
 * What a change took out of its file and what it put in are stored one behind the other, each compressed. When it did not
 * find the file as the edit before had left it, the whole file is stored instead of what it took out.
 */
interface StoredChange extends Pick<KeptChange, 'start' | 'rest' | 'beforeHash' | 'afterHash'> {
  /** How many of the stored bytes are the first of the two. */
  readonly first: number;
  /** The edit before. The whole file is stored so many `steps` before, and what they changed since comes to so many bytes. */
  readonly since?: { readonly name: string; readonly steps: number; readonly bytes: number } | undefined;
}

interface StoredEdit {
  readonly path: string;
  readonly change: StoredChange | Exclude<NotedChange, KeptChange>;
  /** It could not be taken back when the file was in this state and held this. Those before it come next, until the file is another one. */
  readonly passed?: { readonly state: string; readonly hash?: string | undefined } | undefined;
  /** It is taken back, and only there for the one after it, which was stored as what that changed since. */
  readonly isBack?: true | undefined;
}

export interface NotedEdit extends StoredEdit {
  readonly name: string;
}

/** The names of all edits of a file begin like this. */
const beginningFor = (path: string): string => `${Bun.hash(path).toString(36)}-`;

const editIn = ({ name, value }: KeptItem): NotedEdit => ({ name, ...JSON.parse(value) as StoredEdit });

/** Another one once anything about the file has changed. */
export function stateOfFile(path: string): string {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs].join('-');
  } catch {
    return 'gone';
  }
}

const isPassedOver = ({ path, passed }: StoredEdit): boolean => passed !== undefined && passed.state === stateOfFile(path);

/**
 * Those of the edits of a file, the last one first, that are gone from it because it was put back in another way: it is
 * again as it was before one of them, or as one of them had left it.
 */
function goneFrom(edits: readonly NotedEdit[], hash: string): readonly NotedEdit[] {
  const isAsBefore = ({ change }: NotedEdit): boolean => typeof change !== 'string' && change.beforeHash === hash;
  // Whoever could not take one back was told to change the file by hand, and what did that is not to be taken back then.
  const byHand = edits.findIndex((edit) => edit.passed !== undefined && isAsBefore(edit));
  if (byHand >= 0) return edits.slice(0, byHand + 1);
  const at = edits.findIndex((edit) => isAsBefore(edit) || (typeof edit.change !== 'string' && edit.change.afterHash === hash));
  return at < 0 ? [] : edits.slice(0, isAsBefore(edits[at]!) ? at + 1 : at);
}

const decompressed = async (bytes: Uint8Array): Promise<Bytes> => await Bun.zstdDecompress(bytes) as Buffer<ArrayBuffer>;

export class KeptEdits {
  /** What is still under way, by chat. */
  private readonly underWay = new Map<string, Promise<void>>();

  constructor(private readonly memory: ChatMemory) {}

  /** One after the other, so that no edit is stored as what came after one that is just being taken back. */
  async inTurn<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const done = (this.underWay.get(sessionId) ?? Promise.resolve()).then(work);
    const over = done.then(() => {}, () => {}).then(() => {
      if (this.underWay.get(sessionId) === over) this.underWay.delete(sessionId);
    });
    this.underWay.set(sessionId, over);
    return done;
  }

  /** The edit to take back next, or the next one of this file: the last one. One that could not be taken back comes behind all others. */
  next(sessionId: string, path?: string): NotedEdit | undefined {
    const last = this.find(sessionId, path === undefined ? '' : beginningFor(path));
    if (!last || !isPassedOver(last)) return last;
    return this.editsOf(sessionId, path).find((edit) => !edit.isBack && !isPassedOver(edit)) ?? last;
  }

  /** Whether there is no later one of its file. */
  isLast(sessionId: string, { name, path }: NotedEdit): boolean {
    return this.find(sessionId, beginningFor(path))?.name === name;
  }

  note(sessionId: string, path: string, change: NotedChange): Promise<void> {
    return this.inTurn(sessionId, async () => {
      const name = `${beginningFor(path)}${randomUUID()}`;
      const valueOf = (stored: StoredEdit['change']): string => JSON.stringify({ path, change: stored } satisfies StoredEdit);
      if (typeof change === 'string') {
        this.memory.keep(sessionId, 'edits', [{ name, value: valueOf(change) }]);
        return;
      }
      const { start, rest, before, added, beforeHash, afterHash } = change;
      const removed = before.subarray(start, before.byteLength - rest);
      const since = this.stepAfter(this.find(sessionId, beginningFor(path)), change, removed.byteLength + added.byteLength);
      // The compressing is done beside everything else.
      const [first, second] = await Promise.all([since ? removed : before, added].map((bytes) => Bun.zstdCompress(bytes, { level: 1 })));
      await this.memory.keepWithBody(sessionId, 'edits', {
        name, value: valueOf({ start, rest, beforeHash, afterHash, first: first!.byteLength, since }), body: [first!, second!],
      });
    });
  }

  /** What is needed to take an edit out of its file as it is `now`, with this hash. Without that the file is gone. */
  async toTakeBack(sessionId: string, name: string, change: StoredChange, now: Bytes | undefined, hash: string | undefined): Promise<ChangeToTakeBack> {
    const { start, rest, since, afterHash } = change;
    const { first, added } = await this.bytesOf(sessionId, name, change);
    const isLast = hash === afterHash;
    const before = !since ? [first] : now && isLast ? changedAt([now], change, first) : await this.fileAfter(sessionId, since.name);
    return { start, rest, before, added, isLast };
  }

  /** Forgets the edits of a file that are gone from it, as it was put back in another way and has this hash now, and says how many. */
  forgetGone(sessionId: string, path: string, hash: string): number {
    const gone = goneFrom(this.editsOf(sessionId, path), hash).filter(({ isBack }) => !isBack);
    if (gone.length > 0) this.forget(sessionId, path, gone.map(({ name }) => name));
    return gone.length;
  }

  /** These edits of a file are taken back, and it holds this `now` when it was changed for that. */
  forget(sessionId: string, path: string, names: readonly string[], now?: Bytes): void {
    const items: ItemToKeep[] = [];
    /** The one that the edit after it goes on from. */
    let needed: string | undefined;
    let isBefore = false;
    for (const { name, ...edit } of this.editsOf(sessionId, path)) {
      const isBack = names.includes(name) || edit.isBack;
      if (isBack && name !== needed) {
        items.push({ name, value: undefined });
      } else {
        // Without an earlier edit, one after it still can't be taken back. Those before it can have become possible.
        const isStillPassed = now !== undefined && edit.passed !== undefined && (!isBefore || edit.passed.hash === hashOf(now));
        const passed = isStillPassed ? { state: stateOfFile(path), hash: hashOf(now) } : edit.passed;
        if (isBack !== edit.isBack || isStillPassed) items.push({ name, value: JSON.stringify({ ...edit, passed, isBack } satisfies StoredEdit) });
        needed = typeof edit.change === 'string' ? undefined : edit.change.since?.name;
      }
      isBefore ||= names.includes(name);
    }
    this.memory.keep(sessionId, 'edits', items);
  }

  /** This edit could not be taken back when its file was in this state and held this. */
  passOver(sessionId: string, { name, ...edit }: NotedEdit, state: string, hash: string | undefined): void {
    this.memory.keep(sessionId, 'edits', [{ name, value: JSON.stringify({ ...edit, passed: { state, hash } } satisfies StoredEdit) }]);
  }

  /** The last one first. */
  private editsOf(sessionId: string, path?: string): NotedEdit[] {
    return this.memory.list(sessionId, 'edits', path === undefined ? '' : beginningFor(path)).map(editIn).reverse();
  }

  private stepAfter(earlier: NotedEdit | undefined, { before, beforeHash }: KeptChange, size: number): StoredChange['since'] {
    if (!earlier || typeof earlier.change === 'string' || earlier.change.afterHash !== beforeHash) return undefined;
    const { steps, bytes } = earlier.change.since ?? { steps: 0, bytes: 0 };
    return steps < MOST_STEPS && bytes + size <= before.byteLength ? { name: earlier.name, steps: steps + 1, bytes: bytes + size } : undefined;
  }

  /** A file as an edit left it. */
  private async fileAfter(sessionId: string, name: string): Promise<FileInPieces> {
    const change = this.find(sessionId, name)?.change;
    if (typeof change !== 'object') throw new NotChanged('The edits before this one are no longer kept.');
    const { first, added } = await this.bytesOf(sessionId, name, change);
    return changedAt(change.since ? await this.fileAfter(sessionId, change.since.name) : [first], change, added);
  }

  private async bytesOf(sessionId: string, name: string, change: StoredChange): Promise<{ readonly first: Bytes; readonly added: Bytes }> {
    const body = await this.memory.body(sessionId, 'edits', name);
    if (!body) throw new NotChanged('This edit is no longer kept.');
    const [first, added] = await Promise.all([body.subarray(0, change.first), body.subarray(change.first)].map(decompressed));
    return { first: first!, added: added! };
  }

  private find(sessionId: string, beginning: string): NotedEdit | undefined {
    const last = this.memory.last(sessionId, 'edits', beginning);
    return last && editIn(last);
  }
}
