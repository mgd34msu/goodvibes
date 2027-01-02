import type * as net from 'node:net';
import type * as tls from 'node:tls';
import { partHasLineBreak, partsNotRead, type OutsideKey, type PdfQuestion, type ShareList } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ReadApart } from '@goodvibes/kernel';
import type { UntrustedContentLedger } from '@goodvibes/policy';
import { Pace, type DnsLookupFn } from '@goodvibes/sandbox';
import type { EmailAccountRecord, EmailSecretStorePort } from './accounts.ts';
import type { FileOpenings } from './attachment-sessions.ts';
import {
  extractCanonicalEmailAddress,
  type InboundTriageNotice,
} from './inbound-supervisor.ts';
import type { WriteInSteps } from './attachment-store.ts';
import { addressOnTheWay, sameForAddress } from './mail-address.ts';
import {
  decodeRfc2047,
  sanitizeMimeContentType,
  sanitizeMimeFilename,
  type FileContent,
  type MimeAttachmentSpec,
  type OutgoingFile,
} from './mime.ts';
import type { ListedAttachment } from './received-attachments.ts';

/** `archive` is received mail that Gmail does not have in the inbox (any more). */
export const EMAIL_FOLDERS = ['inbox', 'sent', 'drafts', 'archive'] as const;
export type EmailFolder = (typeof EMAIL_FOLDERS)[number];

/** Whether a stored mail holds text by others: everything fetched, because an own mail can quote one. */
export function isForeignMail(row: { readonly id: string; readonly folder: string }): boolean {
  return row.folder === 'inbox' || row.folder === 'archive' || row.id.startsWith('ext_');
}

export interface EmailMessageRecord {
  readonly id: string;
  readonly folder: EmailFolder;
  readonly fromAddr: string;
  readonly toAddr: string;
  /** Where answers go when the mail wants them somewhere else than at its sender. */
  readonly replyTo?: string | undefined;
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
  readonly attachments?: readonly ListedAttachment[] | undefined;
  /** Only of a mail that is read: whether its mail server has not sent all of its text or said what is attached. */
  readonly isIncomplete?: boolean | undefined;
  /** Of a draft: it was sent, and it is not known whether it went out. */
  readonly mayBeOut?: boolean | undefined;
  /** Of a sent mail: why its mail account could not get a copy of it yet. */
  readonly noCopyBecause?: string | undefined;
}

export interface StoredEmailAttachment extends ListedAttachment {
  readonly contentBase64: string;
}

/** An attachment with the file itself, or one piece of it. */
export interface AttachmentPiece extends StoredEmailAttachment {
  /** Where the next piece begins, when this is not the last. */
  readonly nextOffset?: number | undefined;
}

export type EmailSenderFn = (msg: {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly inReplyTo?: string | undefined;
  readonly references?: readonly string[] | undefined;
  readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
}) => Promise<{ readonly messageId: string }>;

/** A mail that has just come into an inbox. */
export interface MailThatCameIn {
  readonly id: string;
  readonly accountId: string;
  readonly fromAddr: string;
  readonly subject: string;
  /** Where its text begins; the whole of it when it isn't very long. */
  readonly text: string;
  readonly receivedAt: number;
  /** When it came into the mailbox, where that is known. `receivedAt` can be what its sender says. */
  readonly arrivedAt?: number | undefined;
  readonly messageId?: string | undefined;
}

