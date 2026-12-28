/** Reads the pixels of a JPEG bit by bit, for the kinds the library doesn't read. */
import { UnreadablePicture } from './pixels.ts';

const damaged = (): UnreadablePicture => new UnreadablePicture('It is damaged.');

/** Codes of up to 16 bits: for each value of the next 16 bits how long the code is, and what it stands for. */
export function codesOf(lengths: Uint8Array, values: Uint8Array): Uint16Array {
  const codes = new Uint16Array(0x1_0000);
  let from = 0;
  let next = 0;
  lengths.forEach((count, i) => {
    for (let n = 0; n < count; n += 1) {
      const to = from + (0x8000 >> i);
      codes.fill((i + 1) << 8 | (values[next] ?? 0), from, to);
      from = to;
      next += 1;
    }
  });
  return codes;
}

/** Where the next part begins that can be read on its own. */
export function nextRestart(bytes: Uint8Array, at: number): number {
  let from = bytes.indexOf(0xff, at);
  while (from !== -1 && (bytes[from + 1] === 0 || bytes[from + 1] === 0xff)) from = bytes.indexOf(0xff, from + 1);
  if (from === -1 || ((bytes[from + 1] ?? 0) & 0xf8) !== 0xd0) throw damaged();
  return from + 2;
}

export class JpegBits {
  private held = 0;
  private heldBits = 0;
  /** Bits that were made up after the end, of which none may be used. */
  private madeUp = 0;

  constructor(private readonly bytes: Uint8Array, private at: number) {}

  private next(count: number): number {
    while (this.heldBits < count) {
      const byte = this.bytes[this.at] ?? 0xff;
      if (byte === 0xff && this.bytes[this.at + 1] !== 0) {
        this.held <<= 8;
        this.madeUp += 8;
      } else {
        this.held = this.held << 8 | byte;
        this.at += byte === 0xff ? 2 : 1;
      }
      this.heldBits += 8;
    }
    return (this.held >>> (this.heldBits - count)) & ((1 << count) - 1);
  }

  private skip(count: number): void {
    this.heldBits -= count;
    if (this.heldBits < this.madeUp) throw damaged();
  }

  take(count: number): number {
    if (count === 0) return 0;
    const bits = this.next(count);
    this.skip(count);
    return bits;
  }

  /** What the next code stands for. */
  decode(codes: Uint16Array): number {
    const code = codes[this.next(16)]!;
    if (code === 0) throw damaged();
    this.skip(code >> 8);
    return code & 0xff;
  }

  /** A number that takes so many bits. One below zero is stored without its sign, with every bit the other way round. */
  signed(size: number): number {
    if (size === 0) return 0;
    const number = this.take(size);
    return number < 1 << (size - 1) ? number - (1 << size) + 1 : number;
  }

  /** Goes on after the marker between two parts that can be read on their own. */
  restart(): void {
    while (this.bytes[this.at] === 0xff && this.bytes[this.at + 1] === 0xff) this.at += 1;
    if (this.bytes[this.at] !== 0xff || ((this.bytes[this.at + 1] ?? 0) & 0xf8) !== 0xd0) throw damaged();
    this.at += 2;
    this.held = 0;
    this.heldBits = 0;
    this.madeUp = 0;
  }
}
