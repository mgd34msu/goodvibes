import { safeAtob } from './safe-browser.ts';

export type DocumentArtifactKind = 'pdf' | 'docx' | 'xlsx' | 'pptx';

export const OFFICE_MIME_TYPES: Readonly<Record<Exclude<DocumentArtifactKind, 'pdf'>, string>> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 500;
const MAX_ZIP_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_ZIP_RATIO = 100;
const MAX_PDF_PAGES = 200;
const MAX_PDF_TOTAL_INFLATED_BYTES = 24 * 1024 * 1024;
const MAX_PDF_INFLATE_RATIO = 100;
const MAX_PDF_CONTENT_REFS_PER_PAGE = 256;
const MAX_PDF_TOTAL_EXTRACTED_CHARS = 8 * 1024 * 1024;
const MAX_PDF_TOTAL_LINES = 50_000;
const MAX_TABLE_ROWS = 500;
const MAX_TABLE_COLS = 64;

export class DocumentSafetyLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentSafetyLimitError';
  }
}

export interface ParsedPdfPage {
  readonly pageNumber: number;
  readonly width: number;
  readonly height: number;
  readonly lines: readonly string[];
}

export interface ParsedPdfDocument {
  readonly kind: 'pdf';
  readonly version: string;
  readonly pages: readonly ParsedPdfPage[];
}

export type DocxBlock =
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'table'; readonly rows: readonly (readonly string[])[] };

export interface ParsedDocxDocument {
  readonly kind: 'docx';
  readonly blocks: readonly DocxBlock[];
}

export interface ParsedXlsxSheet {
  readonly name: string;
  readonly rows: readonly (readonly string[])[];
}

export interface ParsedXlsxDocument {
  readonly kind: 'xlsx';
  readonly sheets: readonly ParsedXlsxSheet[];
}

export interface ParsedPptxSlide {
  readonly index: number;
  readonly title: string;
  readonly paragraphs: readonly string[];
}

export interface ParsedPptxDocument {
  readonly kind: 'pptx';
  readonly slides: readonly ParsedPptxSlide[];
}

export type ParsedDocumentArtifact =
  | ParsedPdfDocument
  | ParsedDocxDocument
  | ParsedXlsxDocument
  | ParsedPptxDocument;

export function detectDocumentKind(mimeType?: string, filename?: string): DocumentArtifactKind | null {
  const mime = (mimeType ?? '').trim().toLowerCase();
  const name = (filename ?? '').trim().toLowerCase();
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (mime === OFFICE_MIME_TYPES.docx || name.endsWith('.docx')) return 'docx';
  if (mime === OFFICE_MIME_TYPES.xlsx || name.endsWith('.xlsx')) return 'xlsx';
  if (mime === OFFICE_MIME_TYPES.pptx || name.endsWith('.pptx')) return 'pptx';
  return null;
}

export function getDocumentMimeType(kind: DocumentArtifactKind): string {
  return kind === 'pdf' ? 'application/pdf' : OFFICE_MIME_TYPES[kind];
}

const MAX_BASE64_CHARS = Math.ceil((MAX_DOCUMENT_BYTES * 4) / 3) + 128;

export function decodeBase64Bytes(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  const dataUriMatch = /^data:[^;,]*;base64,([\s\S]+)$/i.exec(trimmed);
  const candidate = dataUriMatch ? (dataUriMatch[1] ?? '') : trimmed;
  if (!candidate) return null;
  // Reject wildly oversized inputs before whitespace stripping or base64 decoding
  if (candidate.length > MAX_BASE64_CHARS * 2) return null;
  const b64 = candidate.replace(/\s+/g, '');
  if (!b64 || b64.length > MAX_BASE64_CHARS) return null;
  const decoded = safeAtob(b64);
  if (decoded === null || decoded.length > MAX_DOCUMENT_BYTES) return null;
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) {
    bytes[i] = decoded.charCodeAt(i);
  }
  return bytes;
}

export function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, ent: string) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    if (ent.startsWith('#')) {
      const cp = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    }
    return '';
  });
}

