import { Suspense, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, FileText } from 'lucide-react';
import { whyNotDone } from '@goodvibes/client-runtime';
import { fileSizeText } from '@goodvibes/contracts';
import type { OfficeKind } from '@goodvibes/documents';
import {
  decodeBase64Bytes,
  MAX_DOCUMENT_BYTES,
  MAX_SHEET_COLUMNS,
  parseDocumentArtifact,
  type DocumentArtifactKind,
  type ParsedDocumentArtifact,
} from '../lib/document-parsers.ts';
import { lazy } from '../lib/lazy-part.ts';
import type { ShownPdf, StoredFile } from '../lib/shown-pdf.ts';
import { SheetTable } from './SheetTable.tsx';

const PdfViewer = lazy(() => import('./PdfViewer.tsx').then((m) => ({ default: m.PdfViewer })));

export interface DocumentArtifactViewerProps {
  readonly kind: DocumentArtifactKind;
  readonly title: string;
  readonly dataBase64OrUri?: string | undefined;
  /** The file itself, where it is not at hand as base64. */
  readonly file?: Uint8Array | undefined;
  /** How to get it, when it is too large to stand in its message. */
  readonly stored?: StoredFile | undefined;
  /** How to ask for the pages of a PDF, of which nothing else is needed. */
  readonly pdf?: ShownPdf | undefined;
  readonly preParsed?: ParsedDocumentArtifact | undefined;
  readonly onDownload?: (() => void) | undefined;
}

/**
 * Shows an attached PDF, Word, Excel or PowerPoint file. Nothing comes from another server, and nothing of the file is
 * put into the page as HTML.
 */
export function DocumentArtifactViewer({ kind, title, pdf, onDownload, ...content }: DocumentArtifactViewerProps) {
  return (
    <div
      className="gv-card"
      data-testid="document-artifact-viewer"
      data-document-kind={kind}
      style={{ gap: 10, padding: 14 }}
    >
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="gv-row" style={{ gap: 6 }}>
          <FileText size={14} />
          <strong>{title}</strong>
          <span className="gv-pill">{kind.toUpperCase()}</span>
        </div>
        {onDownload && (
          <button type="button" className="gv-btn" onClick={onDownload}>
            <Download size={12} /> Download
          </button>
        )}
      </div>
      {kind !== 'pdf' ? <OfficeDocument kind={kind} {...content} /> : pdf && (
        <Suspense fallback={<div className="gv-muted" style={{ fontSize: 12 }}>Opening…</div>}>
          <PdfViewer key={pdf.id} {...pdf} />
        </Suspense>
      )}
    </div>
  );
}

