import { Component, type ErrorInfo, type MouseEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { renderInModalPortal, useModalPortalTarget } from '../lib/body-portal.ts';
import { useIsPartMissing } from '../lib/lazy-part.ts';
import { NOTICES_ID } from '../lib/modal-stack-state.ts';
import { useNoticePlace } from '../lib/toast-placement.ts';
import { forgetOpen } from '../lib/page-state.ts';
import { applyPwaUpdate } from '../lib/pwa.ts';

export interface ToastItem {
  readonly id: string;
  readonly message: string;
  readonly tone: 'info' | 'success' | 'error';
}

export function ToastStack(props: {
  readonly toasts: readonly ToastItem[];
  readonly onDismiss: (id: string) => void;
  /** Stands above the notices and stays until the person decides. */
  readonly children?: ReactNode;
}) {
  const above = useNoticePlace();
  const isPartMissing = useIsPartMissing();
  // A click leaves the focus where it is, because a notice that is gone couldn't give it back.
  const keepFocus = (e: MouseEvent<HTMLElement>): void => {
    if (e.target instanceof Element && e.target.closest('button')) e.preventDefault();
  };
  return renderInModalPortal(
    <div id={NOTICES_ID} className="gv-toast-stack" style={above > 0 ? { bottom: above + 4 } : undefined} onMouseDown={keepFocus}>
      {isPartMissing && (
        <div className="gv-toast error" role="alert">
          <span>A part of this page could not be loaded. It comes when the page is loaded again.</span>
          <button type="button" className="gv-btn" onClick={() => applyPwaUpdate()}>Load the page again</button>
        </div>
      )}
      {props.children}
      <div role="status" aria-live="polite">
        {props.toasts.map((t) => (
          <div key={t.id} className={`gv-toast ${t.tone}`}>
            <span>{t.message}</span>
            <button type="button" className="gv-icon-btn" aria-label="Dismiss notification" onClick={() => props.onDismiss(t.id)}>
              <X size={13} />
            </button>
          </div>
        ))}
      </div>
    </div>,
    useModalPortalTarget(),
  );
}

export class ErrorBoundary extends Component<{ readonly children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    forgetOpen();
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="gv-empty-hero" style={{ padding: 32 }}>
          <h2>Something went wrong in the GoodVibes UI</h2>
          <pre className="gv-code">{this.state.error.message}</pre>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            onClick={() => this.setState({ error: null })}
          >
            Recover View
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