export interface EmailTransportOptions {
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly vaultSecretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  /** What is known of a key, or of what a reference leads to, that another password manager keeps, without waiting for that one. */
  readonly outsideKey?: ((key: string) => OutsideKey | undefined) | undefined;
  /** Calls `listener` when `outsideKey` can say something else than before, until what it returns is called. */
  readonly onOutsideKeys?: ((listener: () => void) => () => void) | undefined;
  readonly secretStore?: EmailSecretStorePort | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly onTriageNotice?: ((notice: InboundTriageNotice) => void) | undefined;
  /**
   * Gets the connected accounts at the start, whenever they change, and when the module ends. `inSettings` is the address
   * of the mailbox set up in the settings, or what else stands for it on every machine that has it.
   */
  readonly onAccounts?: ((accounts: readonly EmailAccountRecord[], inSettings?: string) => void) | undefined;
  /** Called after stored mails were added, changed or taken away, once for all that happens in one go. */
  readonly onMailsChanged?: (() => void) | undefined;
  /** Gets each mail that comes into an inbox, once. Those that were there when it was connected are none of them. */
  readonly onMailCameIn?: ((mail: MailThatCameIn) => void) | undefined;
  readonly pollIntervalMs?: number | undefined;
  /** Resolves when the start is over. The mailboxes are asked for the first time then. */
  readonly whenStarted?: (() => Promise<void>) | undefined;
  readonly imapSocketFactory?: ((host: string, port: number) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly smtpSocketFactory?: ((host: string, port: number, implicitTls: boolean) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  /** Reads the text in an Office file; `undefined` when it is another kind of file. Fails with the reason when it can't be read. */
  readonly officeText?: ((filename: string, bytes: Uint8Array, signal?: AbortSignal) => Promise<string | undefined>) | undefined;
  /** Tells a viewer about a PDF, which it gets with `fetchFile` the first time. */
  readonly pdfAnswer?: ((attachmentId: string, fetchFile: () => Promise<Uint8Array>, question: PdfQuestion, signal?: AbortSignal) => Promise<object>) | undefined;
  /** Gives a viewer one page of a picture as PNG or JPEG. */
  readonly pictureAnswer?: ((attachmentId: string, fetchFile: () => Promise<Uint8Array>, page: number) => Promise<object>) | undefined;
  /** Nobody can open these files any more: their mail or its account is gone. Without ids, all of them, as the module ends. */
  readonly onFilesGone?: ((attachmentIds?: readonly string[]) => void) | undefined;
  /** The device whose call is being worked on. */
  readonly device?: (() => string) | undefined;
  /** Gets, at the start, which files are open where. */
  readonly onOpenings?: ((openings: FileOpenings) => void) | undefined;
  /** Writes much into the database, a small piece at a time. */
  readonly writeInSteps?: WriteInSteps | undefined;
  /** Does one large write, so that nothing else waits for the disk because of it. */
  readonly writeLarge?: ((write: () => void) => void) | undefined;
  /** Reads what takes long in a thread. */
  readonly readApart?: ReadApart | undefined;
  /** For what the other machines of the group are to have too. */
  readonly shareList?: ShareList | undefined;
}

export const VALID_FOLDERS: ReadonlySet<EmailFolder> = new Set(EMAIL_FOLDERS);
/** The first dot of the host with something in front is found without going back, for others write these headers. */
export const SINGLE_EMAIL_RE = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\][^\s@<>(),;:"\\.]*\.[^\s@<>(),;:"\\]+$/;
export const UNRESOLVED_MAIL_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
export const DISALLOWED_INTERNAL_MAIL_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:(?:secret|goodvibes):\/\/|(?:env|file):)/i;
export const ALLOWED_OP_MAIL_SECRET_REF_RE = /^op:\/\//i;

/** What only says where a user name or password is kept is sent to no mail server, and a line break in one could be a command. */
export function assertSignInIsRead(username: string, password: string): void {
  const parts = Object.entries({ username, password });
  const broken = parts.find(([, value]) => /[\r\n\0]/.test(value));
  if (broken) throw new Error(partHasLineBreak(broken[0]));
  const notRead = parts.filter(([, value]) => UNRESOLVED_MAIL_SECRET_REF_RE.test(value.trim()));
  if (notRead.length > 0) throw new Error(partsNotRead('this mailbox', notRead.map(([part]) => part)));
}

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

