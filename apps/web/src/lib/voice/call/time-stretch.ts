/**
 * Plays speech faster or slower without making the voice higher or lower: short pieces of it are laid closer together or
 * further apart, each where it fits best to the one before.
 */

/** A piece is so long, two of the longest waves of a voice. */
const PIECE_MS = 24;
/** So far around its place it is looked for where a piece fits best. */
const AROUND_MS = 8;
const COARSE = 4;

/** How alike two pieces are, whatever their loudness. */
function likeness(a: Float32Array, b: Float32Array, bFrom: number, step: number): number {
  let [product, power] = [0, 1e-9];
  for (let i = 0; i < a.length; i += step) {
    const other = b[bFrom + i]!;
    product += a[i]! * other;
    power += other * other;
  }
  return product / Math.sqrt(power);
}

export class Stretch {
  private readonly half: number;
  private readonly around: number;
  /** What came and is still needed. */
  private sound = new Float32Array(0);
  /** Where in it the next piece would stand. */
  private at = 0;
  /** What came after the last piece, which the next one is laid over. */
  private tail: Float32Array | undefined;

  /** @param speed 2 is twice as fast */
  constructor(rate: number, private readonly speed: number) {
    this.half = Math.round((rate * PIECE_MS) / 2000);
    this.around = Math.round((rate * AROUND_MS) / 1000);
  }

  private bestPlace(tail: Float32Array): number {
    const ideal = Math.round(this.at);
    const from = Math.max(0, ideal - this.around);
    let best = ideal;
    let most = -Infinity;
    const look = (first: number, last: number, step: number, every: number): void => {
      for (let place = first; place <= last; place += step) {
        const alike = likeness(tail, this.sound, place, every);
        if (alike > most) [most, best] = [alike, place];
      }
    };
    look(from, ideal + this.around, COARSE, COARSE);
    most = -Infinity;
    look(Math.max(from, best - COARSE), best + COARSE, 1, 1);
    return best;
  }

  push(more: Float32Array): Float32Array {
    const all = new Float32Array(this.sound.length + more.length);
    all.set(this.sound);
    all.set(more, this.sound.length);
    this.sound = all;
    const { half } = this;
    const pieces: Float32Array[] = [];
    while (Math.round(this.at) + this.around + COARSE + 2 * half <= this.sound.length) {
      const place = this.tail ? this.bestPlace(this.tail) : Math.round(this.at);
      const piece = this.sound.slice(place, place + half);
      if (this.tail) for (let i = 0; i < half; i += 1) piece[i] = piece[i]! * (i / half) + this.tail[i]! * (1 - i / half);
      pieces.push(piece);
      this.tail = this.sound.slice(place + half, place + 2 * half);
      this.at += half * this.speed;
    }
    const done = Math.max(0, Math.floor(this.at) - this.around);
    this.sound = this.sound.slice(done);
    this.at -= done;
    return joined(pieces);
  }

  /** The rest, when nothing more comes. */
  end(): Float32Array {
    const rest = this.push(new Float32Array(2 * this.half + this.around + COARSE));
    this.tail = undefined;
    return rest;
  }
}

export function joined(pieces: readonly Float32Array[]): Float32Array<ArrayBuffer> {
  const all = new Float32Array(pieces.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const piece of pieces) {
    all.set(piece, at);
    at += piece.length;
  }
  return all;
}
