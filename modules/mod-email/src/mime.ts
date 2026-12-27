import { randomBytes } from 'node:crypto';
import { charactersInSteps, cutAt, firstChars, readCharacters } from '@goodvibes/contracts';
import { doAtOnce, doInSteps } from '@goodvibes/sandbox';
import { readImapLiteralSize } from './imap-protocol.ts';
import { addressOnTheWay } from './mail-address.ts';
import { DEEPEST_PART, type MailPart } from './mail-content.ts';

/**
 * Full MIME, RFC 3501 BODYSTRUCTURE, RFC 2047 header decoding, transfer-encoding decoding,
 * and RFC 5322 message composition.
 */

/** A part of a mail on an IMAP server. */
export interface ImapPart extends MailPart {
  /** The number it is fetched by. */
  readonly section: string;
  readonly encoding: string;
  readonly size: number;
  readonly charset?: string | undefined;
}

export interface MimeAttachmentSpec {
  readonly filename: string;
  readonly contentType: string;
  readonly contentBase64: string;
}

/** What is in a file. It is read bit by bit, so that a large one need not lie in memory. */
export interface FileContent {
  readonly sizeBytes: number;
  /** The bytes from one place up to another, which are never fewer than that. */
  readonly read: (from: number, to: number) => Uint8Array;
}

/** A file that goes out with a mail. */
export interface OutgoingFile extends FileContent {
  readonly filename: string;
  readonly contentType: string;
}

/** A mail as it goes out. Its files are written as text piece by piece only while it is sent, so that it takes no memory of its own. */
export interface ComposedMail {
  readonly messageId: string;
  readonly files: readonly OutgoingFile[];
  /** How large it is on its way, with its files written as text. */
  readonly sizeBytes: number;
  /** All of it, from the start with every call. Each piece begins with a new line. */
  readonly pieces: () => Iterable<string>;
}

type SExpr = string | null | SExpr[];

/**
 * Depth-bounded RFC 3501 S-expression tokenizer/parser for IMAP BODYSTRUCTURE.
 * Never throws on malformed server input.
 */
