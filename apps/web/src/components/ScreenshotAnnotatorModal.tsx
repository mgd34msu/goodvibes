import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ArrowUpRight, Check, Pencil, RotateCcw, Square, Trash2, X } from 'lucide-react';
import { fileSizeText } from '@goodvibes/contracts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { ShortcutHint } from './ShortcutHint.tsx';

export type AnnotatorTool = 'pen' | 'rect' | 'arrow';

export interface AnnotatorPoint {
  readonly x: number;
  readonly y: number;
}

export interface AnnotatorStroke {
  readonly tool: AnnotatorTool;
  readonly color: string;
  readonly width: number;
  readonly points: readonly AnnotatorPoint[];
}

const ANNOTATOR_COLORS = [
  { label: 'Red', value: '#ef4444' },
  { label: 'Amber', value: '#f59e0b' },
  { label: 'Green', value: '#22c55e' },
  { label: 'Cyan', value: '#06b6d4' },
  { label: 'White', value: '#ffffff' },
] as const;

const STROKE_WIDTHS = [2, 4, 7] as const;

function drawStroke(ctx: CanvasRenderingContext2D, stroke: AnnotatorStroke): void {
  if (stroke.points.length === 0) return;
  ctx.save();
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineWidth = stroke.width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const first = stroke.points[0]!;
  const last = stroke.points[stroke.points.length - 1]!;

  if (stroke.tool === 'pen') {
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    if (stroke.points.length === 1) {
      ctx.lineTo(first.x + 0.5, first.y + 0.5);
    } else {
      for (let i = 1; i < stroke.points.length; i += 1) {
        const pt = stroke.points[i]!;
        ctx.lineTo(pt.x, pt.y);
      }
    }
    ctx.stroke();
  } else if (stroke.tool === 'rect') {
    const x = Math.min(first.x, last.x);
    const y = Math.min(first.y, last.y);
    const w = Math.abs(last.x - first.x);
    const h = Math.abs(last.y - first.y);
    ctx.strokeRect(x, y, w, h);
  } else if (stroke.tool === 'arrow') {
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    ctx.lineTo(last.x, last.y);
    ctx.stroke();

    const angle = Math.atan2(last.y - first.y, last.x - first.x);
    const headLen = Math.max(12, stroke.width * 4);
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(
      last.x - headLen * Math.cos(angle - Math.PI / 6),
      last.y - headLen * Math.sin(angle - Math.PI / 6),
    );
    ctx.lineTo(
      last.x - headLen * Math.cos(angle + Math.PI / 6),
      last.y - headLen * Math.sin(angle + Math.PI / 6),
    );
    ctx.closePath();
    ctx.fill();
  }

  ctx.restore();
}

export interface ScreenshotAnnotatorModalProps {
  readonly open: boolean;
  readonly screenshot: File | null;
  readonly onClose: () => void;
  readonly onAttach: (picture: File) => void;
}