async function inflateStreamBytes(
  compressed: Uint8Array,
  format: 'deflate' | 'deflate-raw',
  maxOutputBytes: number,
): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('DecompressionStream unavailable in current runtime');
  }
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const writePromise = writer.write(copy).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxOutputBytes) {
          await reader.cancel().catch(() => {});
          throw new DocumentSafetyLimitError(`Decompressed stream exceeds safety cap (${maxOutputBytes} bytes)`);
        }
        chunks.push(value);
      }
    }
  } finally {
    await writePromise.catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function isSafeZipEntryPath(name: string): boolean {
  if (!name || name.includes('\0') || name.startsWith('/') || name.startsWith('\\')) return false;
  if (name.includes('\\')) return false;
  const parts = name.split('/');
  for (const part of parts) {
    if (part === '..') return false;
  }
  return true;
}

/**
 * Hardened pure-TS ZIP archive reader for OOXML packages (`.docx`, `.xlsx`, `.pptx`)
 * enforcing entry-count, size, compression-ratio, and path-traversal limits.
 */
export async function parseSafeZipArchive(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
    throw new Error('Document exceeds 16 MB safety limit');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const files = new Map<string, Uint8Array>();

  // Locate End of Central Directory (EOCD) record (0x06054b50)
  let eocdOffset = -1;
  const searchStart = Math.max(0, bytes.byteLength - 65_557);
  for (let i = bytes.byteLength - 22; i >= searchStart; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid Office archive: missing ZIP end-of-central-directory record');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`Archive contains too many entries (${totalEntries} > ${MAX_ZIP_ENTRIES})`);
  }
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new Error('Invalid Office archive: central directory out of bounds');
  }

  let cursor = cdOffset;
  let totalUncompressed = 0;
  let actualTotalInflated = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > bytes.byteLength || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('Invalid Office archive: malformed central directory entry');
    }
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.byteLength) {
      throw new Error('Invalid Office archive: entry filename out of bounds');
    }
    const entryName = decoder.decode(bytes.subarray(nameStart, nameEnd));
    cursor = nameEnd + extraLen + commentLen;

    if (entryName.endsWith('/')) continue;
    if (!isSafeZipEntryPath(entryName)) {
      throw new Error(`Refused unsafe archive path: ${entryName}`);
    }
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`Archive entry "${entryName}" exceeds uncompressed size cap`);
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > MAX_ZIP_RATIO) {
      throw new Error(`Archive entry "${entryName}" rejected (suspicious compression ratio)`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw new Error('Archive total uncompressed size exceeds safety limit');
    }

    if (localHeaderOffset + 30 > bytes.byteLength || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid local file header for "${entryName}"`);
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Archive entry "${entryName}" data out of bounds`);
    }

    const remainingBudget = MAX_ZIP_TOTAL_BYTES - actualTotalInflated;
    if (remainingBudget <= 0) {
      throw new Error('Archive total decompressed size exceeds safety limit');
    }
    const slice = bytes.subarray(dataStart, dataEnd);
    if (method === 0) {
      if (slice.byteLength > MAX_ZIP_ENTRY_BYTES || slice.byteLength > remainingBudget) {
        throw new Error(`Archive entry "${entryName}" exceeds safety size limit`);
      }
      actualTotalInflated += slice.byteLength;
      files.set(entryName, slice);
    } else if (method === 8) {
      const entryCap = Math.min(MAX_ZIP_ENTRY_BYTES, remainingBudget);
      const inflated = await inflateStreamBytes(slice, 'deflate-raw', entryCap);
      if (inflated.byteLength / Math.max(1, compressedSize) > MAX_ZIP_RATIO) {
        throw new Error(`Archive entry "${entryName}" rejected (suspicious actual compression ratio)`);
      }
      actualTotalInflated += inflated.byteLength;
      if (actualTotalInflated > MAX_ZIP_TOTAL_BYTES) {
        throw new Error('Archive total decompressed size exceeds safety limit');
      }
      files.set(entryName, inflated);
    }
  }

  return files;
}

function readZipText(files: ReadonlyMap<string, Uint8Array>, path: string): string | null {
  const buf = files.get(path);
  if (!buf) return null;
  return new TextDecoder('utf-8', { fatal: false }).decode(buf);
}

function extractXmlTagTexts(xmlFragment: string, tagNamePattern: string): string {
  const re = new RegExp(`<${tagNamePattern}\\b[^>]*>([\\s\\S]*?)</${tagNamePattern}>`, 'gi');
  const parts: string[] = [];
  for (const m of xmlFragment.matchAll(re)) {
    const raw = m[1] ?? '';
    const cleaned = decodeXmlEntities(raw.replace(/<[^>]+>/g, ''));
    if (cleaned) parts.push(cleaned);
  }
  return parts.join('');
}

