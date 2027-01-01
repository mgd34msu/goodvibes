/** A message as Claude gets it: its text, with the pictures and PDF documents that still fit into the conversation. */
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AttachmentRecord } from '@goodvibes/contracts';
import { attachedImages, type DriverAttachedSize } from '@goodvibes/driver-core';

/** How many pages each attached PDF has. One that is missing goes only by its path. */
export type PdfPageCounts = ReadonlyMap<AttachmentRecord, number>;

/** Opens a PDF to count its pages. Fails when it cannot be opened. */
export type CountPdfPages = (bytes: Uint8Array, signal?: AbortSignal) => Promise<number>;

export interface ClaudePrompt {
  readonly text: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
  readonly pdfPages?: PdfPageCounts | undefined;
}

type PromptContent = SDKUserMessage['message']['content'];
type AttachedBlock = Extract<Exclude<PromptContent, string>[number], { readonly type: 'image' | 'document' }>;

/** The service takes 32 MB a request, and each request carries the whole conversation. */
const MAX_CONVERSATION_BYTES = 28 * 1024 * 1024;
const MAX_CONVERSATION_PDF_PAGES = 100;
const MAX_PDF_BYTES = 20 * 1024 * 1024;
/** What a block takes besides its data. */
const BLOCK_BYTES = 128;
const PICTURE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

const NOTHING: DriverAttachedSize = { bytes: 0, pages: 0 };

function sum(a: DriverAttachedSize, b: DriverAttachedSize): DriverAttachedSize {
  return { bytes: a.bytes + b.bytes, pages: a.pages + b.pages };
}

/** `size` without `part`, and what is left of `part` when it was the greater one. */
function take(size: DriverAttachedSize, part: DriverAttachedSize): readonly [left: DriverAttachedSize, rest: DriverAttachedSize] {
  return [
    { bytes: Math.max(0, size.bytes - part.bytes), pages: Math.max(0, size.pages - part.pages) },
    { bytes: Math.max(0, part.bytes - size.bytes), pages: Math.max(0, part.pages - size.pages) },
  ];
}

/** Counts what a conversation carries in each request. */
export class ClaudeAttachmentBudget {
  /** What was there when Claude last began to shorten the conversation, and what has come since. */
  private early: DriverAttachedSize = NOTHING;
  private late: DriverAttachedSize;
  private isCompacting = false;

  constructor(used: DriverAttachedSize = NOTHING) {
    this.late = { bytes: used.bytes, pages: used.pages };
  }

  get used(): DriverAttachedSize {
    return sum(this.early, this.late);
  }

  addText(text: string): void {
    this.late = sum(this.late, { bytes: JSON.stringify(text).length, pages: 0 });
  }

  /** Counts a block; false when it does not fit, and then it does not count. */
  add(base64Length: number, pages = 0): boolean {
    const size: DriverAttachedSize = { bytes: base64Length + BLOCK_BYTES, pages };
    const total = sum(this.used, size);
    if (total.bytes > MAX_CONVERSATION_BYTES || total.pages > MAX_CONVERSATION_PDF_PAGES) return false;
    this.late = sum(this.late, size);
    return true;
  }

  /** Takes out a message Claude has not read, which is always one of the last. */
  release(size: DriverAttachedSize): void {
    const [late, rest] = take(this.late, size);
    this.late = late;
    [this.early] = take(this.early, rest);
  }

  compactionStarted(): void {
    // Claude Code can say it more than once for the same shortening.
    if (this.isCompacting) return;
    this.isCompacting = true;
    this.early = this.used;
    this.late = NOTHING;
  }

  /** `keepsPart`: Claude left some of the messages as they were, and nobody says how much they carry. */
  compactionEnded(isDone: boolean, keepsPart = false): void {
    this.isCompacting = false;
    if (isDone && !keepsPart) this.early = NOTHING;
  }
}

/** The pages of the attached PDFs, to be known before `claudePromptContent` is asked. `signal`: the message goes nowhere any more. */
export async function pdfPagesOf(attachments: readonly AttachmentRecord[] | undefined, count: CountPdfPages | undefined, signal: AbortSignal): Promise<PdfPageCounts> {
  const pages = new Map<AttachmentRecord, number>();
  for (const attachment of attachments ?? []) {
    const { dataBase64, mimeType } = attachment;
    if (!dataBase64 || mimeType.split(';', 1)[0]?.trim().toLowerCase() !== 'application/pdf') continue;
    const bytes = Buffer.from(dataBase64, 'base64');
    if (bytes.length > MAX_PDF_BYTES) continue;
    const said = pdfPageCount(bytes);
    const counted = said === 'packed' ? await count?.(bytes, signal).catch(() => undefined) : said;
    if (counted !== undefined) pages.set(attachment, counted);
  }
  return pages;
}

export function claudePromptContent(prompt: ClaudePrompt, budget: ClaudeAttachmentBudget): PromptContent {
  const { text, attachments = [], pdfPages } = prompt;
  budget.addText(text);
  // Pictures first: Claude can read a document from its file, and a picture less well.
  const pictures = attachments.map((attachment) => pictureBlock(attachment, budget));
  const blocks = attachments.flatMap((attachment, i) => pictures[i] ?? documentBlock(attachment, pdfPages?.get(attachment), budget) ?? []);
  if (blocks.length === 0) return text;
  return [...blocks, ...(text ? [{ type: 'text' as const, text }] : [])];
}