function parseSExpr(input: string): SExpr | null {
  if (!input) return null;
  const buf = Buffer.from(input, 'utf8');
  let pos = 0;
  const len = buf.length;

  const skipWs = (): void => {
    while (pos < len) {
      const b = buf[pos]!;
      if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const parseNode = (depth: number): SExpr | undefined => {
    if (depth > DEEPEST_PART) return undefined;
    skipWs();
    if (pos >= len) return undefined;
    const b = buf[pos]!;
    if (b === 0x28) { // '('
      pos += 1;
      const list: SExpr[] = [];
      while (pos < len) {
        skipWs();
        if (pos >= len) break;
        if (buf[pos] === 0x29) { // ')'
          pos += 1;
          return list;
        }
        const item = parseNode(depth + 1);
        if (item === undefined) break;
        list.push(item);
      }
      return list;
    }
    if (b === 0x22) { // '"'
      const start = pos + 1;
      for (pos = start; pos < len && buf[pos] !== 0x22;) pos += buf[pos] === 0x5c ? 2 : 1; // '\\'
      const text = buf.toString('utf8', start, pos);
      pos += 1;
      return text.includes('\\') ? text.replace(/\\([^])/g, '$1') : text;
    }
    const literal = readImapLiteralSize(buf, pos);
    if (literal) {
      let start = literal.end;
      if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
      else if (buf[start] === 0x0a) start += 1;
      pos = Math.min(len, start + literal.size);
      return buf.subarray(start, pos).toString('utf8');
    }
    const atomStart = pos;
    while (pos < len) {
      const c = buf[pos]!;
      if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a || c === 0x28 || c === 0x29) break;
      pos += 1;
    }
    if (pos === atomStart) return undefined;
    const atom = buf.subarray(atomStart, pos).toString('utf8');
    return atom.toUpperCase() === 'NIL' ? null : atom;
  };

  try {
    return parseNode(0) ?? null;
  } catch {
    return null;
  }
}

interface ParamPiece {
  readonly at: number;
  readonly text: string;
  readonly isEncoded: boolean;
}

/** A value written as RFC 2231 says: `filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`, or in pieces, `filename*0*=`, `filename*1=`. */
function joinParamPieces(pieces: readonly ParamPiece[]): string {
  let charset = '';
  const bytes = [...pieces].sort((a, b) => a.at - b.at).map(({ text, isEncoded }, i) => {
    if (!isEncoded) return Buffer.from(text, 'utf8');
    const head = i === 0 ? /^([^']*)'[^']*'/.exec(text) : null;
    if (head?.[1]) charset = head[1];
    const value = text.slice(head?.[0].length ?? 0);
    return Buffer.from(value.replace(/%([0-9a-f]{2})/gi, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), 'latin1');
  });
  return readCharacters(Buffer.concat(bytes), charset);
}

function parseParamList(node: SExpr | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(node)) return out;
  const clean = (value: string): string => value.replace(/[\r\n\0\x00-\x1f\x7f]+/g, ' ').trim();
  const pieces = new Map<string, ParamPiece[]>();
  for (let i = 0; i + 1 < node.length; i += 2) {
    const k = node[i];
    const v = node[i + 1];
    if (typeof k !== 'string' || typeof v !== 'string') continue;
    const piece = /^([^*]+)\*(?:(\d{1,4})(\*)?)?$/.exec(k.toLowerCase());
    if (!piece) {
      out[k.toLowerCase()] = clean(decodeRfc2047(v));
      continue;
    }
    const name = piece[1]!;
    const known = pieces.get(name) ?? [];
    known.push({ at: Number(piece[2] ?? 0), text: v, isEncoded: piece[2] === undefined || piece[3] !== undefined });
    pieces.set(name, known);
  }
  for (const [name, list] of pieces) out[name] = clean(joinParamPieces(list));
  return out;
}

function readBodyStructure(node: SExpr | undefined, prefix: string, depth: number): ImapPart | undefined {
  if (!Array.isArray(node) || node.length === 0 || depth > DEEPEST_PART) return undefined;

  // Multipart: starts with one or more nested arrays followed by subtype string
  if (Array.isArray(node[0])) {
    const end = node.findIndex((item) => !Array.isArray(item));
    const kind = node[end];
    const parts = node.slice(0, end === -1 ? node.length : end).flatMap((child, i) => (
      readBodyStructure(child, prefix ? `${prefix}.${i + 1}` : `${i + 1}`, depth + 1) ?? []
    ));
    return { type: `multipart/${typeof kind === 'string' ? kind.toLowerCase() : 'mixed'}`, section: prefix, encoding: '7bit', size: 0, parts };
  }

  // Single-part body: [type, subtype, params, id, desc, encoding, size, ...]
  const type = typeof node[0] === 'string' ? node[0].toLowerCase() : 'application';
  const subtype = typeof node[1] === 'string' ? node[1].toLowerCase() : 'octet-stream';
  const params = parseParamList(node[2]);
  const contentId = typeof node[3] === 'string' ? node[3] : undefined;
  const encoding = typeof node[5] === 'string' ? node[5].toLowerCase() : '7bit';
  const size = typeof node[6] === 'string' ? Number.parseInt(node[6], 10) || 0 : 0;

  // Disposition must explicitly be ("inline"|"attachment" ...) so RFC 3501 language lists like ("en") are never misread.
  // RFC 3501 §7.4.2 extension positions:
  // - text/*:         [7]=lines, [8]=md5, [9]=disposition
  // - message/rfc822: [7]=envelope, [8]=body, [9]=lines, [10]=md5, [11]=disposition
  // - other basic:    [7]=md5, [8]=disposition
  const isEmbeddedMessage = type === 'message' && subtype === 'rfc822';
  let disposition: string | undefined;
  let dispParams: Record<string, string> = {};
  const dispCandidates = isEmbeddedMessage
    ? [node[11], node[10]]
    : type === 'text'
      ? [node[9], node[8]]
      : [node[8], node[9]];
  for (const cand of dispCandidates) {
    if (Array.isArray(cand) && typeof cand[0] === 'string') {
      const dispLower = cand[0].toLowerCase();
      if (dispLower === 'inline' || dispLower === 'attachment') {
        disposition = dispLower;
        dispParams = parseParamList(cand[1]);
        break;
      }
    }
  }

  const rawFilename = dispParams['filename'] ?? params['name'];
  const filename = rawFilename ? sanitizeMimeFilename(rawFilename) : undefined;

  const section = prefix || '1';
  // A mail within the mail is one file when it was attached. Otherwise what is in it belongs to this one; RFC 3501
  // §6.4.5 numbers its parts `<section>.1`, `<section>.2`, and its text, when that is all, `<section>.1`.
  if (isEmbeddedMessage && Array.isArray(node[8]) && disposition !== 'attachment' && !filename) {
    const inner = readBodyStructure(node[8], Array.isArray(node[8][0]) ? section : `${section}.1`, depth + 1);
    return { type: 'message/rfc822', section, encoding, size, parts: inner ? [inner] : [] };
  }

  return {
    type: `${type}/${subtype}`,
    section,
    encoding,
    size,
    ...(disposition === 'attachment' ? { isAttached: true } : {}),
    ...(filename ? { filename } : {}),
    ...(contentId ? { contentId } : {}),
    ...(params['charset'] ? { charset: params['charset'] } : {}),
  };
}

/** The parts of a mail, from the BODYSTRUCTURE of RFC 3501. Undefined when the server answered something else. */
export function parseBodyStructure(raw: string): ImapPart | undefined {
  const start = raw.indexOf('(');
  return start === -1 ? undefined : readBodyStructure(parseSExpr(raw.slice(start)), '', 0);
}

/**
 * Decode RFC 2047 encoded-words (`=?UTF-8?B?...?=` and `=?ISO-8859-1?Q?...?=`). Words that follow each other are read
 * as one, without the space between them: some programs part a letter between two words.
 */
export function decodeRfc2047(headerValue: string): string {
  if (!headerValue.includes('=?')) return headerValue;
  return headerValue.replace(/=\?[^?\s]+\?[bq]\?[^?]*\?=(?:\s*=\?[^?\s]+\?[bq]\?[^?]*\?=)*/gi, (words) => {
    const runs: Array<{ readonly charset: string; readonly bytes: Buffer[] }> = [];
    // A language can stand behind the character set: `=?iso-8859-1*en?…`
    for (const [, charset, enc, payload] of words.matchAll(/=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bq])\?([^?]*)\?=/gi)) {
      const bytes = enc!.toUpperCase() === 'B'
        ? Buffer.from(payload!, 'base64')
        : doAtOnce(readQuotedPrintable(Buffer.from(payload!.replace(/_/g, ' '), 'latin1')));
      const last = runs.at(-1);
      if (last?.charset === charset!.toLowerCase()) last.bytes.push(bytes);
      else runs.push({ charset: charset!.toLowerCase(), bytes: [bytes] });
    }
    return runs.map(({ charset, bytes }) => readCharacters(Buffer.concat(bytes), charset)).join('');
  });
}

const EQUALS_SIGN = 0x3d;
/** So many bytes are gone through at once, which takes less than a millisecond. */
const BYTES_AT_ONCE = 64 * 1024;

/** What a hexadecimal digit stands for, or -1 for any other character. */
function hexDigit(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  const small = byte | 0x20;
  return small >= 0x61 && small <= 0x66 ? small - 0x57 : -1;
}

/** Decodes quoted-printable (RFC 2045), in small steps. */
function* readQuotedPrintable(raw: Uint8Array): Generator<void, Buffer> {
  const bytes = Buffer.allocUnsafe(raw.length);
  // First without the ends of lines that go on in the next, then in place: a letter never takes more bytes than its sign
  let size = 0;
  for (let at = 0; at < raw.length;) {
    for (const end = Math.min(raw.length, at + BYTES_AT_ONCE); at < end; at += 1) {
      const byte = raw[at]!;
      const lineEnd = raw[at + 1] === 0x0d ? at + 2 : at + 1;
      if (byte === EQUALS_SIGN && raw[lineEnd] === 0x0a) at = lineEnd;
      else bytes[size++] = byte;
    }
    yield;
  }
  let written = 0;
  for (let at = 0; at < size;) {
    for (const end = Math.min(size, at + BYTES_AT_ONCE); at < end; at += 1) {
      const isSign = bytes[at] === EQUALS_SIGN && at + 2 < size;
      const high = isSign ? hexDigit(bytes[at + 1]!) : -1;
      const low = isSign ? hexDigit(bytes[at + 2]!) : -1;
      if (high >= 0 && low >= 0) {
        bytes[written++] = high * 16 + low;
        at += 2;
      } else {
        bytes[written++] = bytes[at]!;
      }
    }
    yield;
  }
  return bytes.subarray(0, written);
}

/** Decodes base64 in small steps. What is no sign of it is left out, as the lines are. */
function* readBase64(raw: Buffer): Generator<void, Buffer> {
  const bytes = Buffer.allocUnsafe(Math.ceil((raw.length * 3) / 4));
  let size = 0;
  /** The last signs, which make no whole group yet. */
  let text = '';
  for (let at = 0; at < raw.length; at += BYTES_AT_ONCE) {
    const runs = (text + raw.toString('latin1', at, at + BYTES_AT_ONCE).replace(/[^\w+/=-]+/g, '')).split(/=+/);
    text = runs.pop()!;
    // A mailing list can put its own text behind the end of the first one
    for (const run of runs) size += bytes.write(run, size, 'base64');
    const whole = text.length - (text.length % 4);
    size += bytes.write(text.slice(0, whole), size, 'base64');
    text = text.slice(whole);
    yield;
  }
  size += bytes.write(text, size, 'base64');
  return bytes.subarray(0, size);
}

/** The bytes of a part, from the form it travels in. */
export async function decodeTransferEncoding(raw: Uint8Array, encoding: string): Promise<Buffer> {
  const enc = encoding.trim().toLowerCase();
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (enc === 'base64') return doInSteps(readBase64(bytes));
  return enc === 'quoted-printable' ? doInSteps(readQuotedPrintable(bytes)) : bytes;
}

export async function decodeMimeBody(raw: string | Uint8Array, encoding = '7bit', charset?: string): Promise<string> {
  if (typeof raw === 'string' && !/^\s*(?:base64|quoted-printable)\s*$/i.test(encoding)) return raw;
  return doInSteps(charactersInSteps(await decodeTransferEncoding(typeof raw === 'string' ? Buffer.from(raw) : raw, encoding), charset));
}

const [TAB, LINE_FEED, RETURN, SPACE] = [0x09, 0x0a, 0x0d, 0x20];
const HEX_DIGITS = Buffer.from('0123456789ABCDEF');
/** So much of a text is written at once, which takes about a millisecond. */
const CHARS_AT_ONCE = 64 * 1024;

/**
 * Writes a text as RFC 2045 quoted-printable, with up to 76 characters on a line and in small steps. Each piece begins
 * with a new line.
 */
export function* writeQuotedPrintable(text: string): Generator<void, string[]> {
  const pieces: string[] = [];
  /** The last line of a piece, which goes on in the next one. */
  let begun: Buffer = Buffer.alloc(0);
  for (let at = 0; ;) {
    let end = cutAt(text, at + CHARS_AT_ONCE);
    if (text[end - 1] === '\r' && text[end] === '\n') end += 1;
    const bytes = Buffer.from(text.slice(at, end));
    // A byte takes three characters, and the end of a line that goes on takes three for 25 bytes at least
    const written = Buffer.allocUnsafe(begun.length + bytes.length * 4 + 8);
    let size = begun.copy(written);
    let lineStart = 0;
    const endLine = (goesOn = false): void => {
      if (goesOn) written[size++] = EQUALS_SIGN;
      written[size++] = RETURN;
      written[size++] = LINE_FEED;
      lineStart = size;
    };
    const writeHex = (byte: number): void => {
      written[size++] = EQUALS_SIGN;
      written[size++] = HEX_DIGITS[byte >> 4]!;
      written[size++] = HEX_DIGITS[byte & 15]!;
    };
    /** A space at the end of a line could get lost on the way. */
    const writeLastSpace = (): void => {
      const last = written[size - 1]!;
      if (size === lineStart || (last !== SPACE && last !== TAB)) return;
      size -= 1;
      if (size - lineStart > 73) endLine(true);
      writeHex(last);
    };
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i]!;
      if (byte === RETURN || byte === LINE_FEED) {
        if (byte === RETURN && bytes[i + 1] === LINE_FEED) i += 1;
        writeLastSpace();
        endLine();
        continue;
      }
      const isItself = byte === TAB || (byte >= SPACE && byte <= 0x7e && byte !== EQUALS_SIGN);
      if (size - lineStart > (isItself ? 74 : 72)) endLine(true);
      if (isItself) written[size++] = byte;
      else writeHex(byte);
    }
    if (end >= text.length) {
      // The end of the last line is left to what follows the text
      if (size === lineStart) size = Math.max(0, size - 2);
      else writeLastSpace();
      pieces.push(written.toString('latin1', 0, size));
      return pieces;
    }
    pieces.push(written.toString('latin1', 0, lineStart));
    begun = written.subarray(lineStart, size);
    at = end;
    yield;
  }
}

