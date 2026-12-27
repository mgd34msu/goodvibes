/** Undoes the compression of the format of xz, which TIFFs name LZMA. */
import { UnreadablePicture } from './pixels.ts';

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

const STATES = 12;
const HALF = 1024;
/** What a length has: two choices, then 8 for each place, 8 more for each place, or 256. */
const LENGTHS = { choice: 0, choice2: 1, low: 2, mid: 130, high: 258, size: 514 } as const;
/** Where the chances of everything but the bytes themselves stand. */
const IS_MATCH = 0;
const IS_REPEATED = IS_MATCH + (STATES << 4);
const IS_FIRST = IS_REPEATED + STATES;
const IS_SECOND = IS_FIRST + STATES;
const IS_THIRD = IS_SECOND + STATES;
const IS_LONG = IS_THIRD + STATES;
const SLOTS = IS_LONG + (STATES << 4);
const MIDDLE_BITS = SLOTS + 4 * 64;
const LAST_BITS = MIDDLE_BITS + 128;
const LENGTH = LAST_BITS + 16;
const LENGTH_REPEATED = LENGTH + LENGTHS.size;
const BYTES = LENGTH_REPEATED + LENGTHS.size;

/** Unpacks one stream. What is behind the wanted size is left out. */
class Lzma {
  private range = 0;
  private code = 0;
  private chances = new Uint16Array(0);
  private state = 0;
  private distances: [number, number, number, number] = [0, 0, 0, 0];
  private lc = 0;
  private lpMask = 0;
  private pbMask = 0;
  /** What was unpacked before it is not gone back to. */
  private begin = 0;
  written = 0;

  constructor(private readonly bytes: Uint8Array, public at: number, private readonly out: Uint8Array) {}

  private byte(): number {
    const byte = this.bytes[this.at];
    if (byte === undefined) throw damaged();
    this.at += 1;
    return byte;
  }

