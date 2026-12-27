/** The edits of a chat that `undo_edit` can take back: all of them, however far back, for as long as there is the chat. */
import { randomUUID } from 'node:crypto';
import type { ChatMemory } from './chat-memory.ts';
import { changedAt, hashOf, type ChangeToTakeBack, type FileInPieces, type KeptChange, type NotedChange } from './undo-change.ts';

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
}

export interface NotedEdit extends StoredEdit {
  readonly name: string;
}

/** The names of all edits of a file begin like this. */
const beginningFor = (path: string): string => `${Bun.hash(path).toString(36)}-`;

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

  /** The last edit, or the last one of this file. */
  last(sessionId: string, path?: string): NotedEdit | undefined {
    return this.find(sessionId, path === undefined ? '' : beginningFor(path));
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
      const since = this.stepAfter(this.last(sessionId, path), change, removed.byteLength + added.byteLength);
      // The compressing is done beside everything else.
      const [first, second] = await Promise.all([since ? removed : before, added].map((bytes) => Bun.zstdCompress(bytes, { level: 1 })));
      await this.memory.keepWithBody(sessionId, 'edits', {
        name, value: valueOf({ start, rest, beforeHash, afterHash, first: first!.byteLength, since }), body: [first!, second!],
      });
    });
  }

  /** What is needed to take an edit out of its file as it is `now`, or undefined when that is as it was before the edit. Without `now` the file is gone. */
  async toTakeBack(sessionId: string, name: string, change: StoredChange, now: Bytes | undefined): Promise<ChangeToTakeBack | undefined> {
    const { start, rest, since, beforeHash, afterHash } = change;
    const hash = now && hashOf(now);
    if (hash === beforeHash) return undefined;
    const { first, added } = await this.bytesOf(sessionId, name, change);
    const isLast = hash === afterHash;
    const before = !since ? [first] : now && isLast ? changedAt([now], change, first) : await this.fileAfter(sessionId, since.name);
    return { start, rest, before, added, isLast };
  }

  forget(sessionId: string, name: string): void {
    this.memory.keep(sessionId, 'edits', [{ name, value: undefined }]);
  }

  private stepAfter(earlier: NotedEdit | undefined, { before, beforeHash }: KeptChange, size: number): StoredChange['since'] {
    if (!earlier || typeof earlier.change === 'string' || earlier.change.afterHash !== beforeHash) return undefined;
    const { steps, bytes } = earlier.change.since ?? { steps: 0, bytes: 0 };
    return steps < MOST_STEPS && bytes + size <= before.byteLength ? { name: earlier.name, steps: steps + 1, bytes: bytes + size } : undefined;
  }

  /** A file as an edit left it. */
  private async fileAfter(sessionId: string, name: string): Promise<FileInPieces> {
    const change = this.find(sessionId, name)?.change;
    if (typeof change !== 'object') throw new Error('The edits before this one are no longer kept.');
    const { first, added } = await this.bytesOf(sessionId, name, change);
    return changedAt(change.since ? await this.fileAfter(sessionId, change.since.name) : [first], change, added);
  }

  private async bytesOf(sessionId: string, name: string, change: StoredChange): Promise<{ readonly first: Bytes; readonly added: Bytes }> {
    const body = await this.memory.body(sessionId, 'edits', name);
    if (!body) throw new Error('This edit is no longer kept.');
    const [first, added] = await Promise.all([body.subarray(0, change.first), body.subarray(change.first)].map(decompressed));
    return { first: first!, added: added! };
  }

  private find(sessionId: string, beginning: string): NotedEdit | undefined {
    const last = this.memory.last(sessionId, 'edits', beginning);
    return last && { name: last.name, ...JSON.parse(last.value) as StoredEdit };
  }
}
