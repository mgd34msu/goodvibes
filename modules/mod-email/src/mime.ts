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
  if (!input || input.length > MAX_BODYSTRUCTURE_BYTES) return null;
  let pos = 0;
  const len = input.length;

  const skipWs = (): void => {
    while (pos < len && (input[pos] === ' ' || input[pos] === '\t' || input[pos] === '\r' || input[pos] === '\n')) {
      pos += 1;
    }
  };

  const parseNode = (depth: number): SExpr | undefined => {
    if (depth > MAX_BODYSTRUCTURE_DEPTH) return undefined;
    skipWs();
    if (pos >= len) return undefined;
    const ch = input[pos]!;
    if (ch === '(') {
      pos += 1;
      const list: SExpr[] = [];
      while (pos < len) {
        skipWs();
        if (pos >= len) break;
        if (input[pos] === ')') {
          pos += 1;
          return list;
        }
        const item = parseNode(depth + 1);
        if (item === undefined) break;
        list.push(item);
      }
      return list;
    }
    if (ch === '"') {
      pos += 1;
      let out = '';
      while (pos < len) {
        const c = input[pos]!;
        if (c === '\\' && pos + 1 < len) {
          out += input[pos + 1]!;
          pos += 2;
        } else if (c === '"') {
          pos += 1;
          return out;
        } else {
          out += c;
          pos += 1;
        }
      }
      return out;
    }
    if (ch === '{') {
      const close = input.indexOf('}', pos + 1);
      if (close !== -1) {
        const size = Number.parseInt(input.slice(pos + 1, close), 10);
        if (Number.isFinite(size) && size >= 0) {
          let start = close + 1;
          if (input[start] === '\r' && input[start + 1] === '\n') start += 2;
          else if (input[start] === '\n') start += 1;
          const end = Math.min(len, start + size);
          const lit = input.slice(start, end);
          pos = end;
          return lit;
        }
      }
    }
    let atom = '';
    while (pos < len) {
      const c = input[pos]!;
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '(' || c === ')') break;
      atom += c;
      pos += 1;
    }
    if (!atom) return undefined;
    return atom.toUpperCase() === 'NIL' ? null : atom;
  };

  try {
    return parseNode(0) ?? null;
  } catch {
    return null;
  }
}

function parseParamList(node: SExpr | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(node)) return out;
  for (let i = 0; i + 1 < node.length; i += 2) {
    const k = node[i];
    const v = node[i + 1];
    if (typeof k === 'string' && typeof v === 'string') {
      out[k.toLowerCase()] = decodeRfc2047(v);
    }
  }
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

  // Embedded message/rfc822 carries nested body structure at index 8
  if (type === 'message' && subtype === 'rfc822' && Array.isArray(node[8])) {
    flattenBodyStructure(node[8], prefix || '1', depth + 1, out);
    return;
  }

  // Disposition must explicitly be ("inline"|"attachment" ...) so RFC 3501 language lists like ("en") are never misread
  let disposition: string | undefined;
  let dispParams: Record<string, string> = {};
  const dispCandidates = type === 'text' ? [node[9], node[8]] : [node[8], node[9]];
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

  const filename = dispParams['filename'] ?? params['name'];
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

export function listAttachments(parts: readonly MimePartDescriptor[]): MimePartDescriptor[] {
  return parts.filter(
    (p) => p.disposition === 'attachment' || Boolean(p.filename) || (p.type !== 'text' && p.type !== 'multipart'),
  );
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

export function decodeMimeBody(raw: string, encoding = '7bit', charset = 'utf-8'): string {
  const enc = encoding.trim().toLowerCase();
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

export function stripHtmlToText(html: string): string {
  let out = html;
  for (const tag of ['script', 'style'] as const) {
    const lower = out.toLowerCase();
    const open = `<${tag}`;
    const close = `</${tag}>`;
    let res = '';
    let pos = 0;
    while (pos < out.length) {
      const idx = lower.indexOf(open, pos);
      if (idx === -1) { res += out.slice(pos); break; }
      res += out.slice(pos, idx);
      const end = lower.indexOf(close, idx + open.length);
      if (end === -1) break;
      pos = end + close.length;
    }
    out = res;
  }
  return out
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]{0,1000}>/g, ' ')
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

function wrapBase64(b64: string): string {
  const clean = b64.replace(/\s+/g, '');
  const chunks: string[] = [];
  for (let i = 0; i < clean.length; i += 76) {
    chunks.push(clean.slice(i, i + 76));
  }
  return chunks.join('\r\n');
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
    `From: ${from}`,
    `To: ${to}`,
  ];
  if (input.cc && input.cc.length > 0) {
    headers.push(`Cc: ${input.cc.map((c) => assertSafeHeader(c, 'Cc')).join(', ')}`);
  }
  headers.push(`Subject: ${subject}`);
  if (input.inReplyTo) {
    headers.push(`In-Reply-To: ${assertSafeHeader(input.inReplyTo, 'In-Reply-To')}`);
  }
  if (input.references && input.references.length > 0) {
    headers.push(`References: ${input.references.map((r) => assertSafeHeader(r, 'References')).join(' ')}`);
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
    const safeName = assertSafeHeader(att.filename, 'attachment filename').replace(/["\\]/g, '_');
    const safeType = assertSafeHeader(att.contentType || 'application/octet-stream', 'attachment content-type');
    parts.push(
      `--${boundary}\r\nContent-Type: ${safeType}; name="${safeName}"\r\nContent-Disposition: attachment; filename="${safeName}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(att.contentBase64)}`,
    );
  }
  parts.push(`--${boundary}--`);

  return { messageId, raw: `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}` };
}
