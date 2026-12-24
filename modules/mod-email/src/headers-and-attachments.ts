import type * as net from 'node:net';
import type * as tls from 'node:tls';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import type { DnsLookupFn } from '@goodvibes/sandbox';
import type { EmailSecretStorePort } from './accounts.ts';
import {
  extractCanonicalEmailAddress,
  type InboundTriageNotice,
} from './inbound-supervisor.ts';
import {
  decodeRfc2047,
  sanitizeMimeContentType,
  sanitizeMimeFilename,
  type MimeAttachmentSpec,
} from './mime.ts';

/** `archive` is received mail that Gmail does not have in the inbox (any more). */
export const EMAIL_FOLDERS = ['inbox', 'sent', 'drafts', 'archive'] as const;
export type EmailFolder = (typeof EMAIL_FOLDERS)[number];

/** Whether a stored mail holds text by others: everything fetched, because an own mail can quote one. */
export function isForeignMail(row: { readonly id: string; readonly folder: string }): boolean {
  return row.folder === 'inbox' || row.folder === 'archive' || row.id.startsWith('ext_');
}

/** Whether the person can have written a stored mail; those are kept as written, passwords in the text included. */
export function isOwnMail(mail: { readonly folder: string; readonly flags?: readonly string[] | undefined }): boolean {
  return mail.folder === 'sent' || mail.folder === 'drafts' || (mail.flags ?? []).some((f) => f === 'SENT' || f === 'DRAFT');
}

/**
 * Who wrote a mail. The person's own words are sent and kept as they are, only card numbers are masked in what is
 * kept; what an agent writes goes out and is kept without anything secret.
 */
export type MailAuthor = 'person' | 'agent';

export interface EmailMessageRecord {
  readonly id: string;
  readonly folder: EmailFolder;
  readonly fromAddr: string;
  readonly toAddr: string;
  readonly subject: string;
  readonly body: string;
  readonly receivedAt: number;
  readonly relayMessageId?: string | undefined;
  readonly accountId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: string | undefined;
  readonly uid?: number | undefined;
  readonly flags?: readonly string[] | undefined;
  readonly triageStatus?: string | undefined;
}

export interface StoredEmailAttachment {
  readonly id: string;
  readonly emailId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly contentBase64: string;
  readonly createdAt: number;
}

export type EmailSenderFn = (msg: {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly inReplyTo?: string | undefined;
  readonly references?: readonly string[] | undefined;
  readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
}) => Promise<{ readonly messageId: string }>;

export interface EmailTransportOptions {
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly vaultSecretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly warmSecrets?: (() => Promise<void>) | undefined;
  readonly secretStore?: EmailSecretStorePort | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly onTriageNotice?: ((notice: InboundTriageNotice) => void) | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly imapSocketFactory?: ((host: string, port: number) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly smtpSocketFactory?: ((host: string, port: number, implicitTls: boolean) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
}

export const VALID_FOLDERS: ReadonlySet<EmailFolder> = new Set(EMAIL_FOLDERS);
export const SINGLE_EMAIL_RE = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_EMAIL = 10;
export const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
export const UNRESOLVED_MAIL_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
export const DISALLOWED_INTERNAL_MAIL_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:(?:secret|goodvibes):\/\/|(?:env|file):)/i;
export const ALLOWED_OP_MAIL_SECRET_REF_RE = /^op:\/\//i;

export function assertNoHeaderInjection(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control character in email ${label}`);
  }
  return value.trim();
}

export function sanitizeInboundHeader(value: string): string {
  return value.replace(/[\r\n\0]+/g, ' ').trim();
}

const RFC5322_DISPLAY_SPECIALS_RE = /[<>()@,;:\\"\[\]]/;

function findTopLevelAngleOpen(raw: string): number {
  let inQuote = false;
  let commentDepth = 0;
  let found = -1;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuote) {
      if (ch === '\\' && i + 1 < raw.length) {
        i += 1;
      } else if (ch === '"') {
        inQuote = false;
      }
      continue;
    }
    if (commentDepth > 0) {
      if (ch === '\\' && i + 1 < raw.length) {
        i += 1;
      } else if (ch === '(') {
        commentDepth += 1;
      } else if (ch === ')') {
        commentDepth -= 1;
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      continue;
    }
    if (ch === '(') {
      commentDepth = 1;
      continue;
    }
    if (ch === '<') {
      if (found !== -1) return -1;
      found = i;
    }
  }
  return inQuote || commentDepth > 0 ? -1 : found;
}

function unquoteDisplayPrefix(rawPrefix: string): string {
  const trimmed = rawPrefix.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return trimmed;
}

/** `Name <name@host>`, with the name in quotes where it holds characters that mean something in a header. */
function formatMailbox(name: string, address: string): string {
  if (!name) return address;
  return RFC5322_DISPLAY_SPECIALS_RE.test(name)
    ? `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" <${address}>`
    : `${name} <${address}>`;
}

/** The one person a mail goes to, given as `name@host` or `Name <name@host>`; undefined for anything else. */
export function parseMailbox(raw: string): { readonly address: string; readonly name: string; readonly header: string } | undefined {
  const text = raw.trim();
  if (SINGLE_EMAIL_RE.test(text)) return { address: text, name: '', header: text };
  const canonical = extractCanonicalEmailAddress(text);
  if (!canonical) return undefined;
  const open = findTopLevelAngleOpen(text);
  if (open === -1) return { address: canonical, name: '', header: canonical };
  const address = text.slice(open + 1, text.indexOf('>', open)).trim();
  const prefix = text.slice(0, open).trim();
  // `a@x.example, Ann <ann@y.example>` names two people
  const unquoted = prefix.replace(/"(?:\\.|[^"\\])*"/g, '');
  if (address.toLowerCase() !== canonical || (/[,;]/.test(unquoted) && unquoted.includes('@'))) return undefined;
  const name = unquoteDisplayPrefix(prefix);
  return { address, name, header: formatMailbox(name, address) };
}

