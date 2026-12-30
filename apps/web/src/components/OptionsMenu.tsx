import { useRef, type CSSProperties, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';

/** A menu beside the button below the message box that opens it, and on a phone a sheet from below. */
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

  const place = anchor?.getBoundingClientRect();
  const position = {
    '--gv-options-right': `${place ? Math.max(8, window.innerWidth - place.right) : 8}px`,
    '--gv-options-bottom': `${place ? window.innerHeight - place.top + 6 : 8}px`,
  } as CSSProperties;

  return renderInModalPortal(
    <div ref={backdropRef} className="gv-options-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-options-menu"
        style={position}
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
