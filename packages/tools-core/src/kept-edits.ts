/** The edits of a chat that `undo_edit` can take back. */
import { randomUUID } from 'node:crypto';
import type { ChatMemory } from './chat-memory.ts';
import type { KeptChange, NotedChange } from './undo-change.ts';

export const MAX_EDITS_KEPT = 50;
export const MAX_BYTES_OF_EDITS = 8 * 1024 * 1024;

/** What is known of an edit without reading what it took out of the file. */
export interface NotedEdit {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
}

/**
 * The bytes of a change are stored one after the other, compressed. The first are the whole file before the change, when
 * that is kept, which has what was removed in it, or else only what was removed.
 */
interface PlacesOfBytes extends Pick<KeptChange, 'start' | 'rest' | 'afterHash' | 'bytes'> {
  readonly isWhole: boolean;
  readonly first: number;
  readonly added?: number | undefined;
  readonly above?: number | undefined;
  readonly below?: number | undefined;
}

interface StoredEdit {
  readonly path: string;
  readonly change: PlacesOfBytes | Exclude<NotedChange, KeptChange>;
}

function toStore(change: KeptChange): { readonly places: PlacesOfBytes; readonly bytes: Buffer } {
  const { start, rest, afterHash, bytes, removed, added, before, around } = change;
  const first = before ?? removed;
  return {
    places: {
      start, rest, afterHash, bytes, isWhole: before !== undefined, first: first.byteLength,
      ...(added && { added: added.byteLength }),
      ...(around && { above: around.above.byteLength, below: around.below.byteLength }),
    },
    bytes: Buffer.concat([first, ...(added ? [added] : []), ...(around ? [around.above, around.below] : [])]),
  };
}

function fromStored(places: PlacesOfBytes, bytes: Uint8Array<ArrayBuffer>): KeptChange {
  let at = 0;
  const next = (length: number): Uint8Array<ArrayBuffer> => bytes.subarray(at, at += length);
  const first = next(places.first);
  const added = places.added === undefined ? undefined : next(places.added);
  const around = places.above === undefined || places.below === undefined ? undefined : { above: next(places.above), below: next(places.below) };
  const { start, rest, afterHash, isWhole } = places;
  return {
    start, rest, afterHash, bytes: places.bytes,
    removed: isWhole ? first.subarray(start, first.byteLength - rest) : first,
    ...(isWhole && { before: first }),
    ...(added && { added }),
    ...(around && { around }),
  };
}

export class KeptEdits {
  constructor(private readonly memory: ChatMemory) {}

  /** The last one is at the end. */
  list(sessionId: string): NotedEdit[] {
    return this.memory.list(sessionId, 'edits').map(({ name, value }) => {
      const { path, change } = JSON.parse(value) as StoredEdit;
      return { name, path, bytes: typeof change === 'string' ? 0 : change.bytes };
    });
  }

  read(sessionId: string, name: string): NotedChange {
    const { change } = JSON.parse(this.memory.list(sessionId, 'edits').find((one) => one.name === name)?.value ?? '{}') as Partial<StoredEdit>;
    if (typeof change !== 'object') return change ?? 'too large';
    const body = this.memory.body(sessionId, 'edits', name);
    return body ? fromStored(change, new Uint8Array(Bun.zstdDecompressSync(body))) : 'too large';
  }

  async note(sessionId: string, path: string, change: NotedChange): Promise<void> {
    const name = randomUUID();
    if (typeof change === 'string') {
      this.memory.keep(sessionId, 'edits', [{ name, value: JSON.stringify({ path, change } satisfies StoredEdit) }]);
    } else {
      const { places, bytes } = toStore(change);
      const value = JSON.stringify({ path, change: places } satisfies StoredEdit);
      // The compressing is done beside everything else.
      await this.memory.keepWithBody(sessionId, 'edits', { name, value, body: await Bun.zstdCompress(bytes) });
    }
    const edits = this.list(sessionId);
    let bytes = edits.reduce((sum, one) => sum + one.bytes, 0);
    let gone = 0;
    while (edits.length - gone > MAX_EDITS_KEPT || (edits.length - gone > 1 && bytes > MAX_BYTES_OF_EDITS)) {
      bytes -= edits[gone]!.bytes;
      gone += 1;
    }
    if (gone > 0) this.memory.keep(sessionId, 'edits', edits.slice(0, gone).map((one) => ({ name: one.name, value: undefined })));
  }

  forget(sessionId: string, name: string): void {
    this.memory.keep(sessionId, 'edits', [{ name, value: undefined }]);
  }
}
