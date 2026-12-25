import { randomBytes } from 'node:crypto';

/**
 * Full MIME, RFC 3501 BODYSTRUCTURE, RFC 2047 header decoding, transfer-encoding decoding,
 * and RFC 5322 message composition lifted from v3 `platform/email/mime.ts`.
 */

const MAX_BODYSTRUCTURE_BYTES = 200 * 1024;
const MAX_BODYSTRUCTURE_DEPTH = 24;

export interface MimePartDescriptor {
  readonly section: string;
  readonly type: string;
  readonly subtype: string;
  readonly params: Readonly<Record<string, string>>;
  readonly encoding: string;
  readonly size: number;
  readonly disposition?: string | undefined;
  readonly filename?: string | undefined;
  readonly contentId?: string | undefined;
  readonly charset?: string | undefined;
}

export interface MimeAttachmentSpec {
  readonly filename: string;
  readonly contentType: string;
  readonly contentBase64: string;
}

export interface ComposedRfc5322Message {
  readonly messageId: string;
  readonly raw: string;
}

type SExpr = string | null | SExpr[];

/**
 * Depth- and size-bounded RFC 3501 S-expression tokenizer/parser for IMAP BODYSTRUCTURE.
 * Never throws on malformed server input.
 */
function parseSExpr(input: string): SExpr | null {
  if (!input) return null;
  const buf = Buffer.from(input, 'utf8');
  if (buf.length > MAX_BODYSTRUCTURE_BYTES) return null;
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
    if (depth > MAX_BODYSTRUCTURE_DEPTH) return undefined;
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
      pos += 1;
      const bytes: number[] = [];
      while (pos < len) {
        const c = buf[pos]!;
        if (c === 0x5c && pos + 1 < len) { // '\\'
          bytes.push(buf[pos + 1]!);
          pos += 2;
        } else if (c === 0x22) { // '"'
          pos += 1;
          return Buffer.from(bytes).toString('utf8');
        } else {
          bytes.push(c);
          pos += 1;
        }
      }
      return Buffer.from(bytes).toString('utf8');
    }
    if (b === 0x7b) { // '{'
      const close = buf.indexOf(0x7d, pos + 1); // '}'
      if (close !== -1) {
        const sizeText = buf.subarray(pos + 1, close).toString('ascii');
        if (/^\d+$/.test(sizeText)) {
          const size = Number.parseInt(sizeText, 10);
          if (Number.isFinite(size) && size >= 0) {
            let start = close + 1;
            if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
            else if (buf[start] === 0x0a) start += 1;
            const end = Math.min(len, start + size);
            const lit = buf.subarray(start, end).toString('utf8');
            pos = end;
            return lit;
          }
        }
      }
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
  let charset = 'utf-8';
  const bytes = [...pieces].sort((a, b) => a.at - b.at).map(({ text, isEncoded }, i) => {
    if (!isEncoded) return Buffer.from(text, 'utf8');
    const head = i === 0 ? /^([^']*)'[^']*'/.exec(text) : null;
    if (head?.[1]) charset = head[1];
    const value = text.slice(head?.[0].length ?? 0);
    return Buffer.from(value.replace(/%([0-9a-f]{2})/gi, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), 'latin1');
  });
  return decodeBytesWithCharset(Buffer.concat(bytes), charset);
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

function flattenBodyStructure(node: SExpr, prefix: string, depth: number, out: MimePartDescriptor[]): void {
  if (!Array.isArray(node) || node.length === 0 || depth > MAX_BODYSTRUCTURE_DEPTH) return;

  // Multipart: starts with one or more nested arrays followed by subtype string
  if (Array.isArray(node[0])) {
    let idx = 0;
    while (idx < node.length && Array.isArray(node[idx])) {
      const childSection = prefix ? `${prefix}.${idx + 1}` : `${idx + 1}`;
      flattenBodyStructure(node[idx]!, childSection, depth + 1, out);
      idx += 1;
    }
    return;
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

  // Embedded message/rfc822 carries nested body structure at index 8:
  // - If explicitly attached (`disposition === 'attachment'` or carrying a `filename`), record it as an attachment
  //   without hoisting its inner subparts as primary message body.
  // - Otherwise (inline embedded message), recurse using RFC 3501 §6.4.5 section numbering:
  //   embedded multipart children are `<prefix>.1`, `<prefix>.2`, ...; embedded single-part body is `<prefix>.1`.
  if (isEmbeddedMessage && Array.isArray(node[8])) {
    if (disposition === 'attachment' || Boolean(filename)) {
      out.push({
        section: prefix || '1',
        type,
        subtype,
        params,
        encoding,
        size,
        disposition: disposition ?? 'attachment',
        ...(filename ? { filename } : {}),
        ...(contentId ? { contentId } : {}),
        ...(params['charset'] ? { charset: params['charset'] } : {}),
      });
      return;
    }
    const baseSection = prefix || '1';
    const childPrefix = Array.isArray(node[8][0]) ? baseSection : `${baseSection}.1`;
    flattenBodyStructure(node[8], childPrefix, depth + 1, out);
    return;
  }

  out.push({
    section: prefix || '1',
    type,
    subtype,
    params,
    encoding,
    size,
    ...(disposition ? { disposition } : {}),
    ...(filename ? { filename } : {}),
    ...(contentId ? { contentId } : {}),
    ...(params['charset'] ? { charset: params['charset'] } : {}),
  });
}

/**
 * Parse an IMAP RFC 3501 BODYSTRUCTURE string into a flat list of addressable MIME sections.
 * Never throws on malformed/adversarial server responses.
 */
export function parseBodyStructure(raw: string): MimePartDescriptor[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const start = trimmed.indexOf('(');
  if (start === -1) return [];
  const parsed = parseSExpr(trimmed.slice(start));
  if (!parsed) return [];
  const out: MimePartDescriptor[] = [];
  flattenBodyStructure(parsed, '', 0, out);
  return out;
}

/**
 * Select preferred readable body parts (`text/plain` first, `text/html` fallback), skipping attachments.
 */
export function selectBodyParts(parts: readonly MimePartDescriptor[]): {
  readonly plain?: MimePartDescriptor | undefined;
  readonly html?: MimePartDescriptor | undefined;
} {
  const nonAttach = parts.filter((p) => p.disposition !== 'attachment' && !p.filename);
  const plain = nonAttach.find((p) => p.type === 'text' && p.subtype === 'plain');
  const html = nonAttach.find((p) => p.type === 'text' && p.subtype === 'html');
  return {
    ...(plain ? { plain } : {}),
    ...(html ? { html } : {}),
  };
}

/**
 * Everything of a mail besides its text. Pictures inside the text are there too, since only its words are shown, and an
 * invitation that comes as nothing but a part of the mail.
 */
export function listAttachments(parts: readonly MimePartDescriptor[]): MimePartDescriptor[] {
  const files = parts.filter(
    (p) => p.disposition === 'attachment' || Boolean(p.filename) || (p.type !== 'text' && p.type !== 'multipart'),
  );
  if (files.some((p) => p.subtype === 'ics' || p.subtype === 'calendar' || /\.ics$/i.test(p.filename ?? ''))) return files;
  return parts.filter((p) => files.includes(p) || (p.type === 'text' && p.subtype === 'calendar'));
}

/**
 * Decode RFC 2047 encoded-words (`=?UTF-8?B?...?=` and `=?ISO-8859-1?Q?...?=`).
 */
export function decodeRfc2047(headerValue: string): string {
  if (!headerValue.includes('=?')) return headerValue;
  // Collapse whitespace solely between adjacent encoded words per RFC 2047 §6.2
  const collapsed = headerValue.replace(/\?=\s+=\?/g, '?==?');
  return collapsed.replace(/=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g, (_full, charset: string, enc: string, payload: string) => {
    try {
      const bytes = enc.toUpperCase() === 'B'
        ? Buffer.from(payload, 'base64')
        : decodeQuotedPrintableToBytes(payload.replace(/_/g, ' '));
      return decodeBytesWithCharset(bytes, charset);
    } catch {
      return payload;
    }
  });
}

export function decodeQuotedPrintableToBytes(input: string): Buffer {
  const softUnwrapped = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < softUnwrapped.length; i++) {
    const ch = softUnwrapped[i]!;
    if (ch === '=' && i + 2 < softUnwrapped.length) {
      const hex = softUnwrapped.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    bytes.push(softUnwrapped.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes);
}

export function decodeBytesWithCharset(bytes: Uint8Array, charset = 'utf-8'): string {
  const normalized = charset.trim().toLowerCase().replace(/^["']|["']$/g, '') || 'utf-8';
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

/** The bytes of a part, from the form it travels in. */
export function decodeTransferEncoding(raw: Uint8Array, encoding: string): Buffer {
  const enc = encoding.trim().toLowerCase();
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (enc === 'base64') return Buffer.from(bytes.toString('latin1').replace(/\s+/g, ''), 'base64');
  return enc === 'quoted-printable' ? decodeQuotedPrintableToBytes(bytes.toString('latin1')) : bytes;
}

export function decodeMimeBody(raw: string | Uint8Array, encoding = '7bit', charset = 'utf-8'): string {
  const enc = encoding.trim().toLowerCase();
  if (typeof raw !== 'string') return decodeBytesWithCharset(decodeTransferEncoding(raw, enc), charset);
  if (enc === 'base64') {
    const cleaned = raw.replace(/\s+/g, '');
    return decodeBytesWithCharset(Buffer.from(cleaned, 'base64'), charset);
  }
  if (enc === 'quoted-printable') {
    return decodeBytesWithCharset(decodeQuotedPrintableToBytes(raw), charset);
  }
  const normalizedCharset = charset.trim().toLowerCase();
  if (normalizedCharset === 'utf-8' || normalizedCharset === 'utf8' || normalizedCharset === 'us-ascii') {
    return raw;
  }
  return decodeBytesWithCharset(Buffer.from(raw, 'latin1'), charset);
}

function asciiLower(input: string): string {
  return input.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function stripHtmlComments(input: string): string {
  let res = '';
  let pos = 0;
  while (pos < input.length) {
    const start = input.indexOf('<!--', pos);
    if (start === -1) {
      res += input.slice(pos);
      break;
    }
    res += input.slice(pos, start);
    const end = input.indexOf('-->', start + 4);
    if (end === -1) break;
    pos = end + 3;
  }
  return res;
}

function stripRawTextElements(input: string, tag: 'script' | 'style'): string {
  const lower = asciiLower(input);
  const openPrefix = `<${tag}`;
  const closePrefix = `</${tag}`;
  let res = '';
  let pos = 0;
  while (pos < input.length) {
    const idx = lower.indexOf(openPrefix, pos);
    if (idx === -1) {
      res += input.slice(pos);
      break;
    }
    const afterOpen = lower[idx + openPrefix.length];
    if (afterOpen !== undefined && afterOpen !== '>' && afterOpen !== '/' && !/\s/.test(afterOpen)) {
      res += input.slice(pos, idx + openPrefix.length);
      pos = idx + openPrefix.length;
      continue;
    }
    res += input.slice(pos, idx);
    let searchFrom = idx + openPrefix.length;
    let foundCloseEnd = -1;
    while (searchFrom < lower.length) {
      const closeIdx = lower.indexOf(closePrefix, searchFrom);
      if (closeIdx === -1) break;
      let p = closeIdx + closePrefix.length;
      while (p < lower.length && (lower[p] === ' ' || lower[p] === '\t' || lower[p] === '\r' || lower[p] === '\n' || lower[p] === '\f')) {
        p += 1;
      }
      if (lower[p] === '>') {
        foundCloseEnd = p + 1;
        break;
      }
      searchFrom = closeIdx + closePrefix.length;
    }
    if (foundCloseEnd === -1) break;
    pos = foundCloseEnd;
  }
  return res;
}

function stripRemainingHtmlTagsLinear(input: string): string {
  let out = '';
  let i = 0;
  const len = input.length;
  while (i < len) {
    const ch = input[i]!;
    if (ch === '<') {
      const next = input[i + 1];
      if (next !== undefined && /[A-Za-z/?!]/.test(next)) {
        let j = i + 1;
        let quote: string | null = null;
        while (j < len) {
          const c = input[j]!;
          if (quote) {
            if (c === quote) quote = null;
          } else if (c === '"' || c === "'") {
            quote = c;
          } else if (c === '>') {
            break;
          }
          j += 1;
        }
        if (j < len && input[j] === '>') {
          out += ' ';
          i = j + 1;
          continue;
        }
        break;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function stripHtmlToText(html: string): string {
  let out = stripHtmlComments(html);
  out = stripRawTextElements(out, 'script');
  out = stripRawTextElements(out, 'style');
  out = out
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6])\s*>/gi, '\n');
  out = stripRemainingHtmlTagsLinear(out);
  return out
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Encode text as RFC 2045 quoted-printable wrapped safely to 76 characters per line.
 */
export function encodeQuotedPrintable(text: string): string {
  const bytes = Buffer.from(text.replace(/\r\n|\r|\n/g, '\r\n'), 'utf8');
  const lines: string[] = [];
  let line = '';

  const encodeTrailingSpace = (): void => {
    if (line.endsWith(' ') || line.endsWith('\t')) {
      const last = line.charCodeAt(line.length - 1);
      const hex = `=${last.toString(16).toUpperCase().padStart(2, '0')}`;
      line = line.slice(0, -1);
      if (line.length + hex.length > 76) {
        lines.push(`${line}=`);
        line = hex;
      } else {
        line += hex;
      }
    }
  };

  const flush = (soft: boolean): void => {
    lines.push(soft ? `${line}=` : line);
    line = '';
  };

  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0x0d && bytes[i + 1] === 0x0a) {
      encodeTrailingSpace();
      flush(false);
      i += 1;
      continue;
    }
    const token = (b === 0x09 || (b >= 0x20 && b <= 0x7e && b !== 0x3d))
      ? String.fromCharCode(b)
      : `=${b.toString(16).toUpperCase().padStart(2, '0')}`;
    if (line.length + token.length > 75) {
      flush(true);
    }
    line += token;
  }
  encodeTrailingSpace();
  if (line.length > 0 || lines.length === 0) flush(false);
  return lines.join('\r\n');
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

/** Encode the names in front of addresses (`Zoë <zoe@example.com>`); an address itself is never encoded. */
export function encodeAddressHeader(value: string): string {
  if (isPlainHeaderText(value)) return value;
  // One entry per comma that is not inside a quoted name.
  const entries = value.match(/(?:"(?:\\.|[^"\\])*"?|[^",])+/g) ?? [value];
  return entries.map((entry) => {
    const text = entry.trim();
    if (isPlainHeaderText(text)) return text;
    const m = /^(.*?)\s*<([^<>]*)>$/.exec(text);
    if (!m) return text.includes('@') ? text : encodeHeaderWords(text);
    if (!m[1]) return text;
    const quoted = /^"(.*)"$/.exec(m[1]);
    const name = quoted ? quoted[1]!.replace(/\\(.)/g, '$1') : m[1];
    return `${encodeHeaderWords(name)}\r\n <${m[2]!}>`;
  }).join(', ');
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

const MIME_TYPE_TOKEN_RE =/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const MIME_CHARSET_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/**
 * Sanitize an outbound MIME attachment filename: rejects CR/LF/NUL, strips directory
 * traversal segments (`/`, `\`, `..`), control characters, quotes, and semicolons.
 */
export function sanitizeMimeFilename(raw: string): string {
  const checked = assertSafeHeader(raw, 'attachment filename');
  const base = checked.replace(/^.*[/\\]/, '');
  const cleaned = base
    .replace(/\.\.+/g, '_')
    .replace(/[\x00-\x1f\x7f"\\;]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 255);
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

function wrapBase64(b64: string): string {
  if (/\0/.test(b64)) {
    throw new Error('Invalid NUL byte in base64 attachment content');
  }
  const clean = b64.replace(/\s+/g, '');
  if (clean.length > 0 && (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean))) {
    throw new Error('Invalid base64 attachment content');
  }
  const chunks: string[] = [];
  for (let i = 0; i < clean.length; i += 76) {
    chunks.push(clean.slice(i, i + 76));
  }
  return chunks.join('\r\n');
}

/** Whether a Message-ID was made up here. Gmail and Outlook give a mail that is sent through them another one. */
export function isComposedMessageId(messageId: string | undefined): boolean {
  return /^<gv-[0-9a-f]{24}@goodvibes\.local>$/.test(messageId ?? '');
}

/**
 * Compose a complete RFC 5322 message supporting threading (`In-Reply-To`, `References`),
 * `Cc`, optional `multipart/mixed` base64 attachments, and 76-char quoted-printable bodies.
 */
export function composeRfc5322Message(input: {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly cc?: readonly string[] | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: readonly string[] | undefined;
  readonly messageId?: string | undefined;
  readonly date?: Date | undefined;
  readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
}): ComposedRfc5322Message {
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

  const attachments = input.attachments ?? [];
  const encodedBody = encodeQuotedPrintable(input.body);

  if (attachments.length === 0) {
    headers.push('Content-Type: text/plain; charset=utf-8');
    headers.push('Content-Transfer-Encoding: quoted-printable');
    return { messageId, raw: `${headers.join('\r\n')}\r\n\r\n${encodedBody}` };
  }

  const boundary = `gv_mix_${randomBytes(12).toString('hex')}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

  const parts: string[] = [
    `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${encodedBody}`,
  ];

  for (const att of attachments) {
    const safeName = sanitizeMimeFilename(att.filename);
    const safeType = sanitizeMimeContentType(att.contentType || 'application/octet-stream');
    parts.push(
      `--${boundary}\r\nContent-Type: ${safeType}${mimeFilenameParameter('name', safeName)}\r\nContent-Disposition: attachment${mimeFilenameParameter('filename', safeName)}\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(att.contentBase64)}`,
    );
  }
  parts.push(`--${boundary}--`);

  return { messageId, raw: `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}` };
}
