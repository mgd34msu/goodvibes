/** What no text holds: it tells other files apart. */
const NOT_TEXT = /[\0-\x08\x0e-\x1a\x1c-\x1f]/;

function decoderFor(charset: string | undefined): TextDecoder | undefined {
  try {
    return charset === undefined ? undefined : new TextDecoder(charset);
  } catch {
    return undefined;
  }
}

/** The text in a file, or `undefined` when it holds something else. `type` is the content type it came with, if any. */
export function fileText(bytes: Uint8Array, type = ''): string | undefined {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes('\0') ? undefined : text;
  } catch {
    // Older Windows programs write one byte for each letter.
    const decoder = decoderFor(/;\s*charset="?([^";\s]+)/i.exec(type)?.[1]) ?? new TextDecoder('windows-1252');
    const text = decoder.decode(bytes);
    return NOT_TEXT.test(text) ? undefined : text;
  }
}

/** The kinds of picture every provider reads, told by how they begin: the type a file is sent with can be wrong. */
export function pictureType(bytes: Uint8Array): string | undefined {
  const holds = (at: number, ...codes: number[]): boolean => codes.every((code, i) => bytes[at + i] === code);
  if (holds(0, 0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (holds(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (holds(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  // RIFF…WEBP
  if (holds(0, 0x52, 0x49, 0x46, 0x46) && holds(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return undefined;
}

export function fileSizeText(bytes: number): string {
  if (bytes < 1_024) return `${bytes} bytes`;
  if (bytes < 1_024 * 1_024) return `${Math.round(bytes / 1_024)} KB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
}
