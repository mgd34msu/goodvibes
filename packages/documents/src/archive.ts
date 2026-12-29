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
/** The only way in which Office files are packed. */
const DEFLATED = 8;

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

/** The CRC-32 of the bytes that came `before` these and of these. */
export type Checksum = (bytes: Uint8Array, before: number) => number;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let sum = byte;
  for (let bit = 0; bit < 8; bit += 1) sum = sum & 1 ? (sum >>> 1) ^ 0xedb88320 : sum >>> 1;
  return sum;
});

const checksumOf: Checksum = (bytes, before) => {
  let sum = ~before;
  for (let i = 0; i < bytes.length; i += 1) sum = CRC_TABLE[(sum ^ bytes[i]!) & 0xff]! ^ (sum >>> 8);
  return ~sum >>> 0;
};

interface Entry {
  readonly name: string;
  /** How it is packed; 0 when it isn't. */
  readonly method: number;
  readonly at: number;
  readonly packedBytes: number;
  /** How long it was when the file was saved, and its CRC-32. 0 where the program that saved it left that out. */
  readonly wholeBytes: number;
  readonly checksum: number;
}

const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** A number of eight bytes. No file is so long that JavaScript can't count its bytes. */
const largeNumber = (view: DataView, at: number): number => Number(view.getBigUint64(at, true));