function assertSafeHeader(value: string, name: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control character in email header "${name}"`);
  }
  return value.trim();
}

/** Whether a header text can travel as it is: printable ASCII that cannot be mistaken for an encoded word. */
function isPlainHeaderText(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value) && !value.includes('=?');
}

/**
 * Write a header text as RFC 2047 encoded words (UTF-8, base64), split between characters and folded so that
 * no line grows past 76 characters.
 */
function encodeHeaderWords(value: string): string {
  // 39 bytes make a word of 64 characters, which still fits on the first line behind "Subject: ".
  const maxBytes = 39;
  const words: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  const flush = (): void => {
    if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf8').toString('base64')}?=`);
    chunk = '';
    chunkBytes = 0;
  };
  for (const ch of value) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (chunkBytes + size > maxBytes) flush();
    chunk += ch;
    chunkBytes += size;
  }
  flush();
  return words.join('\r\n ');
}

/** Encode a free header text such as a subject. ASCII is left exactly as it is. */
export function encodeHeaderText(value: string): string {
  return isPlainHeaderText(value) ? value : encodeHeaderWords(value);
}

/**
 * Write addresses into a header: the names in front of them (`Zoë <zoe@example.com>`) as encoded words, and their hosts
 * in ASCII. One that isn't finished yet, as in a draft, stays as it is.
 */