function OfficeDocument({ kind, dataBase64OrUri, file, stored, preParsed }: { readonly kind: OfficeKind } & Pick<DocumentArtifactViewerProps, 'dataBase64OrUri' | 'file' | 'stored' | 'preParsed'>) {
  const [parsed, setParsed] = useState<ParsedDocumentArtifact | null>(preParsed ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!preParsed && Boolean(dataBase64OrUri || file || stored));
  const [sheetIdx, setSheetIdx] = useState(0);
  const [slideIdx, setSlideIdx] = useState(0);

  useEffect(() => {
    if (preParsed) {
      setParsed(preParsed);
      setError(null);
      setLoading(false);
      return undefined;
    }
    const problem = !dataBase64OrUri && !file && !stored
      ? 'the file itself was not kept.'
      : stored && stored.sizeBytes > MAX_DOCUMENT_BYTES
        ? `it is larger than ${fileSizeText(MAX_DOCUMENT_BYTES)}. You can download it under "Files of this chat".`
        : undefined;
    if (problem !== undefined) {
      setParsed(null);
      setError(problem);
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    const leaving = new AbortController();
    setLoading(true);
    setError(null);
    setSheetIdx(0);
    setSlideIdx(0);

    void Promise.resolve(file ?? (stored ? stored.load(leaving.signal) : decodeBase64Bytes(dataBase64OrUri ?? '')))
      .then((bytes) => {
        if (!bytes || bytes.length > MAX_DOCUMENT_BYTES) throw new Error('it is damaged or larger than 16 MB.');
        return parseDocumentArtifact(kind, bytes);
      })
      .then((doc) => {
        if (!cancelled) {
          setParsed(doc);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
      leaving.abort();
    };
  }, [dataBase64OrUri, file, stored?.id, kind, preParsed]);

  return (
    <>
      {loading && <div className="gv-muted" style={{ fontSize: 12 }}>Parsing {kind.toUpperCase()} locally…</div>}
      {error && (
        <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
          {whyNotDone(`This ${kind.toUpperCase()} can't be shown here`, error)}
        </div>
      )}

      {!loading && !error && parsed?.kind === 'docx' && (
        <div
          data-testid="docx-document-surface"
          style={{ maxHeight: '56vh', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}
        >
          {parsed.blocks.length === 0 ? (
            <div className="gv-muted" style={{ fontSize: 12 }}>Empty Word document.</div>
          ) : (
            parsed.blocks.map((block, idx) => {
              if (block.kind === 'heading') {
                return (
                  <h4 key={idx} style={{ margin: '6px 0 2px', fontSize: Math.max(13, 18 - block.level) }}>
                    {block.text}
                  </h4>
                );
              }
              if (block.kind === 'paragraph') {
                return (
                  <p key={idx} style={{ margin: 0, fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                    {block.text}
                  </p>
                );
              }
              return (
                <div key={idx} style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                    <tbody>
                      {block.rows.map((row, rIdx) => (
                        <tr key={rIdx}>
                          {row.map((cell, cIdx) => (
                            <td
                              key={cIdx}
                              style={{
                                border: '1px solid var(--line, rgba(255,255,255,0.14))',
                                padding: '4px 8px',
                                verticalAlign: 'top',
                              }}
                            >
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })
          )}
        </div>
      )}

      {!loading && !error && parsed?.kind === 'xlsx' && (() => {
        const clampedSheetIdx = Math.min(Math.max(0, sheetIdx), Math.max(0, parsed.sheets.length - 1));
        const activeSheet = parsed.sheets[clampedSheetIdx];
        return (
          <div data-testid="xlsx-workbook-surface" className="gv-dest-stack" style={{ gap: 8 }}>
            <div className="gv-row-wrap" style={{ gap: 6 }}>
              {parsed.sheets.map((sheet, idx) => (
                <button
                  key={`${sheet.name}_${idx}`}
                  type="button"
                  className={`gv-btn ${idx === clampedSheetIdx ? 'gv-btn-accent' : ''}`}
                  onClick={() => setSheetIdx(idx)}
                >
                  {sheet.name}
                </button>
              ))}
            </div>
            {activeSheet && activeSheet.rows.length > 0
              ? <SheetTable key={clampedSheetIdx} rows={activeSheet.rows} />
              : <div className="gv-muted" style={{ fontSize: 12 }}>Empty worksheet.</div>}
            {activeSheet?.isCut && (
              <div className="gv-muted" style={{ fontSize: 12 }}>
                This sheet is too wide to show all of it here. The columns after the first {MAX_SHEET_COLUMNS.toLocaleString('en-US')} are left out.
              </div>
            )}
            {parsed.hasMissingResults && (
              <div className="gv-muted" style={{ fontSize: 12 }}>
                Some formulas were saved without their results. Their cells are empty here.
              </div>
            )}
          </div>
        );
      })()}

      {!loading && !error && parsed?.kind === 'pptx' && (() => {
        const clampedSlideIdx = Math.min(Math.max(0, slideIdx), Math.max(0, parsed.slides.length - 1));
        const slide = parsed.slides[clampedSlideIdx];
        return (
          <div data-testid="pptx-deck-surface" className="gv-dest-stack" style={{ gap: 8 }}>
            <div className="gv-row" style={{ gap: 6 }}>
              <button
                type="button"
                className="gv-btn"
                aria-label="Previous slide"
                disabled={clampedSlideIdx <= 0}
                onClick={() => setSlideIdx((s) => Math.max(0, s - 1))}
              >
                <ChevronLeft size={12} /> Prev Slide
              </button>
              <span className="gv-pill gv-mono">
                Slide {clampedSlideIdx + 1} of {parsed.slides.length}
              </span>
              <button
                type="button"
                className="gv-btn"
                aria-label="Next slide"
                disabled={clampedSlideIdx >= parsed.slides.length - 1}
                onClick={() => setSlideIdx((s) => Math.min(parsed.slides.length - 1, s + 1))}
              >
                Next Slide <ChevronRight size={12} />
              </button>
            </div>
            {slide && (
              <div
                style={{
                  border: '1px solid var(--line, rgba(255,255,255,0.14))',
                  borderRadius: 8,
                  padding: 16,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <h4 style={{ margin: 0 }}>{slide.title}</h4>
                {slide.paragraphs.map((p, i) => (
                  <p key={i} style={{ margin: 0, fontSize: 13, lineHeight: 1.5 }}>{p}</p>
                ))}
              </div>
            )}
          </div>
        );
      })()}
    </>
  );
}
