/** What a command of a plugin wrote, when that is too long for a notice. */
import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Copy, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { AnsiText, plainNote } from '../lib/ansi-renderer.tsx';
import { safeCopyText } from '../lib/copy-text.ts';
import { hasSignedOutSince } from '../lib/draft-storage.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';

interface Output {
  /** Such as "/status". */
  readonly name: string;
  readonly text: string;
}

function OutputWindow({ name, text, onClose }: Output & { readonly onClose: () => void }) {
  const [copied, setCopied] = useState<string>();
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, onEscape: onClose });
  const copy = async (): Promise<void> => {
    setCopied(await safeCopyText(plainNote(text)) ? 'Copied.' : "This browser didn't copy it. Select it and copy it by hand.");
  };
  return renderInModalPortal(
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Output of ${name}`}
        style={{ maxWidth: 760 }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="gv-row-between">
          <strong style={{ overflowWrap: 'anywhere' }}>{name}</strong>
          <button type="button" className="gv-icon-btn" aria-label="Close" onClick={onClose}><X size={15} /></button>
        </div>
        <pre className="gv-code" tabIndex={0} style={{ minHeight: 0, overflowY: 'auto', overflowWrap: 'anywhere' }}><AnsiText text={text} /></pre>
        <div className="gv-row">
          <button type="button" className="gv-btn" onClick={() => void copy()}><Copy size={12} /> Copy</button>
          {copied && <span role="status" style={{ fontSize: 12 }}>{copied}</span>}
        </div>
      </div>
    </div>,
    portalTarget,
  );
}

/** Opens the window beside the page. A sign-out closes it as well. */
export function showCommandOutput(output: Output, client: Partial<Pick<GoodVibesClient, 'subscribeState'>>): void {
  const root = createRoot(document.createElement('div'));
  const openedAt = performance.now();
  let stopWatching: (() => void) | undefined;
  const close = (): void => {
    stopWatching?.();
    root.unmount();
  };
  stopWatching = client.subscribeState?.(() => { if (hasSignedOutSince(openedAt)) close(); });
  root.render(<OutputWindow {...output} onClose={close} />);
}