export function ScreenshotAnnotatorModal(props: ScreenshotAnnotatorModalProps) {
  const { open, screenshot, onClose, onAttach } = props;
  const [tool, setTool] = useState<AnnotatorTool>('rect');
  const [color, setColor] = useState<string>(ANNOTATOR_COLORS[0].value);
  const [strokeWidth, setStrokeWidth] = useState<number>(4);
  const [strokes, setStrokes] = useState<readonly AnnotatorStroke[]>([]);
  const [draftStroke, setDraftStroke] = useState<AnnotatorStroke | null>(null);
  /** Known once the picture is there. */
  const [size, setSize] = useState<{ readonly width: number; readonly height: number }>();
  const [problem, setProblem] = useState<string>();

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const baseImageRef = useRef<HTMLImageElement | null>(null);
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: onClose });

  // Reset annotations whenever a fresh screenshot is loaded
  useEffect(() => {
    setStrokes([]);
    setDraftStroke(null);
    setSize(undefined);
    setProblem(undefined);
    baseImageRef.current = null;
    if (!open || !screenshot) return;
    if (typeof Image === 'undefined') return;
    let cancelled = false;
    const url = URL.createObjectURL(screenshot);
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      baseImageRef.current = img;
      setSize({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      if (!cancelled) setProblem('This picture can’t be shown here. You can still attach it.');
    };
    img.src = url;
    return () => {
      cancelled = true;
      URL.revokeObjectURL(url);
    };
  }, [open, screenshot]);

  const redrawCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    const img = baseImageRef.current;
    if (!canvas || !img || !size) return;
    const { width, height } = size;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    for (const s of strokes) {
      drawStroke(ctx, s);
    }
    if (draftStroke) {
      drawStroke(ctx, draftStroke);
    }
  }, [draftStroke, size, strokes]);

  useEffect(redrawCanvas, [redrawCanvas]);

  if (!open || !screenshot) return null;

  const toCanvasPoint = (e: ReactPointerEvent<HTMLCanvasElement>): AnnotatorPoint | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
    // Without its picture the canvas would be attached in the place of it
    if (e.button !== 0 || !size) return;
    const pt = toCanvasPoint(e);
    if (!pt) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDraftStroke({
      tool,
      color,
      // As thick as it says on this screen, also when a large picture is shown smaller
      width: strokeWidth * (e.currentTarget.width / e.currentTarget.getBoundingClientRect().width),
      points: [pt],
    });
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
    if (!draftStroke) return;
    const pt = toCanvasPoint(e);
    if (!pt) return;
    setDraftStroke((prev) => {
      if (!prev) return null;
      if (prev.tool === 'pen') {
        return { ...prev, points: [...prev.points, pt] };
      }
      return { ...prev, points: [prev.points[0]!, pt] };
    });
  };

  const finishStroke = (): void => {
    if (!draftStroke) return;
    setStrokes((prev) => [...prev, draftStroke]);
    setDraftStroke(null);
  };

  const handleAttach = (): void => {
    const canvas = canvasRef.current;
    if (!canvas || strokes.length === 0) {
      onAttach(screenshot);
      return;
    }
    canvas.toBlob((drawnOn) => {
      if (drawnOn) onAttach(new File([drawnOn], screenshot.name, { type: 'image/png' }));
      else setProblem('What you drew could not be saved. Try again, or clear it and attach the picture alone.');
    }, 'image/png');
  };

  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Draw on the Screenshot"
        data-testid="screenshot-annotator-modal"
        style={{ maxWidth: 1200, maxHeight: '90vh', display: 'flex', flexDirection: 'column', gap: 10 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div className="gv-row" style={{ gap: 8 }}>
            <strong>Draw on the Screenshot</strong>
            {size && (
              <span className="gv-pill gv-mono">
                {size.width}×{size.height}
              </span>
            )}
            <span className="gv-pill gv-mono">{fileSizeText(screenshot.size)}</span>
          </div>
          <div className="gv-row" style={{ gap: 6 }}>
            <ShortcutHint>Esc</ShortcutHint>
            <button
              type="button"
              className="gv-icon-btn"
              aria-label="Close the screenshot"
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <div className="gv-segmented" role="group" aria-label="What to draw">
              <button
                type="button"
                className={`gv-segmented-btn ${tool === 'pen' ? 'active' : ''}`}
                aria-pressed={tool === 'pen'}
                onClick={() => setTool('pen')}
              >
                <Pencil size={13} /> Line
              </button>
              <button
                type="button"
                className={`gv-segmented-btn ${tool === 'rect' ? 'active' : ''}`}
                aria-pressed={tool === 'rect'}
                onClick={() => setTool('rect')}
              >
                <Square size={13} /> Box
              </button>
              <button
                type="button"
                className={`gv-segmented-btn ${tool === 'arrow' ? 'active' : ''}`}
                aria-pressed={tool === 'arrow'}
                onClick={() => setTool('arrow')}
              >
                <ArrowUpRight size={13} /> Arrow
              </button>
            </div>

            <div className="gv-row" role="group" aria-label="Color" style={{ gap: 4 }}>
              {ANNOTATOR_COLORS.map((swatch) => (
                <button
                  key={swatch.value}
                  type="button"
                  aria-label={swatch.label}
                  title={swatch.label}
                  aria-pressed={color === swatch.value}
                  onClick={() => setColor(swatch.value)}
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: '50%',
                    background: swatch.value,
                    border: color === swatch.value ? '2px solid var(--accent, #38bdf8)' : '1px solid var(--line, rgba(255,255,255,0.25))',
                    cursor: 'pointer',
                    padding: 0,
                  }}
                />
              ))}
            </div>

            <div className="gv-segmented" role="group" aria-label="How thick the line is">
              {STROKE_WIDTHS.map((w) => (
                <button
                  key={w}
                  type="button"
                  className={`gv-segmented-btn ${strokeWidth === w ? 'active' : ''}`}
                  aria-pressed={strokeWidth === w}
                  onClick={() => setStrokeWidth(w)}
                >
                  {w}px
                </button>
              ))}
            </div>
          </div>

          <div className="gv-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={strokes.length === 0}
              onClick={() => setStrokes((prev) => prev.slice(0, -1))}
            >
              <RotateCcw size={12} /> Undo
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={strokes.length === 0}
              onClick={() => setStrokes([])}
            >
              <Trash2 size={12} /> Clear
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              onClick={handleAttach}
            >
              <Check size={13} /> Attach to Chat
            </button>
          </div>
        </div>

        {problem && <div className="gv-text-danger" role="alert">{problem}</div>}
        <div
          style={{
            flex: 1,
            minHeight: 220,
            maxHeight: '64vh',
            overflow: 'auto',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0, 0, 0, 0.35)',
            borderRadius: 8,
            border: '1px solid var(--line, rgba(255,255,255,0.12))',
            padding: 8,
          }}
        >
          <canvas
            ref={canvasRef}
            data-testid="screenshot-annotator-canvas"
            width={800}
            height={500}
            style={{
              maxWidth: '100%',
              maxHeight: '60vh',
              objectFit: 'contain',
              cursor: 'crosshair',
              touchAction: 'none',
              display: 'block',
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishStroke}
            onPointerCancel={finishStroke}
          />
        </div>
      </div>
    </div>
  );

  return renderInModalPortal(modal, portalTarget);
}
