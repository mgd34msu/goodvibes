import { Component, type ErrorInfo, type ReactNode } from 'react';
import { X } from 'lucide-react';

export interface ToastItem {
  readonly id: string;
  readonly message: string;
  readonly tone: 'info' | 'success' | 'error';
}

export function ToastStack(props: {
  readonly toasts: readonly ToastItem[];
  readonly onDismiss: (id: string) => void;
}) {
  if (props.toasts.length === 0) return null;
  return (
    <div className="gv-toast-stack" role="status" aria-live="polite">
      {props.toasts.map((t) => (
        <div key={t.id} className={`gv-toast ${t.tone}`}>
          <span>{t.message}</span>
          <button type="button" className="gv-icon-btn" aria-label="Dismiss notification" onClick={() => props.onDismiss(t.id)}>
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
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
      // A part of the page that didn't load, as while the service restarts, only comes with the page itself.
      const isPartMissing = /dynamically imported module|module script failed/i.test(this.state.error.message);
      return (
        <div className="gv-empty-hero" style={{ padding: 32 }}>
          <h2>Something went wrong in the GoodVibes UI</h2>
          <pre className="gv-code">{this.state.error.message}</pre>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            onClick={() => (isPartMissing ? window.location.reload() : this.setState({ error: null }))}
          >
            Recover View
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