export function encodeAddressHeader(value: string): string {
  const onTheWay = (address: string): string => addressOnTheWay(address) ?? address;
  // A line of a mail holds less than 1000 characters.
  const isLong = value.length > 900;
  if (isPlainHeaderText(value) && !isLong) return value;
  // One entry per comma that is not inside a quoted name.
  const entries = value.match(/(?:"(?:\\.|[^"\\])*"?|[^",])+/g) ?? [value];
  return entries.map((entry) => {
    const text = entry.trim();
    if (isPlainHeaderText(text)) return text;
    const open = text.lastIndexOf('<');
    if (open === -1 || text.indexOf('>', open) !== text.length - 1) return text.includes('@') ? onTheWay(text) : encodeHeaderWords(text);
    const written = text.slice(0, open).trimEnd();
    const address = `<${onTheWay(text.slice(open + 1, -1))}>`;
    if (!written) return address;
    if (isPlainHeaderText(written)) return `${written} ${address}`;
    const quoted = /^"(.*)"$/.exec(written);
    const name = quoted ? quoted[1]!.replace(/\\(.)/g, '$1') : written;
    return `${encodeHeaderWords(name)}\r\n ${address}`;
  }).join(isLong ? ',\r\n ' : ', ');
}

/** A MIME parameter holding a file name: quoted when it is ASCII, else as RFC 2231 says (`filename*=UTF-8''…`). */
function mimeFilenameParameter(attribute: 'name' | 'filename', filename: string): string {
  if (/^[\x20-\x7e]*$/.test(filename)) return `; ${attribute}="${filename}"`;
  const tokens: string[] = [];
  for (const byte of Buffer.from(filename, 'utf8')) {
    const ch = String.fromCharCode(byte);
    tokens.push(/[A-Za-z0-9!#$&+.^_`{|}~-]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`);
  }
  const parts: string[] = [];
  let part = '';
  for (const token of tokens) {
    if (part.length + token.length > 50) {
      parts.push(part);
      part = '';
    }
    part += token;
  }
  parts.push(part);
  if (parts.length === 1) return `;\r\n ${attribute}*=UTF-8''${parts[0]!}`;
  return parts.map((p, i) => `;\r\n ${attribute}*${i}*=${i === 0 ? "UTF-8''" : ''}${p}`).join('');
}

const MIME_TYPE_TOKEN_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const MIME_CHARSET_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/**
 * Sanitize an outbound MIME attachment filename: rejects CR/LF/NUL, strips directory
 * traversal segments (`/`, `\`, `..`), control characters, quotes, and semicolons.
 */
export function sanitizeMimeFilename(raw: string): string {
  const checked = assertSafeHeader(raw, 'attachment filename');
  const base = checked.replace(/^.*[/\\]/, '');
  const cleaned = firstChars(base
    .replace(/\.\.+/g, '_')
    .replace(/[\x00-\x1f\x7f"\\;]/g, '_')
    .replace(/\s+/g, ' ')
    .trim(), 255);
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'attachment';
  return cleaned;
}

/**
 * Sanitize an outbound MIME `Content-Type` header value: rejects CR/LF/NUL, validates
 * `type/subtype` against RFC 2045 tokens, and preserves ONLY an optional strictly validated
 * `charset` parameter (stripping all injected parameters, quotes, semicolons, and control chars).
 */
export function sanitizeMimeContentType(raw: string): string {
  const checked = assertSafeHeader(raw || 'application/octet-stream', 'attachment content-type');
  const segments = checked.split(';');
  const baseCandidate = (segments[0] ?? '')
    .replace(/[\x00-\x1f\x7f"\\;]/g, '')
    .trim()
    .toLowerCase();
  if (!MIME_TYPE_TOKEN_RE.test(baseCandidate)) {
    return 'application/octet-stream';
  }
  let safeCharset: string | undefined;
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i]!.replace(/[\x00-\x1f\x7f]/g, '').trim();
    const m = /^charset\s*=\s*"?([^"\s;]+)"?$/i.exec(seg);
    if (m && MIME_CHARSET_VALUE_RE.test(m[1]!)) {
      safeCharset = m[1]!;
      break;
    }
  }
  return safeCharset ? `${baseCandidate}; charset=${safeCharset}` : baseCandidate;
}

export const base64Of = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('base64');

/** A line of a mail holds 57 bytes of a file in 76 characters. */
const FILE_LINE_BYTES = 57;
const FILE_PIECE_BYTES = FILE_LINE_BYTES * 4096;

/** All of a file, in pieces of `size` bytes. */
export function* piecesOf({ sizeBytes, read }: FileContent, size: number): Generator<Uint8Array> {
  for (let at = 0; at < sizeBytes; at += size) yield read(at, Math.min(at + size, sizeBytes));
}

function* fileAsText(file: OutgoingFile): Generator<string> {
  if (file.sizeBytes === 0) yield '\r\n';
  for (const piece of piecesOf(file, FILE_PIECE_BYTES)) yield base64Of(piece).replace(/.{1,76}/g, '$&\r\n');
}

/** How many characters `fileAsText` makes of so many bytes. */
export function sizeAsText(bytes: number): number {
  return Math.ceil(bytes / 3) * 4 + 2 * Math.max(1, Math.ceil(bytes / FILE_LINE_BYTES));
}

/** Whether a Message-ID was made up here. Gmail and Outlook give a mail that is sent through them another one. */
export function isComposedMessageId(messageId: string | undefined): boolean {
  return /^<gv-[0-9a-f]{24}@goodvibes\.local>$/.test(messageId ?? '');
}

/**
 * Compose a complete RFC 5322 message supporting threading (`In-Reply-To`, `References`),
 * `Cc`, optional `multipart/mixed` base64 attachments, and 76-char quoted-printable bodies. `stop` ends the writing of a long one.
 */
export async function composeRfc5322Message(input: {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly cc?: readonly string[] | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: readonly string[] | undefined;
  readonly messageId?: string | undefined;
  readonly date?: Date | undefined;
  readonly files?: readonly OutgoingFile[] | undefined;
}, stop?: AbortSignal): Promise<ComposedMail> {
  const messageId = assertSafeHeader(input.messageId ?? `<gv-${randomBytes(12).toString('hex')}@goodvibes.local>`, 'Message-ID');
  const from = assertSafeHeader(input.from, 'From');
  const to = assertSafeHeader(input.to, 'To');
  const subject = assertSafeHeader(input.subject, 'Subject');

  const headers: string[] = [
    `Message-ID: ${messageId}`,
    `Date: ${(input.date ?? new Date()).toUTCString()}`,
    `From: ${encodeAddressHeader(from)}`,
    `To: ${encodeAddressHeader(to)}`,
  ];
  if (input.cc && input.cc.length > 0) {
    headers.push(`Cc: ${input.cc.map((c) => encodeAddressHeader(assertSafeHeader(c, 'Cc'))).join(', ')}`);
  }
  headers.push(`Subject: ${encodeHeaderText(subject)}`);
  if (input.inReplyTo) {
    headers.push(`In-Reply-To: ${assertSafeHeader(input.inReplyTo, 'In-Reply-To')}`);
  }
  if (input.references && input.references.length > 0) {
    // A long conversation has more of them than fit on one line.
    let line = 'References:';
    for (const id of input.references.map((r) => assertSafeHeader(r, 'References'))) {
      if (line.length + id.length >= 78 && line !== 'References:') {
        headers.push(line);
        line = '';
      }
      line += ` ${id}`;
    }
    headers.push(line);
  }
  headers.push('MIME-Version: 1.0');

  const files = input.files ?? [];
  const [textStart = '', ...textRest] = await doInSteps(writeQuotedPrintable(input.body), stop);
  const restBytes = textRest.reduce((sum, piece) => sum + piece.length, 0);

  if (files.length === 0) {
    headers.push('Content-Type: text/plain; charset=utf-8');
    headers.push('Content-Transfer-Encoding: quoted-printable');
    const start = `${headers.join('\r\n')}\r\n\r\n${textStart}`;
    return { messageId, files, sizeBytes: Buffer.byteLength(start) + restBytes, pieces: () => [start, ...textRest] };
  }

  const boundary = `gv_mix_${randomBytes(12).toString('hex')}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const start = `${headers.join('\r\n')}\r\n\r\n--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${textStart}`;
  const parts = files.map((file, i) => {
    const safeName = sanitizeMimeFilename(file.filename);
    const safeType = sanitizeMimeContentType(file.contentType || 'application/octet-stream');
    return {
      head: `${i === 0 ? '\r\n' : ''}--${boundary}\r\nContent-Type: ${safeType}${mimeFilenameParameter('name', safeName)}\r\nContent-Disposition: attachment${mimeFilenameParameter('filename', safeName)}\r\nContent-Transfer-Encoding: base64\r\n\r\n`,
      file,
    };
  });
  const end = `--${boundary}--`;
  return {
    messageId,
    files,
    sizeBytes: Buffer.byteLength(start) + restBytes
      + parts.reduce((sum, { head, file }) => sum + Buffer.byteLength(head) + sizeAsText(file.sizeBytes), 0) + end.length,
    *pieces() {
      yield start;
      yield* textRest;
      for (const { head, file } of parts) {
        yield head;
        yield* fileAsText(file);
      }
      yield end;
    },
  };
}