/**
 * RFC 2047 §5/§6.2-safe address header formatter:
 * extracts canonical addr-spec from the RAW header BEFORE RFC 2047 decoding,
 * decodes ONLY the display name, and quotes decoded display names containing RFC 5322 specials
 * so decoded text can never spoof `<addr>` or `(...)` comments even if re-parsed downstream.
 */
export function formatDecodedAddressHeader(rawHeader: string): string {
  const cleanRaw = sanitizeInboundHeader(rawHeader);
  if (!cleanRaw) return '';
  if (!cleanRaw.includes('=?')) {
    return cleanRaw;
  }
  const canonical = extractCanonicalEmailAddress(cleanRaw);
  if (canonical) {
    const ltIdx = findTopLevelAngleOpen(cleanRaw);
    if (ltIdx !== -1) {
      const rawDisplay = cleanRaw.slice(0, ltIdx).trim();
      if (!rawDisplay) return `<${canonical}>`;
      const decodedDisplay = sanitizeInboundHeader(decodeRfc2047(unquoteDisplayPrefix(rawDisplay)));
      return decodedDisplay ? formatMailbox(decodedDisplay, canonical) : `<${canonical}>`;
    }
    return canonical;
  }
  const decoded = sanitizeInboundHeader(decodeRfc2047(cleanRaw));
  if (!decoded) return '';
  if (RFC5322_DISPLAY_SPECIALS_RE.test(decoded)) {
    const escaped = decoded.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return decoded;
}

export function isImapBufferLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /exceeded (?:max length|size limit|buffer limit)/i.test(msg);
}

export function isBoundedJsonOversizeOrParseError(err: unknown): boolean {
  if (err instanceof SyntaxError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /exceeded \d+ byte limit/i.test(msg);
}

/** Checks an attachment. `hide` takes out of its name what may not be sent or kept; by default everything secret. */
export function validateAttachmentSize(
  att: MimeAttachmentSpec,
  extraSecrets?: readonly string[],
  hide?: (text: string) => string,
): {
  readonly filename: string;
  readonly contentType: string;
  readonly cleanB64: string;
  readonly sizeBytes: number;
} {
  const rawFilename = assertNoHeaderInjection(att.filename, 'attachment filename');
  const filename = sanitizeMimeFilename(redactLocalText(rawFilename, extraSecrets));
  const contentType = sanitizeMimeContentType(assertNoHeaderInjection(att.contentType || 'application/octet-stream', 'attachment content-type'));
  if (/\0/.test(att.contentBase64)) {
    throw new Error(`Email attachment "${filename}" contains invalid control characters in base64 content`);
  }
  const cleanB64 = att.contentBase64.replace(/\s+/g, '');
  if (cleanB64.length > 0 && (cleanB64.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleanB64))) {
    throw new Error(`Email attachment "${filename}" contains invalid base64 content`);
  }
  // Reject oversized attachments BEFORE allocating decoded buffer, transmitting, or writing to SQLite
  const maxBase64Chars = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 4;
  if (cleanB64.length > maxBase64Chars) {
    throw new Error(`Email attachment "${filename}" exceeds maximum allowed size (${MAX_ATTACHMENT_BYTES} bytes)`);
  }
  const sizeBytes = Buffer.from(cleanB64, 'base64').byteLength;
  if (sizeBytes > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Email attachment "${filename}" exceeds maximum allowed size (${MAX_ATTACHMENT_BYTES} bytes)`);
  }
  return { filename: hide ? sanitizeMimeFilename(hide(rawFilename)) : filename, contentType, cleanB64, sizeBytes };
}

export function validateAttachmentsBatch(
  attachments: readonly MimeAttachmentSpec[],
  extraSecrets?: readonly string[],
  hide?: (text: string) => string,
): Array<{
  readonly filename: string;
  readonly contentType: string;
  readonly cleanB64: string;
  readonly sizeBytes: number;
}> {
  if (attachments.length > MAX_ATTACHMENTS_PER_EMAIL) {
    throw new Error(`Too many email attachments (${attachments.length}; maximum allowed is ${MAX_ATTACHMENTS_PER_EMAIL})`);
  }
  const validated: Array<{
    readonly filename: string;
    readonly contentType: string;
    readonly cleanB64: string;
    readonly sizeBytes: number;
  }> = [];
  let totalBytes = 0;
  for (const att of attachments) {
    const v = validateAttachmentSize(att, extraSecrets, hide);
    totalBytes += v.sizeBytes;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new Error(
        `Aggregate email attachments exceed maximum allowed total size (${MAX_TOTAL_ATTACHMENT_BYTES} bytes)`,
      );
    }
    validated.push(v);
  }
  return validated;
}

export function normalizeEmailSessionId(sessionId?: string): string | undefined {
  if (sessionId === undefined) return undefined;
  const trimmed = sessionId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
