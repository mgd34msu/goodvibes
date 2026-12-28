/** Reads bits in arithmetic coding, as JPEG and JBIG have it: how much of a byte a bit takes goes by how often it was as expected. */

/** For each state how likely the less likely bit is, and the state after it and after the other one. A fourth 1 turns round which is the likely one. */
const STATES: readonly (readonly [number, number, number, 0 | 1])[] = [
  [0x5a1d, 1, 1, 1], [0x2586, 14, 2, 0], [0x1114, 16, 3, 0], [0x080b, 18, 4, 0], [0x03d8, 20, 5, 0], [0x01da, 23, 6, 0], [0x00e5, 25, 7, 0], [0x006f, 28, 8, 0],
  [0x0036, 30, 9, 0], [0x001a, 33, 10, 0], [0x000d, 35, 11, 0], [0x0006, 9, 12, 0], [0x0003, 10, 13, 0], [0x0001, 12, 13, 0], [0x5a7f, 15, 15, 1], [0x3f25, 36, 16, 0],
  [0x2cf2, 38, 17, 0], [0x207c, 39, 18, 0], [0x17b9, 40, 19, 0], [0x1182, 42, 20, 0], [0x0cef, 43, 21, 0], [0x09a1, 45, 22, 0], [0x072f, 46, 23, 0], [0x055c, 48, 24, 0],
  [0x0406, 49, 25, 0], [0x0303, 51, 26, 0], [0x0240, 52, 27, 0], [0x01b1, 54, 28, 0], [0x0144, 56, 29, 0], [0x00f5, 57, 30, 0], [0x00b7, 59, 31, 0], [0x008a, 60, 32, 0],
  [0x0068, 62, 33, 0], [0x004e, 63, 34, 0], [0x003b, 32, 35, 0], [0x002c, 33, 9, 0], [0x5ae1, 37, 37, 1], [0x484c, 64, 38, 0], [0x3a0d, 65, 39, 0], [0x2ef1, 67, 40, 0],
  [0x261f, 68, 41, 0], [0x1f33, 69, 42, 0], [0x19a8, 70, 43, 0], [0x1518, 72, 44, 0], [0x1177, 73, 45, 0], [0x0e74, 74, 46, 0], [0x0bfb, 75, 47, 0], [0x09f8, 77, 48, 0],
  [0x0861, 78, 49, 0], [0x0706, 79, 50, 0], [0x05cd, 48, 51, 0], [0x04de, 50, 52, 0], [0x040f, 50, 53, 0], [0x0363, 51, 54, 0], [0x02d4, 52, 55, 0], [0x025c, 53, 56, 0],
  [0x01f8, 54, 57, 0], [0x01a4, 55, 58, 0], [0x0160, 56, 59, 0], [0x0125, 57, 60, 0], [0x00f6, 58, 61, 0], [0x00cb, 59, 62, 0], [0x00ab, 61, 63, 0], [0x008f, 61, 32, 0],
  [0x5b12, 65, 65, 1], [0x4d04, 80, 66, 0], [0x412c, 81, 67, 0], [0x37d8, 82, 68, 0], [0x2fe8, 83, 69, 0], [0x293c, 84, 70, 0], [0x2379, 86, 71, 0], [0x1edf, 87, 72, 0],
  [0x1aa9, 87, 73, 0], [0x174e, 72, 74, 0], [0x1424, 72, 75, 0], [0x119c, 74, 76, 0], [0x0f6b, 74, 77, 0], [0x0d51, 75, 78, 0], [0x0bb6, 77, 79, 0], [0x0a40, 77, 48, 0],
  [0x5832, 80, 81, 1], [0x4d1c, 88, 82, 0], [0x438e, 89, 83, 0], [0x3bdd, 90, 84, 0], [0x34ee, 91, 85, 0], [0x2eae, 92, 86, 0], [0x299a, 93, 87, 0], [0x2516, 86, 71, 0],
  [0x5570, 88, 89, 1], [0x4ca9, 95, 90, 0], [0x44d9, 96, 91, 0], [0x3e22, 97, 92, 0], [0x3824, 99, 93, 0], [0x32b4, 99, 94, 0], [0x2e17, 93, 86, 0], [0x56a8, 95, 96, 1],
  [0x4f46, 101, 97, 0], [0x47e5, 102, 98, 0], [0x41cf, 103, 99, 0], [0x3c3d, 104, 100, 0], [0x375e, 99, 93, 0], [0x5231, 105, 102, 0], [0x4c0f, 106, 103, 0], [0x4639, 107, 104, 0],
  [0x415e, 103, 99, 0], [0x5627, 105, 106, 1], [0x50e7, 108, 107, 0], [0x4b85, 109, 103, 0], [0x5597, 110, 109, 0], [0x504f, 111, 107, 0], [0x5a10, 110, 111, 1], [0x5522, 112, 109, 0],
  [0x59eb, 112, 111, 1],
  // Stays as it is, for bits of which either is as likely as the other.
  [0x5a1d, 113, 113, 0],
];
export const EVEN_STATE = 113;

/** A context holds the number of its state, and 128 more when 1 is the likely bit. These have the next one for both. */
const CHANCES = Uint16Array.from({ length: 256 }, (_, state) => STATES[state & 127]?.[0] ?? 0);
const AFTER_UNLIKELY = Uint8Array.from({ length: 256 }, (_, state) => {
  const [, next = 0, , isTurned = 0] = STATES[state & 127] ?? [];
  return (state & 128) ^ (isTurned << 7) | next;
});
const AFTER_LIKELY = Uint8Array.from({ length: 256 }, (_, state) => (state & 128) | (STATES[state & 127]?.[2] ?? 0));

export class ArithmeticBits {
  private range = 0;
  private code = 0;
  private bitsLeft = -16;

  /** `at` is where the next byte stands. After a marker, and behind the end, there are only zeros. */
  constructor(private readonly bytes: Uint8Array, public at: number) {}

  /** The next bit, in the context that stands at a place. */
  bit(contexts: Uint8Array, place: number): number {
    while (this.range < 0x8000) {
      this.bitsLeft -= 1;
      if (this.bitsLeft < 0) {
        this.code = this.code << 8 | this.nextByte();
        this.bitsLeft += 8;
        if (this.bitsLeft < 0) {
          this.bitsLeft += 1;
          // The first two bytes are there.
          if (this.bitsLeft === 0) this.range = 0x8000;
        }
      }
      this.range <<= 1;
    }
    const state = contexts[place]!;
    const chance = CHANCES[state]!;
    this.range -= chance;
    const bound = this.range << this.bitsLeft;
    let isLikely = true;
    if (this.code >= bound) {
      this.code -= bound;
      isLikely = this.range < chance;
      this.range = chance;
    } else {
      if (this.range >= 0x8000) return state >> 7;
      isLikely = this.range >= chance;
    }
    contexts[place] = isLikely ? AFTER_LIKELY[state]! : AFTER_UNLIKELY[state]!;
    return isLikely ? state >> 7 : 1 - (state >> 7);
  }

  private nextByte(): number {
    const byte = this.bytes[this.at];
    if (byte === undefined) return 0;
    if (byte !== 0xff) {
      this.at += 1;
      return byte;
    }
    if (this.bytes[this.at + 1] !== 0) return 0;
    this.at += 2;
    return byte;
  }

  /** Begins anew at a place. */
  restart(at: number): void {
    this.at = at;
    this.range = 0;
    this.code = 0;
    this.bitsLeft = -16;
  }
}
