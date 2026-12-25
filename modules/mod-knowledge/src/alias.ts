/** What makes two names the same: the letters and digits of any language with their accents, not capitals, space or symbols. */
export function normalizeAlias(value: string): string {
  return value.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}
