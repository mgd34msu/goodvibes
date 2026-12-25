import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, FileText, ZoomIn, ZoomOut } from 'lucide-react';
import {
  decodeBase64Bytes,
  parseDocumentArtifact,
  type DocumentArtifactKind,
  type ParsedDocumentArtifact,
} from '../lib/document-parsers.ts';

export interface DocumentArtifactViewerProps {
  readonly kind: DocumentArtifactKind;
  readonly title: string;
  readonly dataBase64OrUri?: string | undefined;
  readonly preParsed?: ParsedDocumentArtifact | undefined;
  readonly onDownload?: (() => void) | undefined;
}

/**
 * Self-hosted, sanitized inline document viewer for PDF, DOCX, XLSX, and PPTX artifacts.
 * Renders strictly structured React elements (zero external CDNs, zero raw HTML injection).
 */
export function DocumentArtifactViewer(props: DocumentArtifactViewerProps) {
  const { kind, title, dataBase64OrUri, preParsed, onDownload } = props;
  const [parsed, setParsed] = useState<ParsedDocumentArtifact | null>(preParsed ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!preParsed && Boolean(dataBase64OrUri));
  const [pageIdx, setPageIdx] = useState(0);
  const [zoomPct, setZoomPct] = useState(100);
  const [sheetIdx, setSheetIdx] = useState(0);
  const [slideIdx, setSlideIdx] = useState(0);

  useEffect(() => {
    if (preParsed) {
      setParsed(preParsed);
      setError(null);
      setLoading(false);
      return undefined;
    }
    if (!dataBase64OrUri) {
      setParsed(null);
      setError('the file itself was not kept.');
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPageIdx(0);
    setSheetIdx(0);
    setSlideIdx(0);

    const bytes = decodeBase64Bytes(dataBase64OrUri);
    if (!bytes) {
      setError('it is damaged or larger than 16 MB.');
      setLoading(false);
      return undefined;
    }

    void parseDocumentArtifact(kind, bytes)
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
    };
  }, [dataBase64OrUri, kind, preParsed]);

  const pageCount = parsed?.kind === 'pdf' ? parsed.pageCount ?? parsed.pages.length : 0;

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
          {parsed?.kind === 'pdf' && (
            <span className="gv-pill gv-mono">PDF {parsed.version} · {pageCount} page{pageCount === 1 ? '' : 's'}</span>
          )}
        </div>
        {onDownload && (
          <button type="button" className="gv-btn" onClick={onDownload}>
            <Download size={12} /> Download
          </button>
        )}
      </div>

      {loading && <div className="gv-muted" style={{ fontSize: 12 }}>Parsing {kind.toUpperCase()} locally…</div>}
      {error && (
        <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
          This {kind.toUpperCase()} can't be shown here: {error}
        </div>
      )}

      {!loading && !error && parsed?.kind === 'pdf' && (() => {
        const clampedIdx = Math.min(Math.max(0, pageIdx), Math.max(0, parsed.pages.length - 1));
        const page = parsed.pages[clampedIdx];
        return (
          <div className="gv-dest-stack" style={{ gap: 8 }}>
            <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 6 }}>
              <div className="gv-row" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="gv-btn"
                  aria-label="Previous PDF page"
                  disabled={clampedIdx <= 0}
                  onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
                >
                  <ChevronLeft size={12} /> Prev
                </button>
                <span className="gv-pill gv-mono">
                  Page {clampedIdx + 1} of {pageCount}
                </span>
                <button
                  type="button"
                  className="gv-btn"
                  aria-label="Next PDF page"
                  disabled={clampedIdx >= parsed.pages.length - 1}
                  onClick={() => setPageIdx((p) => Math.min(parsed.pages.length - 1, p + 1))}
                >
                  Next <ChevronRight size={12} />
                </button>
              </div>
              <div className="gv-row" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="gv-btn"
                  aria-label="Zoom out PDF"
                  disabled={zoomPct <= 75}
                  onClick={() => setZoomPct((z) => Math.max(75, z - 25))}
                >
                  <ZoomOut size={12} />
                </button>
                <span className="gv-pill gv-mono">{zoomPct}%</span>
                <button
                  type="button"
                  className="gv-btn"
                  aria-label="Zoom in PDF"
                  disabled={zoomPct >= 175}
                  onClick={() => setZoomPct((z) => Math.min(175, z + 25))}
                >
                  <ZoomIn size={12} />
                </button>
              </div>
            </div>
            <div
              data-testid="pdf-page-surface"
              style={{
                background: 'var(--bg-elevated, #121722)',
                border: '1px solid var(--line, rgba(255,255,255,0.12))',
                borderRadius: 8,
                padding: 16,
                fontSize: `${Math.round(13 * (zoomPct / 100))}px`,
                lineHeight: 1.55,
                maxHeight: '56vh',
                overflow: 'auto',
              }}
            >
              {page && page.lines.length > 0 ? (
                page.lines.map((line, i) => (
                  <p key={i} dir="auto" style={{ margin: '0 0 6px 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                    {line}
                  </p>
                ))
              ) : (
                <div className="gv-muted">
                  {page?.isUnreadable
                    ? "The text of this page can't be read here. Open the file in another program to see it."
                    : 'This page has no text. Open the file in another program to see it.'}
                </div>
              )}
            </div>
            {pageCount > parsed.pages.length && clampedIdx === parsed.pages.length - 1 && (
              <div className="gv-muted" style={{ fontSize: 12 }}>
                The file is too large to show all of it here. The other {pageCount - parsed.pages.length} pages are left out.
              </div>
            )}
          </div>
        );
      })()}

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
            <div style={{ maxHeight: '52vh', overflow: 'auto' }}>
              {activeSheet && activeSheet.rows.length > 0 ? (
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                  <tbody>
                    {activeSheet.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {row.map((cell, cIdx) => (
                          <td
                            key={cIdx}
                            style={{
                              border: '1px solid var(--line, rgba(255,255,255,0.14))',
                              padding: '4px 8px',
                              fontWeight: rIdx === 0 ? 600 : 400,
                            }}
                          >
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="gv-muted" style={{ fontSize: 12 }}>Empty worksheet.</div>
              )}
            </div>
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
    </div>
  );
}