export async function parseDocxDocument(bytes: Uint8Array): Promise<ParsedDocxDocument> {
  const files = await parseSafeZipArchive(bytes);
  const docXml = readZipText(files, 'word/document.xml');
  if (!docXml) {
    throw new Error('Invalid DOCX document: missing word/document.xml');
  }
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i.exec(docXml);
  const bodyXml = bodyMatch ? (bodyMatch[1] ?? '') : docXml;
  const blocks: DocxBlock[] = [];

  // Match top-level paragraphs and tables in document order
  const tokenRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/gi;
  for (const match of bodyXml.matchAll(tokenRe)) {
    const chunk = match[0];
    if (chunk.toLowerCase().startsWith('<w:tbl')) {
      const rows: string[][] = [];
      for (const rowMatch of chunk.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gi)) {
        if (rows.length >= MAX_TABLE_ROWS) break;
        const cells: string[] = [];
        for (const cellMatch of (rowMatch[1] ?? '').matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gi)) {
          if (cells.length >= MAX_TABLE_COLS) break;
          cells.push(extractXmlTagTexts(cellMatch[1] ?? '', 'w:t').trim());
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        blocks.push({ kind: 'table', rows });
      }
    } else {
      const text = extractXmlTagTexts(chunk, 'w:t').trim();
      if (!text) continue;
      const headingMatch = /<w:pStyle\b[^>]*w:val="(?:Heading|Title)(\d)?"/i.exec(chunk);
      if (headingMatch) {
        const parsedLevel = headingMatch[1] ? Number.parseInt(headingMatch[1], 10) : 1;
        blocks.push({ kind: 'heading', level: Math.min(6, Math.max(1, parsedLevel)), text });
      } else {
        blocks.push({ kind: 'paragraph', text });
      }
    }
  }

  return { kind: 'docx', blocks };
}

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.toUpperCase().charCodeAt(i) - 64;
    if (code < 1 || code > 26) continue;
    idx = idx * 26 + code;
  }
  return Math.max(0, idx - 1);
}

export async function parseXlsxDocument(bytes: Uint8Array): Promise<ParsedXlsxDocument> {
  const files = await parseSafeZipArchive(bytes);
  const sharedStringsXml = readZipText(files, 'xl/sharedStrings.xml') ?? '';
  const sharedStrings: string[] = [];
  for (const siMatch of sharedStringsXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
    sharedStrings.push(extractXmlTagTexts(siMatch[1] ?? '', 't'));
  }

  const workbookXml = readZipText(files, 'xl/workbook.xml') ?? '';
  const sheetNames: string[] = [];
  for (const shMatch of workbookXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"[^>]*\/?>/gi)) {
    sheetNames.push(decodeXmlEntities(shMatch[1] ?? 'Sheet'));
  }

  const sheetPaths = [...files.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number.parseInt(/sheet(\d+)\.xml$/i.exec(a)?.[1] ?? '0', 10);
      const nb = Number.parseInt(/sheet(\d+)\.xml$/i.exec(b)?.[1] ?? '0', 10);
      return na - nb;
    });

  if (sheetPaths.length === 0) {
    throw new Error('Invalid XLSX workbook: no worksheets found');
  }

  const sheets: ParsedXlsxSheet[] = [];
  for (let sIdx = 0; sIdx < sheetPaths.length; sIdx += 1) {
    const xml = readZipText(files, sheetPaths[sIdx]!) ?? '';
    const rows: string[][] = [];
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      if (rows.length >= MAX_TABLE_ROWS) break;
      const rowCells: string[] = [];
      for (const cellMatch of (rowMatch[1] ?? '').matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
        const attrs = cellMatch[1] ?? '';
        const inner = cellMatch[2] ?? '';
        const refMatch = /\br="([A-Z]+)\d+"/i.exec(attrs);
        const typeMatch = /\bt="([^"]+)"/i.exec(attrs);
        const colIdx = refMatch?.[1] ? Math.min(MAX_TABLE_COLS - 1, columnLettersToIndex(refMatch[1])) : rowCells.length;
        const cellType = (typeMatch?.[1] ?? '').toLowerCase();
        let value = '';
        if (cellType === 's') {
          const idxRaw = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner)?.[1]?.trim() ?? '';
          const strIdx = Number.parseInt(idxRaw, 10);
          value = Number.isFinite(strIdx) && strIdx >= 0 ? (sharedStrings[strIdx] ?? '') : '';
        } else if (cellType === 'inlinestr') {
          value = extractXmlTagTexts(inner, 't');
        } else {
          const rawVal = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner)?.[1] ?? '';
          value = decodeXmlEntities(rawVal.trim());
        }
        while (rowCells.length <= colIdx) rowCells.push('');
        rowCells[colIdx] = value;
      }
      if (rowCells.some((c) => c.length > 0)) {
        rows.push(rowCells);
      }
    }
    sheets.push({
      name: sheetNames[sIdx] ?? `Sheet ${sIdx + 1}`,
      rows,
    });
  }

  return { kind: 'xlsx', sheets };
}

