import { Suspense, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, FileText } from 'lucide-react';
import { whyNotDone } from '@goodvibes/client-runtime';
import { blockText, noteText, type OfficeKind, type ParsedDocxDocument, type PptxSlide } from '@goodvibes/documents';
import type { DocumentArtifactKind } from '../lib/document-kind.ts';
import { readDocument, type ParsedDocumentArtifact } from '../lib/document-parsers.ts';
import { decodeBase64Bytes } from '../lib/file-bytes.ts';
import { lazy } from '../lib/lazy-part.ts';
import { placeBefore, usePlaceState } from '../lib/page-state.ts';
import type { ShownPdf, StoredFile } from '../lib/pdf-viewer-state.ts';
import { isStepUpRequiredError } from '../lib/step-up-rpc.ts';
import { LoadMore } from './LoadMore.tsx';
import { SheetTable } from './SheetTable.tsx';

const PdfViewer = lazy(() => import('./PdfViewer.tsx').then((m) => ({ default: m.PdfViewer })));

export interface DocumentArtifactViewerProps {
  /** Which file it is and where it is shown. Missing where only one is. */
  readonly id?: string | undefined;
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
export function DocumentArtifactViewer({ id = '', kind, title, pdf, onDownload, ...content }: DocumentArtifactViewerProps) {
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
      {kind !== 'pdf' ? <OfficeDocument key={id} id={id} kind={kind} {...content} /> : pdf && (
        <Suspense fallback={<div className="gv-muted" style={{ fontSize: 12 }}>Opening…</div>}>
          <PdfViewer key={pdf.id} {...pdf} />
        </Suspense>
      )}
    </div>
  );
}

/** So many paragraphs of a text, or rows of a table in it, are drawn at a time. The rest comes when somebody scrolls there. */
const DRAWN_AT_ONCE = 300;

function useDrawnPart<T>(all: readonly T[]) {
  const [shown, setShown] = useState(DRAWN_AT_ONCE);
  return {
    part: all.slice(0, shown),
    end: <LoadMore shown={shown} hasMore={shown < all.length} onMore={() => setShown((now) => now + DRAWN_AT_ONCE)} />,
  };
}

