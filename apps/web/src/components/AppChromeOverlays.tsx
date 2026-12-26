import { Component, useEffect, useState, type ErrorInfo, type MouseEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { stopWaitingLabel, waitingLine, waitingWork } from '@goodvibes/client-runtime';
import { useActiveClientStore, useClientStore, type ClientStore } from '../lib/client-store.ts';
import { useIsPartMissing } from '../lib/lazy-part.ts';
import { NOTICES_ID, renderInModalPortal, useModalPortalTarget } from '../lib/modal-portal.ts';
import { useNoticePlace } from '../lib/notice-place.ts';
import { applyPwaUpdate } from '../lib/pwa.ts';

export interface ToastItem {
  readonly id: string;
  readonly message: string;
  readonly tone: 'info' | 'success' | 'error';
}

/** What takes long, each with a control that ends it. Without a connection the page says so by itself. */
function WaitingCalls({ store }: { readonly store: ClientStore }) {
  const calls = useClientStore(store, (s) => (s.connection === 'connected' ? s.waitingCalls : undefined));
  const [hidden, setHidden] = useState<readonly string[]>([]);
  const [now, setNow] = useState(Date.now);
  const isRunning = calls !== undefined;
  useEffect(() => {
    if (!isRunning) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [isRunning]);
  return waitingWork(calls?.filter(({ callId }) => !hidden.includes(callId))).map((work) => (
    <div key={work.name} className="gv-toast info" role="group" aria-label={work.name || 'Still working'}>
      <span>{waitingLine(work, 'connected', now)}</span>
      <span className="gv-row">
        <button type="button" className="gv-btn" onClick={() => { for (const id of work.callIds) store.getClient()?.stopCall(id); }}>
          {stopWaitingLabel(work)}
        </button>
        <button type="button" className="gv-icon-btn" aria-label="Hide" title="Hide. The work goes on." onClick={() => setHidden([...hidden, ...work.callIds])}>
          <X size={13} />
        </button>
      </span>
    </div>
  ));
}

export function ToastStack(props: {
  readonly toasts: readonly ToastItem[];
  readonly onDismiss: (id: string) => void;
  /** Stands above the notices and stays until the person decides. */
  readonly children?: ReactNode;
}) {
  const store = useActiveClientStore();
  const above = useNoticePlace();
  const isPartMissing = useIsPartMissing();
  // A click leaves the focus where it is, because a notice that is gone couldn't give it back.
  const keepFocus = (e: MouseEvent<HTMLElement>): void => {
    if (e.target instanceof Element && e.target.closest('button')) e.preventDefault();
  };
  return renderInModalPortal(
    <div id={NOTICES_ID} className="gv-toast-stack" style={above > 0 ? { bottom: above + 4 } : undefined} onMouseDown={keepFocus}>
      {store && <WaitingCalls store={store} />}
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
    // Captured into local UI boundary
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
