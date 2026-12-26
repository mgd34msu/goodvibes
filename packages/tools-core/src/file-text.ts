import { isUtf8 } from 'node:buffer';

/**
 * Text of a file and back again without changing any byte that wasn't edited.
 *
 * `utf8-mixed` is UTF-8 with bytes in it that are none: each of them stands in the text as one lone surrogate
 * (U+DC80 to U+DCFF), which no real text contains, and becomes the same byte again.
 */
export type FileEncoding = 'utf8' | 'utf8-mixed' | 'utf16le' | 'utf16be' | 'latin1' | 'windows-1252';

export interface FileText {
  readonly text: string;
  readonly encoding: FileEncoding;
}

const ENCODING_NAMES: Readonly<Record<FileEncoding, string>> = {
  utf8: 'UTF-8',
  'utf8-mixed': 'UTF-8',
  utf16le: 'UTF-16',
  utf16be: 'UTF-16',
  latin1: 'Latin-1',
  'windows-1252': 'Windows-1252',
};

/** What Windows-1252 has at 0x80 to 0x9F. Its five free places stand for themselves. */
const WINDOWS_1252 = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ';
const ODD_BYTE = /(?<![\ud800-\udbff])[\udc80-\udcff]/g;

/** Length of the UTF-8 character of more than one byte at `at`, or 0 when there is none. */
function multiByteLength(bytes: Uint8Array, at: number): number {
  const lead = bytes[at] ?? 0;
  const length = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
  if (length === 0 || at + length > bytes.length) return 0;
  const second = bytes[at + 1] ?? 0;
  const from = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80;
  const to = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf;
  if (second < from || second > to) return 0;
  for (let i = 2; i < length; i += 1) if (((bytes[at + i] ?? 0) & 0xc0) !== 0x80) return 0;
  return length;
}

export function decodeFileText(content: Uint8Array): FileText {
  const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  if (isUtf8(bytes)) return { text: bytes.toString('utf8'), encoding: 'utf8' };
  if (bytes.length % 2 === 0 && bytes[0] === 0xff && bytes[1] === 0xfe) return { text: bytes.toString('utf16le'), encoding: 'utf16le' };
  if (bytes.length % 2 === 0 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: Buffer.from(bytes).swap16().toString('utf16le'), encoding: 'utf16be' };
  }
  const oddBytes: number[] = [];
  let hasUtf8 = false;
  let hasWindowsBytes = false;
  for (let i = 0; i < bytes.length;) {
    const byte = bytes[i] ?? 0;
    const length = byte < 0x80 ? 1 : multiByteLength(bytes, i);
    if (length > 1) hasUtf8 = true;
    if (length === 0) {
      oddBytes.push(i);
      if (byte < 0xa0) hasWindowsBytes = true;
    }
    i += length || 1;
  }
  if (hasUtf8) {
    const parts: string[] = [];
    let from = 0;
    for (const at of oddBytes) {
      parts.push(bytes.toString('utf8', from, at), String.fromCharCode(0xdc00 + (bytes[at] ?? 0)));
      from = at + 1;
    }
    parts.push(bytes.toString('utf8', from));
    return { text: parts.join(''), encoding: 'utf8-mixed' };
  }
  const text = bytes.toString('latin1');
  if (!hasWindowsBytes) return { text, encoding: 'latin1' };
  return { text: text.replace(/[\x80-\x9f]/g, (c) => WINDOWS_1252[c.charCodeAt(0) - 0x80] ?? c), encoding: 'windows-1252' };
}

/** The text in the encoding of its file, or the characters that encoding doesn't have. */
export function encodeFileText(
  text: string,
  encoding: FileEncoding,
): { readonly ok: true; readonly bytes: Buffer<ArrayBuffer> } | { readonly ok: false; readonly missing: readonly string[] } {
  if (encoding === 'utf8') return { ok: true, bytes: Buffer.from(text, 'utf8') };
  if (encoding === 'utf8-mixed') {
    const parts: Buffer[] = [];
    let from = 0;
    for (const odd of text.matchAll(ODD_BYTE)) {
      parts.push(Buffer.from(text.slice(from, odd.index), 'utf8'), Buffer.from([odd[0].charCodeAt(0) - 0xdc00]));
      from = odd.index + 1;
    }
    parts.push(Buffer.from(text.slice(from), 'utf8'));
    return { ok: true, bytes: Buffer.concat(parts) };
  }
  if (encoding === 'utf16le' || encoding === 'utf16be') {
    const bytes = Buffer.from(text.startsWith('\ufeff') ? text : `\ufeff${text}`, 'utf16le');
    if (encoding === 'utf16be') bytes.swap16();
    return { ok: true, bytes };
  }
  const missing = new Set<string>();
  const oneByteEach = text.replace(/[^\x00-\x7f\xa0-\xff]/gu, (c) => {
    const at = encoding === 'windows-1252' ? WINDOWS_1252.indexOf(c) : c <= '\x9f' ? c.charCodeAt(0) - 0x80 : -1;
    if (at < 0) missing.add(c);
    return at < 0 ? '' : String.fromCharCode(0x80 + at);
  });
  if (missing.size > 0) return { ok: false, missing: [...missing] };
  return { ok: true, bytes: Buffer.from(oneByteEach, 'latin1') };
}

/** How many bytes a text from a file has in it, when it is not cut within a character. UTF-16 counts as UTF-8. */
export function sizeInFile(text: string, encoding: FileEncoding): number {
  if (encoding === 'latin1' || encoding === 'windows-1252') return text.length;
  const size = Buffer.byteLength(text);
  return encoding === 'utf8-mixed' ? size - 2 * (text.match(ODD_BYTE)?.length ?? 0) : size;
}

export const encodingName = (encoding: FileEncoding): string => ENCODING_NAMES[encoding];

/** The text to show, with the usual sign for bytes that are no text. */
export function shownFileText(text: string): string {
  return text.replace(ODD_BYTE, '\ufffd');
}

const readable = ({ text, encoding }: FileText): string => (encoding === 'utf8-mixed' ? shownFileText(text) : text);

/** Text of a file for reading only. */
export const readableFileText = (content: Uint8Array): string => readable(decodeFileText(content));

/** No text has these, apart from the zero byte: some hold that one between their entries. */
const CONTROLS = /[\x01-\x08\x0e-\x1a\x1c-\x1f]/;

/** The same, or `undefined` for a program, an archive and the like, which would only be noise. */
export function textToShow(content: Uint8Array): string | undefined {
  const found = decodeFileText(content);
  const isOneOfText = found.encoding === 'utf8' || found.encoding === 'utf16le' || found.encoding === 'utf16be';
  return isOneOfText || !found.text.includes('\0') || !CONTROLS.test(found.text) ? readable(found) : undefined;
}
