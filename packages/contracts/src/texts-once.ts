import type { TextMark } from './index.ts';

/** Tells a text from others of the same length (cyrb53, which fits into a number). It protects against nothing. */
function sumOf(text: string): number {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    a = Math.imul(a ^ unit, 2_654_435_761);
    b = Math.imul(b ^ unit, 1_597_334_677);
  }
  const high = Math.imul(b ^ (b >>> 16), 2_246_822_507) ^ Math.imul(a ^ (a >>> 13), 3_266_489_909);
  const low = Math.imul(a ^ (a >>> 16), 2_246_822_507) ^ Math.imul(b ^ (b >>> 13), 3_266_489_909);
  return 2 ** 32 * (high & 0x1fffff) + (low >>> 0);
}

/** What stands for a text that its reader has already. */
export const markOfText = (text: string): TextMark => ({ length: text.length, sum: sumOf(text) });

export const isMarkedText = (text: string, { length, sum }: TextMark): boolean => text.length === length && sumOf(text) === sum;