  private bit(at: number): 0 | 1 {
    const { chances } = this;
    const chance = chances[at]!;
    const bound = (this.range >>> 11) * chance;
    let bit: 0 | 1 = 0;
    if (this.code < bound) {
      this.range = bound;
      chances[at] = chance + ((2048 - chance) >> 5);
    } else {
      this.range -= bound;
      this.code -= bound;
      chances[at] = chance - (chance >> 5);
      bit = 1;
    }
    if (this.range < 0x100_0000) {
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | (this.bytes[this.at] ?? 0)) >>> 0;
      this.at += 1;
    }
    return bit;
  }

  private tree(at: number, bits: number): number {
    let node = 1;
    for (let i = 0; i < bits; i += 1) node = node << 1 | this.bit(at + node);
    return node - (1 << bits);
  }

  /** The same with the lowest bit first. */
  private turnedTree(at: number, bits: number): number {
    let node = 1;
    let number = 0;
    for (let i = 0; i < bits; i += 1) {
      const bit = this.bit(at + node);
      node = node << 1 | bit;
      number |= bit << i;
    }
    return number;
  }

  private evenBits(count: number): number {
    let number = 0;
    for (let i = 0; i < count; i += 1) {
      this.range >>>= 1;
      const bit = this.code >= this.range ? 1 : 0;
      if (bit === 1) this.code -= this.range;
      number = number << 1 | bit;
      if (this.range < 0x100_0000) {
        this.range = (this.range << 8) >>> 0;
        this.code = ((this.code << 8) | (this.bytes[this.at] ?? 0)) >>> 0;
        this.at += 1;
      }
    }
    return number;
  }

  private length(at: number, place: number): number {
    if (this.bit(at + LENGTHS.choice) === 0) return 2 + this.tree(at + LENGTHS.low + place * 8, 3);
    if (this.bit(at + LENGTHS.choice2) === 0) return 10 + this.tree(at + LENGTHS.mid + place * 8, 3);
    return 18 + this.tree(at + LENGTHS.high, 8);
  }

  private distance(length: number): number {
    const slot = this.tree(SLOTS + Math.min(length - 2, 3) * 64, 6);
    if (slot < 4) return slot;
    const bits = (slot >> 1) - 1;
    const base = (2 | (slot & 1)) * 2 ** bits;
    if (slot < 14) return base + this.turnedTree(MIDDLE_BITS + base - slot, bits);
    return base + this.evenBits(bits - 4) * 16 + this.turnedTree(LAST_BITS, 4);
  }

  private resetState(): void {
    this.chances.fill(HALF);
    this.state = 0;
    this.distances = [0, 0, 0, 0];
  }

  private setProperties(properties: number): void {
    const [lc, lp, pb] = [properties % 9, Math.floor(properties / 9) % 5, Math.floor(properties / 45)];
    if (properties >= 225 || lc + lp > 4) throw damaged();
    this.lc = lc;
    this.lpMask = (1 << lp) - 1;
    this.pbMask = (1 << pb) - 1;
    this.chances = new Uint16Array(BYTES + (0x300 << (lc + lp)));
  }

  /** The parts of a block, up to its end or until there is enough. */
  readBlock(): void {
    const { bytes, out } = this;
    for (let control = this.byte(); control !== 0; control = this.byte()) {
      const isPacked = control >= 0x80;
      const way = isPacked ? (control >> 5) & 3 : 0;
      if (control > 2 && !isPacked) throw damaged();
      if (control === 1 || way === 3) this.begin = this.written;
      const size = ((isPacked ? control & 0x1f : 0) << 16 | this.byte() << 8 | this.byte()) + 1;
      if (!isPacked) {
        if (this.at + size > bytes.length) throw damaged();
        const taken = Math.min(size, out.length - this.written);
        out.set(bytes.subarray(this.at, this.at + taken), this.written);
        this.written += taken;
        this.at += size;
      } else {
        const packed = (this.byte() << 8 | this.byte()) + 1;
        if (way >= 2) this.setProperties(this.byte());
        if (this.chances.length === 0) throw damaged();
        if (way >= 1) this.resetState();
        const end = this.at + packed;
        if (end > bytes.length) throw damaged();
        this.byte();
        this.range = 0xffff_ffff;
        this.code = (this.byte() * 2 ** 24 + (this.byte() << 16 | this.byte() << 8 | this.byte()));
        this.unpack(Math.min(this.written + size, out.length));
        if (this.written < out.length && this.at !== end) throw damaged();
        this.at = end;
      }
      if (this.written === out.length) return;
    }
  }

  private unpack(end: number): void {
    const { out, begin, lc, lpMask, pbMask } = this;
    let { written, state } = this;
    while (written < end) {
      const place = (written - begin) & pbMask;
      if (this.bit(IS_MATCH + (state << 4) + place) === 0) {
        const before = written > begin ? out[written - 1]! : 0;
        const at = BYTES + 0x300 * ((((written - begin) & lpMask) << lc) + (before >> (8 - lc)));
        let node = 1;
        if (state >= 7) {
          // What stands where the last copy would go on is no more likely than others, but its first bits are.
          let known = out[written - this.distances[0] - 1]! << 1;
          for (let isKnown = true; node < 0x100 && isKnown; known <<= 1) {
            const expected = (known >> 8) & 1;
            const bit = this.bit(at + ((1 + expected) << 8) + node);
            node = node << 1 | bit;
            isKnown = bit === expected;
          }
        }
        while (node < 0x100) node = node << 1 | this.bit(at + node);
        out[written] = node;
        written += 1;
        state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
        continue;
      }
      let length = 0;
      const { distances } = this;
      if (this.bit(IS_REPEATED + state) === 0) {
        length = this.length(LENGTH, place);
        this.distances = [this.distance(length), distances[0], distances[1], distances[2]];
        state = state < 7 ? 7 : 10;
      } else if (this.bit(IS_FIRST + state) === 0) {
        if (this.bit(IS_LONG + (state << 4) + place) === 0) length = 1;
        else length = this.length(LENGTH_REPEATED, place);
        state = state < 7 ? (length === 1 ? 9 : 8) : 11;
      } else {
        if (this.bit(IS_SECOND + state) === 0) this.distances = [distances[1], distances[0], distances[2], distances[3]];
        else if (this.bit(IS_THIRD + state) === 0) this.distances = [distances[2], distances[0], distances[1], distances[3]];
        else this.distances = [distances[3], distances[0], distances[1], distances[2]];
        length = this.length(LENGTH_REPEATED, place);
        state = state < 7 ? 8 : 11;
      }
      let from = written - this.distances[0] - 1;
      if (from < begin) throw damaged();
      // It can go on behind what is wanted.
      for (const stop = Math.min(written + length, end); written < stop; written += 1, from += 1) out[written] = out[from]!;
    }
    this.written = written;
    this.state = state;
  }

  /** A number with seven bits in each byte. */
  number(): number {
    let number = 0;
    for (let shift = 0; shift < 63; shift += 7) {
      const byte = this.byte();
      number += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return number;
    }
    throw damaged();
  }
}

const HEAD = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0];
const DIFFERENCES = 3;
const LZMA2 = 0x21;
/** How many bytes stand behind a block to check it. */
const CHECKS = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64];

/** The first `length` bytes of what is packed, or as many as there are. */
export function unxz(bytes: Uint8Array, length: number): Uint8Array {
  if (HEAD.some((byte, i) => bytes[i] !== byte)) throw damaged();
  const check = CHECKS[(bytes[7] ?? 0) & 15]!;
  const out = new Uint8Array(length);
  const lzma = new Lzma(bytes, 12, out);
  while (lzma.written < length && (bytes[lzma.at] ?? 0) !== 0) {
    const start = lzma.at;
    const headEnd = start + (bytes[start]! + 1) * 4;
    const flags = bytes[start + 1] ?? 0;
    lzma.at += 2;
    if ((flags & 0x40) !== 0) lzma.number();
    if ((flags & 0x80) !== 0) lzma.number();
    let distance = 0;
    for (let i = 0; i <= (flags & 3); i += 1) {
      const filter = lzma.number();
      const size = lzma.number();
      if (filter === DIFFERENCES && size === 1) distance = (bytes[lzma.at] ?? 0) + 1;
      else if (filter !== LZMA2 || i !== (flags & 3)) throw damaged();
      lzma.at += size;
    }
    lzma.at = headEnd;
    const from = lzma.written;
    lzma.readBlock();
    if (distance > 0) for (let i = from + distance; i < lzma.written; i += 1) out[i] = out[i]! + out[i - distance]!;
    lzma.at += (4 - (lzma.at - headEnd) % 4) % 4 + check;
  }
  return out.subarray(0, lzma.written);
}
