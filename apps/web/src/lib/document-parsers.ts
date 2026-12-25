import {
  MAX_DOCUMENT_BYTES,
  OFFICE_ARCHIVE,
  parseDocxDocument,
  parsePptxDocument,
  parseXlsxDocument,
  type OfficeKind,
  type ParsedDocxDocument,
  type ParsedPptxDocument,
  type ParsedXlsxDocument,
} from '@goodvibes/documents';
import type { ParsedPdfDocument } from './pdf-text.ts';
import { safeAtob } from './safe-browser.ts';

export {
  DocumentSafetyLimitError,
  MAX_DOCUMENT_BYTES,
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

/** A sheet with more of them is too wide for the page. */
export const MAX_SHEET_COLUMNS = 1024;

export async function parseDocumentArtifact(
  kind: DocumentArtifactKind,
  bytes: Uint8Array,
): Promise<ParsedDocumentArtifact> {
  if (kind === 'pdf') return (await import('./pdf-text.ts')).parsePdfDocument(bytes);
  if (kind === 'docx') return parseDocxDocument(bytes, { archive: OFFICE_ARCHIVE });
  if (kind === 'xlsx') return parseXlsxDocument(bytes, { archive: OFFICE_ARCHIVE, maxColumns: MAX_SHEET_COLUMNS, keepsEmptyRows: true });
  return parsePptxDocument(bytes, { archive: OFFICE_ARCHIVE });
}