/** A person or a list a mail goes to. */
export interface Mailbox {
  /** As it was written, which is how it is shown. */
  readonly address: string;
  /** What a mail service is told. */
  readonly sentTo: string;
  readonly name: string;
  /** The name and the address as they were written. */
  readonly header: string;
}

/**
 * What an address header consists of: names in quotes and names written in other letters, in which no sign means anything
 * for the header around them, plain letters, and single signs. It can name thousands of people.
 */
const HEADER_PIECES = /"[^"\\]*(?:\\.[^"\\]*)*"|=\?[^?\s]+\?[bq]\?[^?\s]*\?=|\\.|[^"\\=()<>,;:@]+|[^]/gi;

/**
 * The entries of an address header, one per person. `Example, Ann <ann@x.example>` is one, for the comma belongs to the
 * name, and of a group (`Team: a@x.example, b@y.example;`) there is one per member. Others write these headers, so an
 * entry is never looked through a second time.
 */
function splitAddresses(header: string): string[] {
  const entries: string[] = [];
  let entry = '';
  let isBlank = true;
  let hasAddress = false;
  let isInAngles = false;
  let commentDepth = 0;
  const begin = (): void => {
    entry = '';
    isBlank = true;
    hasAddress = false;
  };
  const end = (): void => {
    if (!isBlank) entries.push(entry.trim());
    begin();
  };
  for (const [piece] of header.matchAll(HEADER_PIECES)) {
    if (piece === '(') commentDepth += 1;
    else if (commentDepth > 0) commentDepth -= piece === ')' ? 1 : 0;
    else if (piece === '<' || piece === '>') isInAngles = piece === '<';
    else if (!isInAngles && (piece === ';' || (piece === ',' && (hasAddress || isBlank)))) {
      end();
      continue;
    } else if (!isInAngles && piece === ':') {
      begin();
      continue;
    }
    entry += piece;
    isBlank &&= piece.trim() === '';
    hasAddress ||= piece === '@' || piece === '\\@';
  }
  end();
  return entries;
}

/** One person, given as `name@host` or `Name <name@host>`; undefined for anything else. */
function parseMailbox(entry: string): Mailbox | undefined {
  const mailbox = (address: string, name = ''): Mailbox | undefined => {
    const sentTo = addressOnTheWay(address);
    return sentTo === undefined ? undefined : { address, sentTo, name, header: formatMailbox(name, address) };
  };
  if (SINGLE_EMAIL_RE.test(entry)) return mailbox(entry);
  const canonical = extractCanonicalEmailAddress(entry);
  if (!canonical) return undefined;
  const open = findTopLevelAngleOpen(entry);
  if (open === -1) return mailbox(canonical);
  const address = entry.slice(open + 1, entry.indexOf('>', open)).trim();
  if (address.toLowerCase() !== canonical) return undefined;
  return mailbox(address, unquoteDisplayPrefix(entry.slice(0, open)));
}

/** Each address once. */
function eachOnce(mailboxes: readonly Mailbox[]): Mailbox[] {
  const known = new Set<string>();
  return mailboxes.filter((m) => known.size < known.add(m.sentTo.toLowerCase()).size);
}

const headerOf = (mailboxes: readonly Mailbox[]): string => mailboxes.map((m) => m.header).join(', ');

/** Everyone a mail goes to, given as one or several addresses with commas between them. */
export function parseRecipients(raw: string): { readonly mailboxes: readonly Mailbox[]; readonly header: string } {
  const mailboxes = splitAddresses(raw).map((entry) => {
    const mailbox = parseMailbox(entry);
    if (!mailbox) throw new Error(`Invalid recipient email: "${entry}"`);
    return mailbox;
  });
  if (mailboxes.length === 0) throw new Error(`Invalid recipient email: "${raw}"`);
  const each = eachOnce(mailboxes);
  return { mailboxes: each, header: headerOf(each) };
}

/** Where a mail wants its answers to go, by its `Reply-To`; undefined when it doesn't say, or names only its sender. */
export function replyAddresses(replyTo: string | undefined, from: string): string | undefined {
  const mailboxes = eachOnce(splitAddresses(sanitizeInboundHeader(replyTo ?? ''))
    .flatMap((entry) => parseMailbox(formatDecodedAddressHeader(entry)) ?? []));
  const isSender = mailboxes.length === 1 && mailboxes[0]!.sentTo.toLowerCase() === sameForAddress(extractCanonicalEmailAddress(from));
  return mailboxes.length > 0 && !isSender ? headerOf(mailboxes) : undefined;
}

/** An address header from the names and addresses a mail service gives one by one. */
export function addressHeader(people: ReadonlyArray<{ readonly name?: string | undefined; readonly address?: string | undefined }>): string {
  return people.flatMap(({ name = '', address = '' }) => (
    address ? [formatMailbox(name.trim() === address ? '' : name.trim(), address)] : []
  )).join(', ');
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
  const entries = splitAddresses(cleanRaw);
  if (entries.length > 1) return entries.map(formatDecodedAddressHeader).join(', ');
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

/** A file with its name and kind as they can stand in a mail. How large it may be is up to the mail service it goes out through. */
export function outgoingFile({ filename, contentType, sizeBytes, read }: OutgoingFile): OutgoingFile {
  return {
    filename: sanitizeMimeFilename(assertNoHeaderInjection(filename, 'attachment filename')),
    contentType: sanitizeMimeContentType(assertNoHeaderInjection(contentType || 'application/octet-stream', 'attachment content-type')),
    sizeBytes,
    read,
  };
}

/** What is in a file that lies in memory. */
export const inMemory = (bytes: Uint8Array): FileContent => ({
  sizeBytes: bytes.length,
  read: (from, to) => bytes.subarray(from, to),
});

const BASE64_STEP_CHARS = 1024 * 1024;

/** Reads a file that is given as base64 text, a part of it with each step. */
function* readingOf({ filename, contentType, contentBase64 }: MimeAttachmentSpec): Generator<void, OutgoingFile> {
  const bytes = Buffer.allocUnsafe(Math.ceil(contentBase64.length / 4) * 3);
  let size = 0;
  let held = '';
  for (let at = 0; at < contentBase64.length; at += BASE64_STEP_CHARS) {
    const text = held + contentBase64.slice(at, at + BASE64_STEP_CHARS).replace(/\s+/g, '');
    const isLast = at + BASE64_STEP_CHARS >= contentBase64.length;
    // The four characters that come last can hold the end.
    const end = isLast ? text.length : Math.max(0, Math.ceil(text.length / 4) - 1) * 4;
    if (end % 4 !== 0 || !(isLast ? /^[A-Za-z0-9+/]*={0,2}$/ : /^[A-Za-z0-9+/]*$/).test(text.slice(0, end))) {
      throw new Error(`Email attachment "${filename}" contains invalid base64 content`);
    }
    size += bytes.write(text.slice(0, end), size, 'base64');
    held = text.slice(end);
    yield;
  }
  return outgoingFile({ filename, contentType, ...inMemory(bytes.subarray(0, size)) });
}

export function readAttachment(spec: MimeAttachmentSpec): OutgoingFile {
  const reading = readingOf(spec);
  for (;;) {
    const step = reading.next();
    if (step.done) return step.value;
  }
}

/** The same for one that can be large, with everything else going on in between. */
export async function readLargeAttachment(spec: MimeAttachmentSpec): Promise<OutgoingFile> {
  const reading = readingOf(spec);
  const pace = new Pace();
  for (;;) {
    const step = reading.next();
    if (step.done) return step.value;
    if (pace.isDue()) await pace.rest();
  }
}

export function normalizeEmailSessionId(sessionId?: string): string | undefined {
  if (sessionId === undefined) return undefined;
  const trimmed = sessionId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
