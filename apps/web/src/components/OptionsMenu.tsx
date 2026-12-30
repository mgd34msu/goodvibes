import { useRef, type CSSProperties, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';

/** As wide as in the styles. */
const WIDTH = 340;
const EDGE = 8;
const GAP = 6;

/** Above the button, or below it in the upper half of the window, and to its left where there is room for that. */
function placeBeside(button: DOMRect): { readonly isBelow: boolean; readonly style: CSSProperties } {
  const { innerWidth, innerHeight } = window;
  const isBelow = button.top < innerHeight / 2;
  return {
    isBelow,
    style: {
      ...(button.right >= WIDTH + EDGE
        ? { '--gv-options-right': `${Math.max(EDGE, innerWidth - button.right)}px` }
        : { '--gv-options-left': `${Math.max(EDGE, Math.min(button.left, innerWidth - WIDTH - EDGE))}px` }),
      ...(isBelow
        ? { '--gv-options-top': `${button.bottom + GAP}px` }
        : { '--gv-options-bottom': `${innerHeight - button.top + GAP}px` }),
    } as CSSProperties,
  };
}

/** A menu beside the button that opens it, and on a phone a sheet from below. */
export function OptionsMenu({ title, anchor, onClose, children }: {
  readonly title: string;
  readonly anchor: HTMLElement | null;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: onClose });
  const place = anchor && placeBeside(anchor.getBoundingClientRect());

  return renderInModalPortal(
    <div ref={backdropRef} className="gv-options-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={`gv-options-menu ${place?.isBelow ? 'below' : ''}`}
        style={place?.style}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between gv-options-head">
          <strong>{title}</strong>
          <button type="button" className="gv-icon-btn" aria-label={`Close ${title.toLowerCase()}`} onClick={onClose}><X size={14} /></button>
        </div>
        {children}
      </div>
    </div>,
    portalTarget,
  );
}
