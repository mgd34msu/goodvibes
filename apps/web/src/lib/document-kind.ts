import type { OfficeKind } from '@goodvibes/documents';

export type DocumentArtifactKind = 'pdf' | OfficeKind;

const OFFICE_MIME_TYPES: Readonly<Record<OfficeKind, string>> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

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
