/** What no text holds: it tells other files apart. */
const NOT_TEXT = /[\0-\x08\x0e-\x1a\x1c-\x1f]/;

/** The text in a file, or `undefined` when it holds something else. */
export function fileText(bytes: Uint8Array): string | undefined {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes('\0') ? undefined : text;
  } catch {
    // Older Windows programs write one byte for each letter.
    const text = new TextDecoder('windows-1252').decode(bytes);
    return NOT_TEXT.test(text) ? undefined : text;
  }
}