const WORD_PARAGRAPH = { margin: 0, fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap' } as const;

function WordTable({ rows }: { readonly rows: readonly (readonly string[])[] }) {
  const { part, end } = useDrawnPart(rows);
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
        <tbody>
          {part.map((row, rIdx) => (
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
      {end}
    </div>
  );
}

/** What a Word file says, with its headers, footers, footnotes, endnotes and comments below. */
function WordText({ blocks, notes }: Pick<ParsedDocxDocument, 'blocks' | 'notes'>) {
  const { part, end } = useDrawnPart([...blocks, ...notes]);
  return (
    <>
      {part.map((block, idx) => {
        if (block.kind === 'heading') {
          return <h4 key={idx} style={{ margin: '6px 0 2px', fontSize: Math.max(13, 18 - block.level) }}>{block.text}</h4>;
        }
        if (block.kind === 'table') return <WordTable key={idx} rows={block.rows} />;
        if (block.kind === 'paragraph') return <p key={idx} style={WORD_PARAGRAPH}>{blockText(block)}</p>;
        return <p key={idx} className="gv-muted" style={WORD_PARAGRAPH}>{noteText(block)}</p>;
      })}
      {end}
    </>
  );
}

/** Comments, text boxes and what else there is on a sheet besides its cells. */
function BesideSheet({ lines }: { readonly lines: readonly string[] }) {
  const { part, end } = useDrawnPart(lines);
  return (
    <div data-testid="xlsx-beside" style={{ maxHeight: '30vh', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 4 }}>
      {part.map((line, i) => <p key={i} className="gv-muted" style={WORD_PARAGRAPH}>{line}</p>)}
      {end}
    </div>
  );
}

function SlideText({ index, title, paragraphs, notes, comments = [], background }: PptxSlide) {
  return (
    <>
      <h4 style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{title ?? `Slide ${index}`}</h4>
      {paragraphs.map((text, i) => <p key={i} style={WORD_PARAGRAPH}>{text}</p>)}
      {[...(notes ? [`Notes: ${notes.join('\n')}`] : []), ...comments, ...(background ? [`In the background: ${background.join(' | ')}`] : [])]
        .map((text, i) => <p key={i} className="gv-muted" style={WORD_PARAGRAPH}>{text}</p>)}
    </>
  );
}

function OfficeDocument({ id, kind, dataBase64OrUri, file, stored, preParsed }: { readonly id: string; readonly kind: OfficeKind } & Pick<DocumentArtifactViewerProps, 'dataBase64OrUri' | 'file' | 'stored' | 'preParsed'>) {
  const [parsed, setParsed] = useState<ParsedDocumentArtifact | null>(preParsed ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!preParsed && Boolean(dataBase64OrUri || file || stored));
  const sheetName = `document.sheet ${id}`;
  const [sheetIdx, setSheetIdx] = usePlaceState(sheetName, 0);
  const [slideIdx, setSlideIdx] = usePlaceState(`document.slide ${id}`, 0);
  /** With a press, unless it was open when the app was loaded again. */
  const [isByPress, setByPress] = useState(placeBefore(sheetName) === undefined);
  const [waits, setWaits] = useState(false);

  useEffect(() => {
    if (preParsed) {
      setParsed(preParsed);
      setError(null);
      setLoading(false);
      return undefined;
    }
    if (!dataBase64OrUri && !file && !stored) {
      setParsed(null);
      setError('The file itself was not kept.');
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    const leaving = new AbortController();
    setLoading(true);
    setError(null);
    setWaits(false);

    void Promise.resolve(file ?? (stored ? stored.load(leaving.signal, !isByPress) : decodeBase64Bytes(dataBase64OrUri ?? '')))
      .then((bytes) => {
        if (!bytes) throw new Error('The file is damaged.');
        return readDocument(kind, bytes, (doc) => {
          if (cancelled) return;
          setParsed(doc);
          setLoading(false);
        }, leaving.signal);
      })
      .catch((err) => {
        if (cancelled) return;
        if (!isByPress && isStepUpRequiredError(err)) setWaits(true);
        else setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      leaving.abort();
    };
  }, [dataBase64OrUri, file, stored?.id, kind, preParsed, isByPress]);

  return (
    <>
      {loading && <div className="gv-muted" style={{ fontSize: 12 }}>Opening…</div>}
      {waits && (
        <div className="gv-row-wrap" role="status" style={{ fontSize: 12 }}>
          <span>Over this connection, this file is only shown with your passkey.</span>
          <button type="button" className="gv-btn" onClick={() => setByPress(true)}>Show it</button>
        </div>
      )}
      {error && (
        <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
          {whyNotDone(`This ${kind.toUpperCase()} can't be shown here`, error)}
        </div>
      )}
      {!loading && !error && parsed?.isDamaged && (
        <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
          This file is damaged. Some of its words, numbers or rows can be missing or wrong here.
        </div>
      )}

      {!loading && !error && parsed?.kind === 'docx' && (
        <div
          data-testid="docx-document-surface"
          style={{ maxHeight: '56vh', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}
        >
          {parsed.blocks.length + parsed.notes.length === 0
            ? <div className="gv-muted" style={{ fontSize: 12 }}>Empty Word document.</div>
            : <WordText {...parsed} />}
        </div>
      )}

      {!loading && !error && parsed?.kind === 'xlsx' && (() => {
        const clampedSheetIdx = Math.min(Math.max(0, sheetIdx), Math.max(0, parsed.sheets.length - 1));
        const activeSheet = parsed.sheets[clampedSheetIdx];
        const rowCount = activeSheet?.rows.length ?? 0;
        const isReading = parsed.reading !== undefined && clampedSheetIdx >= parsed.reading;
        return (
          <div data-testid="xlsx-workbook-surface" className="gv-dest-stack" style={{ gap: 8 }}>
            <div className="gv-row-wrap" style={{ gap: 6 }}>
              {parsed.sheets.map((sheet, idx) => (
                <button
                  key={`${sheet.name}_${idx}`}
                  type="button"
                  className={`gv-btn ${idx === clampedSheetIdx ? 'gv-btn-accent' : ''}`}
                  aria-pressed={idx === clampedSheetIdx}
                  onClick={() => setSheetIdx(idx)}
                >
                  {sheet.name}
                </button>
              ))}
              <span className="gv-muted" style={{ fontSize: 12 }}>
                {isReading && 'Reading… '}
                {rowCount > 0 && `${rowCount.toLocaleString('en-US')} ${rowCount === 1 ? 'row' : 'rows'}${isReading ? ' so far' : ''}`}
              </span>
            </div>
            {parsed.problem !== undefined && (
              <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
                {whyNotDone(`${parsed.sheets.some(({ rows }) => rows.length > 0) ? 'The rest of this file' : 'This XLSX'} can't be shown here`, parsed.problem)}
              </div>
            )}
            {activeSheet && rowCount > 0 && <SheetTable key={clampedSheetIdx} rows={activeSheet.rows} />}
            {activeSheet && activeSheet.beside.length > 0 && <BesideSheet key={`beside_${clampedSheetIdx}`} lines={activeSheet.beside} />}
            {rowCount === 0 && activeSheet?.beside.length === 0 && !isReading && parsed.problem === undefined && (
              <div className="gv-muted" style={{ fontSize: 12 }}>Empty worksheet.</div>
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
                <SlideText {...slide} />
              </div>
            )}
          </div>
        );
      })()}
    </>
  );
}
