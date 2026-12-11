import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { Keyboard, Play, Search, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { discoverLocalDaemon, isTauriDesktop, startLocalDaemon } from '../lib/desktop-bridge.ts';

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
          <button type="button" className="gv-icon-btn" onClick={() => props.onDismiss(t.id)}>
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

export interface PaletteAction {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly shortcut?: string;
  readonly run: () => void;
}

export function CommandPalette(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly client: GoodVibesClient | null;
  readonly actions: readonly PaletteAction[];
  readonly onSelectSession: (sessionId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Array<{ sessionId: string; title: string; snippet: string }>>([]);

  useEffect(() => {
    if (!props.open) {
      setQuery('');
      setSearchResults([]);
      return;
    }
    const q = query.trim();
    if (!q || !props.client) {
      setSearchResults([]);
      return;
    }
    const timer = setTimeout(() => {
      void props.client!
        .call<{
          sessions: Array<{ id: string; title: string }>;
          messages: Array<{ sessionId: string; sessionTitle: string; message: { content: string } }>;
        }>(
          'session.search',
          { query: q, limit: 10 },
        )
        .then((res) => {
          const items: Array<{ sessionId: string; title: string; snippet: string }> = [];
          for (const s of res.sessions ?? []) {
            items.push({ sessionId: s.id, title: s.title, snippet: 'Session match' });
          }
          for (const m of res.messages ?? []) {
            if (!items.some((x) => x.sessionId === m.sessionId)) {
              items.push({
                sessionId: m.sessionId,
                title: m.sessionTitle || m.sessionId,
                snippet: (m.message?.content ?? '').slice(0, 90),
              });
            }
          }
          setSearchResults(items.slice(0, 8));
        })
        .catch(() => {});
    }, 120);
    return () => clearTimeout(timer);
  }, [query, props.open, props.client]);

  if (!props.open) return null;

  const q = query.trim().toLowerCase();
  const filteredActions = props.actions.filter(
    (a) => !q || a.label.toLowerCase().includes(q) || a.group.toLowerCase().includes(q),
  );

  return (
    <div className="gv-modal-backdrop" onClick={props.onClose}>
      <div className="gv-modal gv-palette" role="dialog" aria-label="Command Palette" onClick={(e) => e.stopPropagation()}>
        <div className="gv-palette-input-row">
          <Search size={16} />
          <input
            autoFocus
            className="gv-palette-input"
            placeholder="Search chats, jump to destination, or run action..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') props.onClose();
              if (e.key === 'Enter' && filteredActions[0]) {
                filteredActions[0].run();
                props.onClose();
              }
            }}
          />
          <kbd className="gv-kbd">Esc</kbd>
        </div>

        <div className="gv-palette-list">
          {searchResults.length > 0 && (
            <>
              <div className="gv-section-label">Matching Chats</div>
              {searchResults.map((r) => (
                <button
                  key={r.sessionId}
                  type="button"
                  className="gv-palette-item"
                  onClick={() => {
                    props.onSelectSession(r.sessionId);
                    props.onClose();
                  }}
                >
                  <span><strong>{r.title}</strong> — <span className="gv-muted">{r.snippet}</span></span>
                  <span className="gv-pill">Chat</span>
                </button>
              ))}
            </>
          )}

          <div className="gv-section-label">Actions ({filteredActions.length})</div>
          {filteredActions.map((a) => (
            <button
              key={a.id}
              type="button"
              className="gv-palette-item"
              onClick={() => {
                a.run();
                props.onClose();
              }}
            >
              <span>{a.label} <span className="gv-muted">· {a.group}</span></span>
              {a.shortcut && <kbd className="gv-kbd">{a.shortcut}</kbd>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function ShortcutsModal(props: { readonly open: boolean; readonly onClose: () => void }) {
  if (!props.open) return null;
  const rows = [
    ['Ctrl/Cmd + K', 'Open Command Palette & Cross-Session Search'],
    ['Ctrl/Cmd + F', 'In-Chat Message Search'],
    ['Ctrl/Cmd + B', 'Toggle Left Sidebar'],
    ['Ctrl/Cmd + ,', 'Open Settings Modal'],
    ['Ctrl/Cmd + Enter', 'Steer active turn immediately'],
    ['Enter / Shift+Enter', 'Send (or Queue while running) / Newline'],
    ['Esc', 'Dismiss modal or Stop active turn'],
    ['?', 'Toggle Keyboard Shortcuts Cheatsheet'],
  ];
  return (
    <div className="gv-modal-backdrop" onClick={props.onClose}>
      <div className="gv-modal" role="dialog" aria-label="Keyboard Shortcuts" onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between">
          <h3><Keyboard size={16} /> Keyboard Shortcuts</h3>
          <button type="button" className="gv-icon-btn" onClick={props.onClose}><X size={16} /></button>
        </div>
        <div className="gv-shortcuts-grid">
          {rows.map(([keys, desc]) => (
            <div key={keys} className="gv-row-between gv-shortcut-row">
              <span>{desc}</span>
              <kbd className="gv-kbd">{keys}</kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function ConnectionGate(props: {
  readonly connection: string;
  readonly lastError?: string | undefined;
  readonly onReconnect: (wsUrl: string, token: string) => void;
}) {
  const [wsUrl, setWsUrl] = useState('ws://127.0.0.1:4878/ws');
  const [token, setToken] = useState('');
  const [bootStatus, setBootStatus] = useState('');

  if (props.connection === 'connected') return null;

  return (
    <div className="gv-conn-banner">
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span>
          <strong>Daemon: {props.connection}</strong>
          {props.lastError ? ` — ${props.lastError}` : ''}
          {bootStatus ? ` · ${bootStatus}` : ''}
        </span>
        <div className="gv-row-wrap">
          {isTauriDesktop() && (
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              onClick={async () => {
                try {
                  const msg = await startLocalDaemon();
                  setBootStatus(msg);
                  // Poll daemon.json directly (bypassing stale sessionStorage) so the WebView connects with the newly minted token
                  for (let i = 0; i < 6; i += 1) {
                    await new Promise<void>((r) => setTimeout(r, 350));
                    const discovered = await discoverLocalDaemon();
                    if (discovered?.wsUrl && discovered.token) {
                      props.onReconnect(discovered.wsUrl, discovered.token);
                      break;
                    }
                  }
                } catch (err) {
                  setBootStatus(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              <Play size={13} /> Start Local Daemon
            </button>
          )}
          <input
            className="gv-input"
            style={{ width: 200 }}
            placeholder="ws://127.0.0.1:4878/ws"
            value={wsUrl}
            onChange={(e) => setWsUrl(e.target.value)}
          />
          <input
            className="gv-input"
            style={{ width: 150 }}
            type="password"
            placeholder="Bearer token..."
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn"
            onClick={() => props.onReconnect(wsUrl.trim(), token.trim())}
          >
            Connect
          </button>
        </div>
      </div>
    </div>
  );
}

export function ConfirmDialog(props: {
  readonly open: boolean;
  readonly title: string;
  readonly message: string;
  readonly confirmLabel?: string | undefined;
  readonly danger?: boolean | undefined;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  if (!props.open) return null;
  return (
    <div className="gv-modal-backdrop" onClick={props.onCancel}>
      <div className="gv-modal" role="alertdialog" aria-label={props.title} style={{ maxWidth: 420, padding: 18 }} onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between" style={{ marginBottom: 8 }}>
          <strong>{props.title}</strong>
          <button type="button" className="gv-icon-btn" onClick={props.onCancel}><X size={15} /></button>
        </div>
        <p className="gv-muted" style={{ margin: '0 0 16px' }}>{props.message}</p>
        <div className="gv-row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="gv-btn" onClick={props.onCancel}>Cancel</button>
          <button
            type="button"
            className={`gv-btn ${props.danger ? 'gv-btn-danger' : 'gv-btn-accent'}`}
            onClick={props.onConfirm}
          >
            {props.confirmLabel ?? 'Confirm'}
          </button>
        </div>
      </div>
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
      return (
        <div className="gv-empty-hero" style={{ padding: 32 }}>
          <h2>Something went wrong in the GoodVibes UI</h2>
          <pre className="gv-code">{this.state.error.message}</pre>
          <button type="button" className="gv-btn gv-btn-accent" onClick={() => this.setState({ error: null })}>
            Recover View
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
