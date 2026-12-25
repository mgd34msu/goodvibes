import {
  DocumentSafetyLimitError,
  inflateStreamBytes,
  MAX_DOCUMENT_BYTES,
  parseDocxDocument,
  parsePptxDocument,
  parseXlsxDocument,
  type OfficeKind,
  type ParsedDocxDocument,
  type ParsedPptxDocument,
  type ParsedXlsxDocument,
} from '@goodvibes/documents';
import { safeAtob } from './safe-browser.ts';

export {
  DocumentSafetyLimitError,
  parseDocxDocument,
  parsePptxDocument,
  parseSafeZipArchive,
  parseXlsxDocument,
} from '@goodvibes/documents';

export type DocumentArtifactKind = 'pdf' | OfficeKind;

export const OFFICE_MIME_TYPES: Readonly<Record<OfficeKind, string>> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const MAX_PDF_STREAM_BYTES = 8 * 1024 * 1024;
const MAX_PDF_PAGES = 200;
const MAX_PDF_TOTAL_INFLATED_BYTES = 24 * 1024 * 1024;
const MAX_PDF_INFLATE_RATIO = 100;
const MAX_PDF_CONTENT_REFS_PER_PAGE = 256;
const MAX_PDF_TOTAL_EXTRACTED_CHARS = 8 * 1024 * 1024;
const MAX_PDF_TOTAL_LINES = 50_000;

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
      const entryCap = Math.min(MAX_PDF_STREAM_BYTES, remainingBudget);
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
