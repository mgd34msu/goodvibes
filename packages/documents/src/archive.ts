/**
 * The ZIP archives that `.docx`, `.xlsx` and `.pptx` files are, read part by part and without trusting what they say of
 * themselves.
 */

/**
 * What has to be in memory at once, such as one slide or one row of a sheet, is no longer than this in any real document.
 * None goes on for so long either without holding anything.
 */
export const LONGEST_PART = 64 * 1024 * 1024;
/** Far longer than the name of any element in an Office file, with its prefix. */
const LONGEST_NAME = 1_000;
/** So much of an archive is unpacked at a time. */
const PACKED_PIECE = 64 * 1024;

const END = 0x06054b50;
const END_BYTES = 22;
const LARGE_END = 0x06064b50;
const LARGE_END_PLACE = 0x07064b50;
const LARGE_END_PLACE_BYTES = 20;
const LARGE_END_BYTES = 56;
const LISTED = 0x02014b50;
const LISTED_BYTES = 46;
const LOCAL = 0x04034b50;
const LOCAL_BYTES = 30;
/** Stands where a number has no room. It is among the extra fields then. */
const IS_ELSEWHERE = 0xffffffff;
const LARGE_FIELD = 1;

export class DamagedDocument extends Error {}

export const holdsNothing = (): DamagedDocument => new DamagedDocument('The file is refused: it goes on and on without holding anything.');

/** A file of which any part can be read. */
export interface FileParts {
  readonly size: number;
  /** The bytes from `from` on, up to `to`. */
  readonly part: (from: number, to: number) => Uint8Array | Promise<Uint8Array>;
}

/** Whether a file that begins like this is an archive. Old or encrypted Office files are none, and some have only the name of one. */
export const isArchive = (head: Uint8Array): boolean => head[0] === 0x50 && head[1] === 0x4b;

export const partsOf = (bytes: Uint8Array): FileParts => ({ size: bytes.byteLength, part: (from, to) => bytes.subarray(from, to) });

/** Unpacks what comes in pieces, piece by piece. */
export type Inflate = (packed: AsyncIterable<Uint8Array>) => AsyncIterable<Uint8Array>;

async function* inflated(packed: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const pieces = packed[Symbol.asyncIterator]();
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull: async (stream) => {
      const { value, done } = await pieces.next();
      if (done) stream.close();
      else stream.enqueue(new Uint8Array(value));
    },
  }, { highWaterMark: 0 });
  const reader = source.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

interface Entry {
  readonly isPacked: boolean;
  readonly at: number;
  readonly packedBytes: number;
}

const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** A number of eight bytes. No file is so long that JavaScript can't count its bytes. */
const largeNumber = (view: DataView, at: number): number => Number(view.getBigUint64(at, true));

function isSafeName(name: string): boolean {
  return name !== '' && !/^\/|[\0\\]/.test(name) && !name.split('/').includes('..');
}

/** Where the list of the files in an archive is. */
async function listPlace(file: FileParts): Promise<{ readonly from: number; readonly to: number }> {
  // Only a comment of at most 65,535 bytes can come after its end.
  const tailFrom = Math.max(0, file.size - 65_535 - END_BYTES - LARGE_END_PLACE_BYTES);
  const tail = viewOf(await file.part(tailFrom, file.size));
  let end = tail.byteLength - END_BYTES;
  while (end >= 0 && tail.getUint32(end, true) !== END) end -= 1;
  if (end < 0) throw new DamagedDocument('The file is damaged, or it is no Office file: the list of its parts is missing.');
  let [length, from] = [tail.getUint32(end + 12, true), tail.getUint32(end + 16, true)];
  const place = end - LARGE_END_PLACE_BYTES;
  if (place >= 0 && tail.getUint32(place, true) === LARGE_END_PLACE) {
    const at = largeNumber(tail, place + 8);
    const large = at + LARGE_END_BYTES <= file.size ? viewOf(await file.part(at, at + LARGE_END_BYTES)) : undefined;
    if (large?.getUint32(0, true) === LARGE_END) [length, from] = [largeNumber(large, 40), largeNumber(large, 48)];
  }
  if (from + length > file.size) throw new DamagedDocument('The file is damaged: a part of it is missing.');
  if (length > LONGEST_PART) throw new DamagedDocument('The file is damaged: the list of its parts is too long.');
  return { from, to: from + length };
}