function pictureBlock(attachment: AttachmentRecord, budget: ClaudeAttachmentBudget): AttachedBlock | undefined {
  const [picture] = attachedImages([attachment]);
  const type = PICTURE_TYPES.find((known) => known === picture?.mimeType);
  if (!picture || !type || !budget.add(picture.dataBase64.length)) return undefined;
  return { type: 'image', source: { type: 'base64', media_type: type, data: picture.dataBase64 } };
}

function documentBlock({ dataBase64: data }: AttachmentRecord, pages: number | undefined, budget: ClaudeAttachmentBudget): AttachedBlock | undefined {
  if (!data || pages === undefined || !budget.add(data.length, pages)) return undefined;
  return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
}

const MAX_PDF_WORD = 64;
const PDF_SPACE: ReadonlySet<number> = new Set(Buffer.from('\0\t\n\f\r ', 'latin1'));
const PDF_DELIMITER: ReadonlySet<number> = new Set(Buffer.from('()<>[]{}/%', 'latin1'));
/** With one of these the pages cannot be counted without unpacking or merging the file. */
const PDF_PACKED: ReadonlySet<string> = new Set(['/ObjStm', '/XRef', '/Prev']);

const OPEN = 0x28;
const CLOSE = 0x29;
const BACKSLASH = 0x5c;
const PERCENT = 0x25;
const SLASH = 0x2f;
const LESS = 0x3c;
const GREATER = 0x3e;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/** The words of a PDF file, without comments and without what its strings and streams hold. */
class PdfWords {
  private at = 0;
  /** The file does not follow the rules, so nothing it says counts. */
  isBroken = false;

  constructor(private readonly bytes: Buffer) {}

  /** The next word; a string gives only its bracket, and the end of the file an empty word. */
  next(): string {
    const { bytes } = this;
    while (this.at < bytes.length) {
      const byte = bytes[this.at]!;
      if (PDF_SPACE.has(byte)) {
        this.at += 1;
      } else if (byte === PERCENT) {
        while (this.at < bytes.length && bytes[this.at] !== LINE_FEED && bytes[this.at] !== CARRIAGE_RETURN) this.at += 1;
      } else if (byte === OPEN) {
        return this.string();
      } else if (byte === LESS || byte === GREATER) {
        return this.angle(byte);
      } else if (byte !== SLASH && PDF_DELIMITER.has(byte)) {
        this.at += 1;
        return byte === CLOSE ? this.broken() : String.fromCharCode(byte);
      } else {
        return this.word();
      }
    }
    return '';
  }

  private broken(): string {
    this.isBroken = true;
    this.at = this.bytes.length;
    return '';
  }

  private string(): string {
    let depth = 0;
    for (; this.at < this.bytes.length; this.at += 1) {
      const byte = this.bytes[this.at];
      if (byte === BACKSLASH) this.at += 1;
      else if (byte === OPEN) depth += 1;
      else if (byte === CLOSE) depth -= 1;
      if (depth === 0) {
        this.at += 1;
        return '(';
      }
    }
    return this.broken();
  }

  private angle(byte: number): string {
    if (this.bytes[this.at + 1] === byte) {
      this.at += 2;
      return byte === LESS ? '<<' : '>>';
    }
    const end = byte === LESS ? this.bytes.indexOf(GREATER, this.at) : -1;
    if (end < 0) return this.broken();
    this.at = end + 1;
    return '<';
  }

  private word(): string {
    const start = this.at;
    this.at += 1;
    while (this.at < this.bytes.length && !PDF_SPACE.has(this.bytes[this.at]!) && !PDF_DELIMITER.has(this.bytes[this.at]!)) this.at += 1;
    if (this.at - start > MAX_PDF_WORD) return this.broken();
    const word = this.bytes.toString('latin1', start, this.at);
    // A name can spell each of its letters as a number.
    if (word.startsWith('/')) return word.replace(/#([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
    if (word === 'stream') {
      const end = this.bytes.indexOf('endstream', this.at, 'latin1');
      if (end < 0) return this.broken();
      this.at = end;
    }
    return word;
  }
}

/**
 * How many pages a PDF has, when its page tree can be read as it stands, and `packed` when it has to be opened for that.
 * Undefined for a file that the service refuses, as it does every encrypted one: with it in the conversation, nothing else would get through either.
 */
export function pdfPageCount(bytes: Buffer): number | 'packed' | undefined {
  const end = bytes.lastIndexOf('%%EOF');
  if (bytes.toString('latin1', 0, 5) !== '%PDF-' || end < 0 || end < bytes.length - 1_024) return undefined;
  const words = new PdfWords(bytes);
  const kinds = new Set<string>();
  let pages = 0;
  let largestCount = 0;
  let isPacked = false;
  let isOdd = false;
  let word = words.next();
  while (word !== '') {
    if (word === '/Encrypt') return undefined;
    isPacked ||= PDF_PACKED.has(word);
    if (word === '/Type') {
      word = words.next();
      isOdd ||= !word.startsWith('/');
      kinds.add(word);
      if (word === '/Page') pages += 1;
      // The kind can be one that is packed.
      continue;
    }
    if (word === '/Kids') {
      word = words.next();
      isOdd ||= word !== '[';
      continue;
    }
    if (word === '/Count') {
      const counted = words.next();
      isOdd ||= !/^[+-]?\d+$/u.test(counted);
      largestCount = Math.max(largestCount, Number(counted) || 0);
      word = words.next();
      // Two numbers in a row refer to an object that holds the count.
      isOdd ||= /^\d+$/u.test(word);
      continue;
    }
    word = words.next();
  }
  if (words.isBroken) return undefined;
  if (isPacked) return 'packed';
  return !isOdd && kinds.has('/Catalog') && kinds.has('/Pages') && pages > 0 && pages === largestCount ? pages : undefined;
}