export async function parsePptxDocument(bytes: Uint8Array): Promise<ParsedPptxDocument> {
  const files = await parseSafeZipArchive(bytes);
  const slidePaths = [...files.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number.parseInt(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? '0', 10);
      const nb = Number.parseInt(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? '0', 10);
      return na - nb;
    });

  if (slidePaths.length === 0) {
    throw new Error('Invalid PPTX presentation: no slides found');
  }

  const slides: ParsedPptxSlide[] = [];
  for (let i = 0; i < slidePaths.length; i += 1) {
    const xml = readZipText(files, slidePaths[i]!) ?? '';
    const paragraphs: string[] = [];
    for (const pMatch of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi)) {
      const text = extractXmlTagTexts(pMatch[1] ?? '', 'a:t').trim();
      if (text) paragraphs.push(text);
    }
    const title = paragraphs[0] ?? `Slide ${i + 1}`;
    slides.push({
      index: i + 1,
      title,
      paragraphs: paragraphs.length > 1 ? paragraphs.slice(1) : paragraphs,
    });
  }

  return { kind: 'pptx', slides };
}

function decodePdfLiteralString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    i += 1;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === '(' || next === ')' || next === '\\') out += next;
    else if (next >= '0' && next <= '7') {
      let oct = next;
      if (i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7') {
        oct += raw[++i]!;
        if (i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7') {
          oct += raw[++i]!;
        }
      }
      out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
    } else if (next !== '\r' && next !== '\n') {
      out += next;
    }
  }
  return out;
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  let out = '';
  for (let i = 0; i < padded.length; i += 2) {
    out += String.fromCharCode(Number.parseInt(padded.slice(i, i + 2), 16));
  }
  return out;
}

function extractTextLinesFromPdfContent(
  content: string,
  maxLines = MAX_PDF_TOTAL_LINES,
  maxChars = MAX_PDF_TOTAL_EXTRACTED_CHARS,
): string[] {
  const lines: string[] = [];
  let totalChars = 0;
  const pushBoundedLine = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    totalChars += trimmed.length;
    if (lines.length + 1 > maxLines) {
      throw new DocumentSafetyLimitError(`PDF extracted line count exceeds safety limit (${maxLines} lines)`);
    }
    if (totalChars > maxChars) {
      throw new DocumentSafetyLimitError(`PDF extracted text exceeds safety limit (${maxChars} chars)`);
    }
    lines.push(trimmed);
  };

  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  for (const btMatch of content.matchAll(btRe)) {
    const block = btMatch[1] ?? '';
    let currentLine = '';
    let i = 0;
    while (i < block.length) {
      const ch = block[i]!;
      if (ch === '(') {
        let depth = 1;
        let lit = '';
        i += 1;
        while (i < block.length && depth > 0) {
          const c = block[i]!;
          if (c === '\\' && i + 1 < block.length) {
            lit += c + block[i + 1]!;
            i += 2;
            continue;
          }
          if (c === '(') depth += 1;
          else if (c === ')') {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
          lit += c;
          i += 1;
        }
        currentLine += decodePdfLiteralString(lit);
        if (totalChars + currentLine.length > maxChars) {
          throw new DocumentSafetyLimitError(`PDF extracted text exceeds safety limit (${maxChars} chars)`);
        }
        continue;
      }
      if (ch === '<' && block[i + 1] !== '<') {
        const end = block.indexOf('>', i + 1);
        if (end > i) {
          currentLine += decodePdfHexString(block.slice(i + 1, end));
          if (totalChars + currentLine.length > maxChars) {
            throw new DocumentSafetyLimitError(`PDF extracted text exceeds safety limit (${maxChars} chars)`);
          }
          i = end + 1;
          continue;
        }
      }
      if (block.startsWith('T*', i) || block.startsWith('Td', i) || block.startsWith('TD', i)) {
        if (currentLine.trim()) {
          pushBoundedLine(currentLine);
          currentLine = '';
        }
        i += 2;
        continue;
      }
      i += 1;
    }
    if (currentLine.trim()) {
      pushBoundedLine(currentLine);
    }
  }
  return lines;
}