export interface ArchiveOptions {
  /** Unpacking for a thread that can be ended. Browsers can do it themselves. */
  readonly inflate?: Inflate | undefined;
}

/** What is in an archive, by the names of the files. Folders are not listed. */
export class Archive {
  private constructor(
    private readonly file: FileParts,
    private readonly entries: ReadonlyMap<string, Entry>,
    private readonly inflate: Inflate,
  ) {}

  static async open(file: FileParts, options: ArchiveOptions = {}): Promise<Archive> {
    const { from, to } = await listPlace(file);
    const bytes = await file.part(from, to);
    const view = viewOf(bytes);
    const decoder = new TextDecoder();
    const entries = new Map<string, Entry>();
    for (let at = 0; at + LISTED_BYTES <= bytes.length;) {
      if (view.getUint32(at, true) !== LISTED) throw new DamagedDocument('The file is damaged: the list of its parts can\'t be read.');
      const method = view.getUint16(at + 10, true);
      const nameEnd = at + LISTED_BYTES + view.getUint16(at + 28, true);
      const extraEnd = nameEnd + view.getUint16(at + 30, true);
      const next = extraEnd + view.getUint16(at + 32, true);
      if (next > bytes.length) throw new DamagedDocument('The file is damaged: the list of its parts ends too early.');
      const name = decoder.decode(bytes.subarray(at + LISTED_BYTES, nameEnd));
      let [packedBytes, wholeBytes, place] = [view.getUint32(at + 20, true), view.getUint32(at + 24, true), view.getUint32(at + 42, true)];
      for (let field = nameEnd; field + 4 <= extraEnd; field += 4 + view.getUint16(field + 2, true)) {
        if (view.getUint16(field, true) !== LARGE_FIELD) continue;
        // Only those that had no room are here, always in this order.
        let number = field + 4;
        const isHere = (value: number): boolean => value === IS_ELSEWHERE && number + 8 <= extraEnd;
        if (isHere(wholeBytes)) [wholeBytes, number] = [largeNumber(view, number), number + 8];
        if (isHere(packedBytes)) [packedBytes, number] = [largeNumber(view, number), number + 8];
        if (isHere(place)) place = largeNumber(view, number);
        break;
      }
      at = next;
      if (name.endsWith('/')) continue;
      if (!isSafeName(name)) throw new DamagedDocument(`The file is refused: "${name}" in it is no safe name.`);
      if (method === 0 || method === 8) entries.set(name, { isPacked: method === 8, at: place, packedBytes });
    }
    return new Archive(file, entries, options.inflate ?? inflated);
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  names(): readonly string[] {
    return [...this.entries.keys()];
  }

  /** The bytes of one file as they lie in the archive. */
  private async *packed({ at, packedBytes }: Entry, name: string): AsyncGenerator<Uint8Array> {
    const head = at + LOCAL_BYTES <= this.file.size ? viewOf(await this.file.part(at, at + LOCAL_BYTES)) : undefined;
    if (head?.getUint32(0, true) !== LOCAL) throw new DamagedDocument(`The file is damaged: "${name}" is not where it should be.`);
    let from = at + LOCAL_BYTES + head.getUint16(26, true) + head.getUint16(28, true);
    const end = from + packedBytes;
    if (end > this.file.size) throw new DamagedDocument(`The file is damaged: "${name}" ends too early.`);
    for (; from < end; from += PACKED_PIECE) yield this.file.part(from, Math.min(end, from + PACKED_PIECE));
  }

  /** The text of one file, piece by piece; none when it is not there. */
  async *pieces(name: string): AsyncGenerator<string> {
    const entry = this.entries.get(name);
    if (!entry) return;
    const decoder = new TextDecoder();
    const packed = this.packed(entry, name);
    try {
      for await (const piece of entry.isPacked ? this.inflate(packed) : packed) yield decoder.decode(piece, { stream: true });
    } catch (err) {
      throw err instanceof DamagedDocument ? err : new DamagedDocument(`The file is damaged: "${name}" can't be unpacked.`);
    }
    yield decoder.decode();
  }

  /** The whole text of one of the small files; empty when it is not there. */
  async text(name: string): Promise<string> {
    let text = '';
    for await (const piece of this.pieces(name)) {
      text += piece;
      if (text.length > LONGEST_PART) throw new DamagedDocument(`The file is refused: "${name}" in it is too long to be real.`);
    }
    return text;
  }
}

/**
 * The elements with one of these names in the text of an XML file, each whole, in the order they stand there. What is
 * inside one of them is not looked at on its own. They can have any prefix, which is then left out inside as well, unless
 * the names have one themselves. What comes after the end of an element named `within` is not read.
 */
export async function* elementsOf(pieces: AsyncIterable<string>, names: readonly string[], within?: string): AsyncGenerator<readonly string[]> {
  const ending = within === undefined ? undefined : new RegExp(`</(?:[\\w.-]+:)?${within}>`);
  let isOver = false;
  const hasPrefixes = names.some((name) => name.includes(':'));
  const opening = new RegExp(`<(${hasPrefixes ? '' : '(?:[\\w.-]+:)?'}(?:${names.join('|')}))(?=[\\s/>])`, 'g');
  const tooLong = (): Error => new DamagedDocument('The file is refused: one row, paragraph or table in it is too long to be real.');
  let rest = '';
  // `rest` begins with an element that ends after `awaited`. What has come since is only put together once that is in it.
  let awaited = '';
  let since: string[] = [];
  let length = 0;
  let seam = '';
  /** How much has come since the last element. */
  let without = 0;
  for await (const piece of pieces) {
    without += piece.length;
    if (awaited !== '') {
      since.push(piece);
      length += piece.length;
      if (length > LONGEST_PART) throw tooLong();
      seam += piece;
      if (!seam.includes(awaited)) {
        seam = seam.slice(seam.length - awaited.length + 1);
        continue;
      }
    }
    rest = [rest, ...since, ...(awaited === '' ? [piece] : [])].join('');
    [awaited, since, seam] = ['', [], ''];
    const found: string[] = [];
    let at = 0;
    for (;;) {
      opening.lastIndex = at;
      const match = opening.exec(rest);
      if (!match) {
        isOver = ending?.test(rest.slice(at)) ?? false;
        // A tag can have begun, as long as its name goes on.
        const last = rest.lastIndexOf('<');
        at = last < at || rest.length - last > LONGEST_NAME || /[\s/>]/.test(rest.slice(last)) ? rest.length : last;
        break;
      }
      at = match.index;
      const tagEnd = rest.indexOf('>', at);
      const closing = `</${match[1]}>`;
      const isEmpty = tagEnd > 0 && rest[tagEnd - 1] === '/';
      const closed = tagEnd < 0 || isEmpty ? tagEnd : rest.indexOf(closing, tagEnd);
      if (closed < 0) {
        awaited = tagEnd < 0 ? '>' : closing;
        break;
      }
      const end = isEmpty ? tagEnd + 1 : closed + closing.length;
      const element = rest.slice(at, end);
      const prefix = hasPrefixes ? undefined : /^<([\w.-]+):/.exec(element)?.[1];
      found.push(prefix === undefined ? element : element.replaceAll(`<${prefix}:`, '<').replaceAll(`</${prefix}:`, '</'));
      at = end;
    }
    rest = rest.slice(at);
    length = rest.length;
    if (length > LONGEST_PART) throw tooLong();
    // The end can have begun already.
    seam = awaited === '' ? '' : rest.slice(Math.max(1, rest.length - awaited.length + 1));
    if (found.length > 0) {
      without = 0;
      yield found;
    } else if (without > LONGEST_PART && !isOver) {
      throw holdsNothing();
    }
    if (isOver) return;
  }
}