/** The same for all ways to write a name: with a slash before it, with `\` in it, in capitals, or with `%20` for a blank. */
function keyOf(name: string): string {
  let plain = name;
  try {
    plain = decodeURIComponent(name);
  } catch {
    // The sign for a percentage is part of the name itself.
  }
  return plain.replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase();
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

/** Told how many characters more stay in memory; throws when that is too much. */
export type Keeps = (chars: number) => void;

/** What a text takes besides its characters, about. */
const TEXT_ITSELF = 16;

function charsIn(value: unknown): number {
  if (typeof value === 'string') return value.length + TEXT_ITSELF;
  return typeof value === 'object' && value !== null ? Object.values(value).reduce<number>((sum, inner) => sum + charsIn(inner), TEXT_ITSELF) : 0;
}

export interface ArchiveOptions {
  /** Unpacking for a thread that can be ended. Browsers can do it themselves. */
  readonly inflate?: Inflate | undefined;
  /** A faster way to check what was unpacked than the one here, which runs anywhere. */
  readonly checksum?: Checksum | undefined;
  /** Ends the reading. */
  readonly signal?: AbortSignal | undefined;
  /** Waited for after each piece that is unpacked, so that a page can go on meanwhile. */
  readonly pause?: (() => Promise<void> | undefined) | undefined;
  readonly keeps?: Keeps | undefined;
}

/** Far more archives than there are in each other, or in all, in any real document. One can also hold itself. */
const DEEPEST_ARCHIVE = 10;
const MOST_ARCHIVES = 100_000;

/**
 * Where an archive stands. `all`: how many were opened in the outermost one so far, what is kept in memory of them, and
 * whether something in them wasn't what it was when it was saved.
 */
interface ArchivePlace {
  readonly depth: number;
  readonly all: { opened: number; kept: number; isDamaged: boolean };
}

/** What is in an archive, by the names of the files. Folders are not listed. */
export class Archive {
  private constructor(
    private readonly file: FileParts,
    private readonly entries: ReadonlyMap<string, Entry>,
    private readonly options: ArchiveOptions,
    private readonly stands: ArchivePlace,
  ) {}

  static async open(file: FileParts, options: ArchiveOptions = {}, stands: ArchivePlace = { depth: 0, all: { opened: 0, kept: 0, isDamaged: false } }): Promise<Archive> {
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
      const checksum = view.getUint32(at + 16, true);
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
      const key = keyOf(name);
      // No Office file refers to anything by such a name.
      if (key === '' || key.endsWith('/') || key.split('/').includes('..')) continue;
      entries.set(key, { name, method, at: place, packedBytes, wholeBytes, checksum });
    }
    return new Archive(file, entries, options, stands);
  }

  /** Opens an archive that stands in this one. */
  async inner(bytes: Uint8Array): Promise<Archive> {
    const { depth, all } = this.stands;
    all.opened += 1;
    if (depth >= DEEPEST_ARCHIVE || all.opened > MOST_ARCHIVES) throw new DamagedDocument('Too many documents stand in each other to be real.');
    return Archive.open(partsOf(bytes), this.options, { depth: depth + 1, all });
  }

  /** Whether something that was read to its end isn't what it was when the file was saved. What it says is given all the same. */
  get isDamaged(): boolean {
    return this.stands.all.isDamaged;
  }

  /** Throws once the reading is to end. */
  throwIfAborted(): void {
    this.options.signal?.throwIfAborted();
  }

  /** To be called from time to time, so that everything else can go on meanwhile. */
  async rest(): Promise<void> {
    await this.options.pause?.();
    this.throwIfAborted();
  }

  /** To be told of what was read and stays in memory: itself, or how many characters it takes. */
  keeps(what: unknown): void {
    const { keeps } = this.options;
    if (!keeps) return;
    const chars = typeof what === 'number' ? what : charsIn(what);
    this.stands.all.kept += chars;
    keeps(chars);
  }

  /** Does something of which only the result stays in memory, and nothing when it fails. */
  async keepsOnly<T>(work: () => Promise<T>): Promise<T> {
    const { all } = this.stands;
    const before = all.kept;
    const letGo = (): void => this.keeps(before - all.kept);
    try {
      const result = await work();
      letGo();
      this.keeps(result);
      return result;
    } catch (err) {
      letGo();
      throw err;
    }
  }

  has(name: string): boolean {
    return this.entries.has(keyOf(name));
  }

  names(): readonly string[] {
    return [...this.entries.keys()];
  }

  /** The bytes of one file as they lie in the archive. */
  private async *packed({ at, packedBytes, name }: Entry): AsyncGenerator<Uint8Array> {
    const head = at + LOCAL_BYTES <= this.file.size ? viewOf(await this.file.part(at, at + LOCAL_BYTES)) : undefined;
    if (head?.getUint32(0, true) !== LOCAL) throw new DamagedDocument(`The file is damaged: "${name}" is not where it should be.`);
    let from = at + LOCAL_BYTES + head.getUint16(26, true) + head.getUint16(28, true);
    const end = from + packedBytes;
    if (end > this.file.size) throw new DamagedDocument(`The file is damaged: "${name}" ends too early.`);
    for (; from < end; from += PACKED_PIECE) yield this.file.part(from, Math.min(end, from + PACKED_PIECE));
  }

  /** One file, unpacked piece by piece; nothing when it is not there. */
  private async *unpacked(name: string): AsyncGenerator<Uint8Array> {
    const entry = this.entries.get(keyOf(name));
    if (!entry) return;
    if (entry.method !== 0 && entry.method !== DEFLATED) throw new DamagedDocument(`"${entry.name}" in the file is packed in a way that is not read here.`);
    const { inflate = inflated, checksum = checksumOf, signal } = this.options;
    const packed = this.packed(entry);
    let [length, sum] = [0, 0];
    try {
      for await (const piece of entry.method === DEFLATED ? inflate(packed) : packed) {
        length += piece.length;
        sum = checksum(piece, sum);
        await this.rest();
        yield piece;
      }
      const isAsSaved = (said: number, is: number): boolean => said === 0 || said === is;
      if (!isAsSaved(entry.wholeBytes, length) || !isAsSaved(entry.checksum, sum)) this.stands.all.isDamaged = true;
    } catch (err) {
      throw err instanceof DamagedDocument || signal?.aborted ? err : new DamagedDocument(`The file is damaged: "${entry.name}" can't be unpacked.`);
    }
  }

  /** The text of one file, piece by piece; none when it is not there. */
  async *pieces(name: string): AsyncGenerator<string> {
    if (!this.has(name)) return;
    const decoder = new TextDecoder();
    for await (const piece of this.unpacked(name)) yield decoder.decode(piece, { stream: true });
    yield decoder.decode();
  }

  /** The beginning of one file, by which its kind can be told; empty when it is not there. */
  async head(name: string): Promise<Uint8Array> {
    for await (const piece of this.unpacked(name)) if (piece.length > 0) return piece;
    return new Uint8Array();
  }

  /** The whole of one file; empty when it is not there. */
  async bytes(name: string): Promise<Uint8Array> {
    const pieces: Uint8Array[] = [];
    let length = 0;
    for await (const piece of this.unpacked(name)) {
      // Two of them take as much as a character.
      this.keeps(piece.length / 2);
      pieces.push(piece);
      length += piece.length;
    }
    const bytes = new Uint8Array(length);
    let at = 0;
    for (const piece of pieces) {
      bytes.set(piece, at);
      at += piece.length;
    }
    return bytes;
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
 * The elements with this name in the text of an XML file, each whole, in the order they stand there. None can be inside
 * another, and what is inside one is not looked at. They can have any prefix, which is then left out inside as well. After
 * the end of the element named `within` comes only the first one that is named `after`. For a million rows this is many
 * times faster than to read every tag.
 */
export async function* elementsOf(pieces: AsyncIterable<string>, name: string, within?: string, after?: string): AsyncGenerator<readonly string[]> {
  const openingOf = (which: string): RegExp => new RegExp(`<((?:[\\w.-]+:)?${which})(?=[\\s/>])`, 'g');
  const ending = within === undefined ? undefined : new RegExp(`</(?:[\\w.-]+:)?${within}>`);
  let isOver = false;
  let isDone = false;
  let opening = openingOf(name);
  const tooLong = (): Error => new DamagedDocument('The file is refused: one row or text in it is too long to be real.');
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
    // Only at the end of a file can be told whether it is what it was when it was saved.
    if (isDone) {
      if (without > LONGEST_PART) return;
      continue;
    }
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
    const endAt = !isOver && ending !== undefined && rest.includes(`${within}>`) ? rest.search(ending) : -1;
    let at = 0;
    for (;;) {
      opening.lastIndex = at;
      const match = opening.exec(rest);
      if (!isOver && endAt >= 0 && (!match || match.index > endAt)) {
        isOver = true;
        isDone = after === undefined;
        if (after === undefined) break;
        at = endAt;
        opening = openingOf(after);
        continue;
      }
      if (!match) {
        // A tag can have begun, as long as its name goes on.
        const last = rest.lastIndexOf('<');
        at = last < at || rest.length - last > LONGEST_NAME || /[\s/>]/.test(rest.slice(last + 2)) ? rest.length : last;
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
      const prefix = /^<([\w.-]+):/.exec(element)?.[1];
      found.push(prefix === undefined ? element : element.replaceAll(`<${prefix}:`, '<').replaceAll(`</${prefix}:`, '</'));
      at = end;
      isDone = isOver;
      if (isDone) break;
    }
    rest = rest.slice(at);
    length = rest.length;
    if (length > LONGEST_PART) throw tooLong();
    // The end can have begun already.
    seam = awaited === '' ? '' : rest.slice(Math.max(1, rest.length - awaited.length + 1));
    if (found.length > 0) {
      without = 0;
      yield found;
    } else if (without > LONGEST_PART) {
      if (!isOver) throw holdsNothing();
      return;
    }
    if (isDone) rest = '';
  }
}