/**
 * Self-hosted pure-TS PDF parser with FlateDecode stream decompression and
 * safe text extraction (zero external CDNs, zero HTML rendering).
 */
export async function parsePdfDocument(bytes: Uint8Array): Promise<ParsedPdfDocument> {
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) {
    throw new Error('PDF exceeds 16 MB safety limit');
  }
  const latin1 = new TextDecoder('latin1').decode(bytes);
  const headerMatch = /^%PDF-(\d+\.\d+)/.exec(latin1.slice(0, 32));
  if (!headerMatch) {
    throw new Error('Invalid PDF document: missing %PDF header');
  }
  const version = headerMatch[1] ?? '1.4';

  const objects = new Map<number, { readonly dict: string; readonly streamBytes?: Uint8Array | undefined }>();
  const objRe = /(\d+)\s+\d+\s+obj\b([\s\S]*?)endobj/g;
  for (const m of latin1.matchAll(objRe)) {
    const num = Number.parseInt(m[1] ?? '', 10);
    if (!Number.isFinite(num)) continue;
    const rawBody = m[2] ?? '';
    const streamIdx = rawBody.indexOf('stream');
    if (streamIdx >= 0) {
      const dict = rawBody.slice(0, streamIdx);
      const endStreamIdx = rawBody.lastIndexOf('endstream');
      if (endStreamIdx > streamIdx) {
        const matchStart = (m.index ?? 0) + m[0].indexOf(rawBody);
        let byteStart = matchStart + streamIdx + 'stream'.length;
        if (bytes[byteStart] === 0x0d && bytes[byteStart + 1] === 0x0a) byteStart += 2;
        else if (bytes[byteStart] === 0x0a || bytes[byteStart] === 0x0d) byteStart += 1;
        let byteEnd = matchStart + endStreamIdx;
        while (byteEnd > byteStart && (bytes[byteEnd - 1] === 0x0a || bytes[byteEnd - 1] === 0x0d)) {
          byteEnd -= 1;
        }
        objects.set(num, { dict, streamBytes: bytes.subarray(byteStart, byteEnd) });
        continue;
      }
    }
    objects.set(num, { dict: rawBody });
  }

  const extractedLinesCache = new Map<number, readonly string[]>();
  let totalInflatedBytes = 0;

  const decodeStreamLines = async (objNum: number): Promise<readonly string[]> => {
    const cached = extractedLinesCache.get(objNum);
    if (cached !== undefined) return cached;
    const obj = objects.get(objNum);
    if (!obj?.streamBytes) {
      const empty: readonly string[] = [];
      extractedLinesCache.set(objNum, empty);
      return empty;
    }
    let contentStr: string;
    if (/\/Filter\s*(?:\[\s*)?\/FlateDecode\b/.test(obj.dict)) {
      const remainingBudget = MAX_PDF_TOTAL_INFLATED_BYTES - totalInflatedBytes;
      if (remainingBudget <= 0) {
        throw new DocumentSafetyLimitError(
          `PDF total decompressed size exceeds safety limit (${MAX_PDF_TOTAL_INFLATED_BYTES} bytes)`,
        );
      }
      const entryCap = Math.min(MAX_ZIP_ENTRY_BYTES, remainingBudget);
      let inflated: Uint8Array;
      try {
        inflated = await inflateStreamBytes(obj.streamBytes, 'deflate', entryCap);
      } catch (err) {
        if (err instanceof DocumentSafetyLimitError) {
          throw err;
        }
        const empty: readonly string[] = [];
        extractedLinesCache.set(objNum, empty);
        return empty;
      }
      if (inflated.byteLength / Math.max(1, obj.streamBytes.byteLength) > MAX_PDF_INFLATE_RATIO) {
        throw new DocumentSafetyLimitError(
          `PDF object ${objNum} stream rejected (suspicious compression ratio)`,
        );
      }
      totalInflatedBytes += inflated.byteLength;
      if (totalInflatedBytes > MAX_PDF_TOTAL_INFLATED_BYTES) {
        throw new DocumentSafetyLimitError(
          `PDF total decompressed size exceeds safety limit (${MAX_PDF_TOTAL_INFLATED_BYTES} bytes)`,
        );
      }
      contentStr = new TextDecoder('latin1').decode(inflated);
    } else {
      contentStr = new TextDecoder('latin1').decode(obj.streamBytes);
    }
    const lines = extractTextLinesFromPdfContent(
      contentStr,
      MAX_PDF_TOTAL_LINES,
      MAX_PDF_TOTAL_EXTRACTED_CHARS,
    );
    extractedLinesCache.set(objNum, lines);
    return lines;
  };

  let totalExtractedChars = 0;
  let totalExtractedLines = 0;
  const pages: ParsedPdfPage[] = [];
  for (const [, obj] of objects) {
    if (pages.length >= MAX_PDF_PAGES) break;
    if (!/\/Type\s*\/Page\b(?!s)/.test(obj.dict)) continue;

    let width = 612;
    let height = 792;
    const boxMatch = /\/MediaBox\s*\[\s*([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s*\]/.exec(obj.dict);
    if (boxMatch) {
      const w = Number.parseFloat(boxMatch[3]!) - Number.parseFloat(boxMatch[1]!);
      const h = Number.parseFloat(boxMatch[4]!) - Number.parseFloat(boxMatch[2]!);
      if (Number.isFinite(w) && w > 0) width = w;
      if (Number.isFinite(h) && h > 0) height = h;
    }

    const contentRefs: number[] = [];
    const seenPageRefs = new Set<number>();
    const singleRef = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(obj.dict);
    if (singleRef?.[1]) {
      const refNum = Number.parseInt(singleRef[1], 10);
      seenPageRefs.add(refNum);
      contentRefs.push(refNum);
    } else {
      const arrayRef = /\/Contents\s*\[([\s\S]*?)\]/.exec(obj.dict);
      if (arrayRef?.[1]) {
        for (const r of arrayRef[1].matchAll(/(\d+)\s+\d+\s+R/g)) {
          if (contentRefs.length >= MAX_PDF_CONTENT_REFS_PER_PAGE) break;
          if (!r[1]) continue;
          const refNum = Number.parseInt(r[1], 10);
          if (seenPageRefs.has(refNum)) continue;
          seenPageRefs.add(refNum);
          contentRefs.push(refNum);
        }
      }
    }

    const pageLines: string[] = [];
    for (const refNum of contentRefs) {
      const streamLines = await decodeStreamLines(refNum);
      for (const line of streamLines) {
        totalExtractedLines += 1;
        totalExtractedChars += line.length;
        if (totalExtractedLines > MAX_PDF_TOTAL_LINES) {
          throw new DocumentSafetyLimitError(
            `PDF total extracted line count exceeds safety limit (${MAX_PDF_TOTAL_LINES} lines)`,
          );
        }
        if (totalExtractedChars > MAX_PDF_TOTAL_EXTRACTED_CHARS) {
          throw new DocumentSafetyLimitError(
            `PDF total extracted text exceeds safety limit (${MAX_PDF_TOTAL_EXTRACTED_CHARS} chars)`,
          );
        }
        pageLines.push(line);
      }
    }
    pages.push({
      pageNumber: pages.length + 1,
      width,
      height,
      lines: pageLines,
    });
  }

  if (pages.length === 0) {
    const fallbackLines = extractTextLinesFromPdfContent(
      latin1,
      MAX_PDF_TOTAL_LINES,
      MAX_PDF_TOTAL_EXTRACTED_CHARS,
    );
    pages.push({
      pageNumber: 1,
      width: 612,
      height: 792,
      lines: fallbackLines,
    });
  }

  return { kind: 'pdf', version, pages };
}

export async function parseDocumentArtifact(
  kind: DocumentArtifactKind,
  bytes: Uint8Array,
): Promise<ParsedDocumentArtifact> {
  if (kind === 'pdf') return parsePdfDocument(bytes);
  if (kind === 'docx') return parseDocxDocument(bytes);
  if (kind === 'xlsx') return parseXlsxDocument(bytes);
  return parsePptxDocument(bytes);
}
