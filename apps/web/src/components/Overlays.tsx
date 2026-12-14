import { Component, Suspense, lazy, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { Camera, Keyboard, Play, Search, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  bootstrapLocalLoopbackSession,
  discoverLocalDaemon,
  isLoopbackBrowserOrigin,
  isTauriDesktop,
  parseSafeDaemonUrl,
  startLocalDaemon,
  validateDaemonWsUrl,
} from '../lib/desktop-bridge.ts';
import { savePushDeviceId } from '../lib/push-client.ts';

const PairingQrScanner = lazy(() =>
  import('./PairingQrScanner.tsx').then((m) => ({ default: m.PairingQrScanner })),
);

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

function fuzzyScoreWeb(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx === 0) return 100;
  if (idx > 0) return 75 - Math.min(idx, 30);
  // Multi-word AND match (e.g. "git diff" matches "Open Diff & Git Multibuffer")
  const words = q.split(/\s+/).filter(Boolean);
  if (words.length > 1 && words.every((w) => t.includes(w))) return 60;
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) qi += 1;
  }
  return qi === q.length ? 30 : 0;
}

export function CommandPalette(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly client: GoodVibesClient | null;
  readonly actions: readonly PaletteAction[];
  readonly recentSessions?: readonly { readonly id: string; readonly title: string }[] | undefined;
  readonly onSelectSession: (sessionId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [searchResults, setSearchResults] = useState<Array<{ sessionId: string; title: string; snippet: string }>>([]);

  useEffect(() => {
    if (!props.open) {
      setQuery('');
      setActiveIndex(0);
      setSearchResults([]);
      return;
    }
    const q = query.trim();
    if (!q || !props.client) {
      setSearchResults([]);
      return;
    }
    let cancelled = false;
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
          if (cancelled) return;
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
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, props.open, props.client]);

  const q = query.trim();
  const visibleSessionResults = q
    ? searchResults
    : (props.recentSessions ?? []).slice(0, 5).map((s) => ({
        sessionId: s.id,
        title: s.title,
        snippet: 'Recent chat',
      }));
  const filteredActions = q
    ? props.actions
        .map((a) => ({ a, score: Math.max(fuzzyScoreWeb(q, a.label), fuzzyScoreWeb(q, `${a.group} ${a.label}`)) }))
        .filter((x) => x.score > 0)
        .sort((x, y) => y.score - x.score)
        .map((x) => x.a)
    : [...props.actions];
  const totalItems = visibleSessionResults.length + filteredActions.length;

  useEffect(() => {
    setActiveIndex(0);
  }, [query, visibleSessionResults.length, props.open]);

  if (!props.open) return null;

  const executeIndex = (idx: number): void => {
    if (idx < visibleSessionResults.length) {
      const hit = visibleSessionResults[idx];
      if (hit) {
        props.onSelectSession(hit.sessionId);
        props.onClose();
      }
      return;
    }
    const action = filteredActions[idx - visibleSessionResults.length];
    if (action) {
      action.run();
      props.onClose();
    }
  };

  return (
    <div className="gv-modal-backdrop" onClick={props.onClose}>
      <div className="gv-modal gv-palette" role="dialog" aria-label="Command Palette" onClick={(e) => e.stopPropagation()}>
        <div className="gv-palette-input-row">
          <Search size={16} />
          <input
            autoFocus
            className="gv-palette-input"
            placeholder="Search chats, jump to destination, or open any modal..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                props.onClose();
              } else if (e.key === 'ArrowDown' && totalItems > 0) {
                e.preventDefault();
                setActiveIndex((i) => (i + 1) % totalItems);
              } else if (e.key === 'ArrowUp' && totalItems > 0) {
                e.preventDefault();
                setActiveIndex((i) => (i - 1 + totalItems) % totalItems);
              } else if (e.key === 'Enter' && totalItems > 0) {
                e.preventDefault();
                executeIndex(activeIndex);
              }
            }}
          />
          <kbd className="gv-kbd">Esc</kbd>
        </div>

        <div className="gv-palette-list">
          {visibleSessionResults.length > 0 && (
            <>
              <div className="gv-section-label">{q ? 'Matching Chats' : 'Recent Chats'}</div>
              {visibleSessionResults.map((r, idx) => (
                <button
                  key={r.sessionId}
                  type="button"
                  className={`gv-palette-item ${activeIndex === idx ? 'active' : ''}`}
                  style={activeIndex === idx ? { background: 'var(--bg-hover, rgba(255,255,255,0.08))' } : undefined}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => executeIndex(idx)}
                >
                  <span><strong>{r.title}</strong> — <span className="gv-muted">{r.snippet}</span></span>
                  <span className="gv-pill">Chat</span>
                </button>
              ))}
            </>
          )}

          <div className="gv-section-label">Actions ({filteredActions.length})</div>
          {filteredActions.map((a, idx) => {
            const globalIdx = visibleSessionResults.length + idx;
            return (
              <button
                key={a.id}
                type="button"
                className={`gv-palette-item ${activeIndex === globalIdx ? 'active' : ''}`}
                style={activeIndex === globalIdx ? { background: 'var(--bg-hover, rgba(255,255,255,0.08))' } : undefined}
                onMouseEnter={() => setActiveIndex(globalIdx)}
                onClick={() => executeIndex(globalIdx)}
              >
                <span>{a.label} <span className="gv-muted">· {a.group}</span></span>
                {a.shortcut && <kbd className="gv-kbd">{a.shortcut}</kbd>}
              </button>
            );
          })}
        </div>
        <div className="gv-row-between gv-muted" style={{ padding: '6px 12px', fontSize: 11, borderTop: '1px solid var(--border)' }}>
          <span>↑↓ Navigate · Enter Open · Esc Close</span>
          <span>Ctrl+K / Ctrl+P</span>
        </div>
      </div>
    </div>
  );
}

export function ShortcutsModal(props: { readonly open: boolean; readonly onClose: () => void }) {
  if (!props.open) return null;
  const rows = [
    ['Ctrl/Cmd + K / P', 'Open Command Palette & Cross-Session Search'],
    ['Ctrl/Cmd + J', 'Toggle Developer Cockpit (Fleet / Diff / Terminal / Preview)'],
    ['Alt + N', 'Start New Chat'],
    ['Ctrl/Cmd + Shift + A', 'Open Session Artifacts Panel'],
    ['Ctrl/Cmd + F', 'In-Chat Message Search'],
    ['Ctrl/Cmd + B', 'Toggle Left Sidebar'],
    ['Ctrl/Cmd + ,', 'Open Settings Modal'],
    ['Ctrl/Cmd + Enter', 'Steer active turn immediately'],
    ['y / a / w / n', 'Resolve pending approval (Once / Session / Workspace / Deny)'],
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

function defaultBrowserWsUrl(initialDaemonUrl?: string): string {
  if (initialDaemonUrl) {
    const parsed = parseSafeDaemonUrl(initialDaemonUrl);
    if (parsed) {
      const wsProto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:';
      return `${wsProto}//${parsed.host}/ws`;
    }
  }
  if (typeof window !== 'undefined' && !isTauriDesktop() && window.location.protocol.startsWith('http')) {
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProto}//${window.location.host}/ws`;
  }
  return 'ws://127.0.0.1:4878/ws';
}

export function ConnectionGate(props: {
  readonly connection: string;
  readonly lastError?: string | undefined;
  readonly initialPairCode?: string | undefined;
  readonly initialDaemonUrl?: string | undefined;
  readonly crossOriginWarning?: boolean | undefined;
  readonly blockedExternalNotice?: { readonly wsUrl: string; readonly token?: string | undefined; readonly reason: string } | undefined;
  readonly onDismissBlockedExternal?: (() => void) | undefined;
  readonly onReconnect: (wsUrl: string, token: string) => void;
}) {
  const [mode, setMode] = useState<'direct' | 'pair'>(props.initialPairCode ? 'pair' : 'direct');
  const [wsUrl, setWsUrl] = useState(() => props.blockedExternalNotice?.wsUrl ?? defaultBrowserWsUrl(props.initialDaemonUrl));
  const [token, setToken] = useState(() => props.blockedExternalNotice?.token ?? '');
  const [pairCode, setPairCode] = useState(props.initialPairCode ?? '');
  const [deviceName, setDeviceName] = useState('Web Client');
  const [bootStatus, setBootStatus] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);
  const [qrCrossOriginWarning, setQrCrossOriginWarning] = useState(false);

  useEffect(() => {
    if (props.initialPairCode) {
      setMode('pair');
      setPairCode(props.initialPairCode);
    }
    if (props.initialDaemonUrl) {
      setWsUrl(defaultBrowserWsUrl(props.initialDaemonUrl));
    }
  }, [props.initialPairCode, props.initialDaemonUrl]);

  useEffect(() => {
    if (props.blockedExternalNotice) {
      setMode('direct');
      setWsUrl(props.blockedExternalNotice.wsUrl);
      setToken(props.blockedExternalNotice.token ?? '');
      setBootStatus(props.blockedExternalNotice.reason);
    }
  }, [props.blockedExternalNotice]);

  useEffect(() => {
    if (props.connection === 'connected' && !props.blockedExternalNotice) {
      setToken('');
      setPairCode('');
      setBootStatus('');
      setQrCrossOriginWarning(false);
    }
  }, [props.connection, props.blockedExternalNotice]);

  if (props.connection === 'connected' && !props.blockedExternalNotice) return null;

  const connectDirect = (): void => {
    const validated = validateDaemonWsUrl(wsUrl);
    if (!validated.ok) {
      setBootStatus(validated.error);
      return;
    }
    setBootStatus('');
    props.onReconnect(validated.wsUrl, token.trim());
  };

  const redeemPairCode = async (): Promise<void> => {
    const cleanCode = pairCode.trim();
    if (!cleanCode) return;
    const validated = validateDaemonWsUrl(wsUrl);
    if (!validated.ok) {
      setBootStatus(validated.error);
      return;
    }
    const redeemOrigin = validated.httpOrigin;
    const normalizedWsUrl = validated.wsUrl;
    try {
      const resp = await fetch(`${redeemOrigin}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: cleanCode,
          deviceName: deviceName.trim() || 'GoodVibes Client',
          principalId: `client-${Date.now().toString(36)}`,
        }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        bearerToken?: string;
        deviceToken?: string;
        device?: { id?: string };
        message?: string;
      };
      const issuedToken = data.bearerToken ?? data.deviceToken;
      if (!resp.ok || !data.ok || !issuedToken) {
        setBootStatus(data.message ?? `Pairing failed (HTTP ${resp.status})`);
        return;
      }
      if (typeof data.device?.id === 'string' && data.device.id.trim()) {
        savePushDeviceId(data.device.id.trim());
      }
      setPairCode('');
      setBootStatus('Paired! Connecting...');
      props.onReconnect(normalizedWsUrl, issuedToken);
    } catch (err) {
      setBootStatus(err instanceof Error ? err.message : String(err));
    }
  };

  const isAuthError = /\b401\b|unauthorized|authentication failed/i.test(props.lastError ?? '');
  const canLocalBootstrap = isLoopbackBrowserOrigin() && !props.initialPairCode && !props.blockedExternalNotice;

  return (
    <div className="gv-conn-banner">
      {(props.crossOriginWarning || qrCrossOriginWarning || props.blockedExternalNotice) && (
        <div className="gv-banner-warn gv-row-between" style={{ marginBottom: 8, gap: 8, flexWrap: 'wrap' }}>
          <span>
            {props.blockedExternalNotice
              ? props.blockedExternalNotice.reason
              : <>External daemon target detected from pairing link (<code>{wsUrl}</code>). Verify you trust this host before redeeming.</>}
          </span>
          {props.blockedExternalNotice && props.onDismissBlockedExternal && (
            <button
              type="button"
              className="gv-btn"
              onClick={() => {
                setBootStatus('');
                props.onDismissBlockedExternal?.();
              }}
            >
              Dismiss &amp; Keep Current Daemon
            </button>
          )}
        </div>
      )}
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
        <span>
          <strong>{isAuthError ? 'Disconnected from local daemon' : `Daemon: ${props.connection}`}</strong>
          {isAuthError
            ? <> — reconnect locally or sign in with a pairing code</>
            : props.lastError
              ? ` — ${props.lastError}`
              : ''}
          {bootStatus ? ` · ${bootStatus}` : ''}
        </span>
        <div className="gv-row-wrap">
          {canLocalBootstrap && (
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              onClick={async () => {
                setBootStatus('Connecting...');
                const ok = await bootstrapLocalLoopbackSession();
                if (ok) {
                  setBootStatus('');
                  props.onReconnect(defaultBrowserWsUrl(), '');
                } else {
                  setBootStatus('Could not reach local daemon — make sure goodvibes daemon is running');
                }
              }}
            >
              Connect Locally
            </button>
          )}
          <div className="gv-segmented" role="group" aria-label="Connection mode">
            <button type="button" className={`gv-segmented-btn ${mode === 'direct' ? 'active' : ''}`} onClick={() => setMode('direct')}>
              Direct
            </button>
            <button type="button" className={`gv-segmented-btn ${mode === 'pair' ? 'active' : ''}`} onClick={() => setMode('pair')}>
              Pair Code
            </button>
          </div>
          {isTauriDesktop() && (
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              onClick={async () => {
                try {
                  const msg = await startLocalDaemon();
                  setBootStatus(msg);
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
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                if (mode === 'direct') connectDirect();
                else void redeemPairCode();
              }
            }}
          />
          {mode === 'direct' ? (
            <>
              <input
                className="gv-input"
                style={{ width: 150 }}
                type="password"
                placeholder="Bearer token..."
                value={token}
                onChange={(e) => setToken(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') connectDirect();
                }}
              />
              <button
                type="button"
                className="gv-btn"
                onClick={connectDirect}
              >
                Connect
              </button>
            </>
          ) : (
            <>
              <input
                className="gv-input gv-mono"
                style={{ width: 130 }}
                placeholder="Pairing code"
                value={pairCode}
                onChange={(e) => setPairCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void redeemPairCode();
                }}
              />
              <input
                className="gv-input"
                style={{ width: 120 }}
                placeholder="Device name"
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
              />
              <button
                type="button"
                className="gv-btn"
                onClick={() => setScannerOpen(true)}
              >
                <Camera size={13} /> Scan QR
              </button>
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={!pairCode.trim()}
                onClick={() => void redeemPairCode()}
              >
                Redeem &amp; Connect
              </button>
            </>
          )}
        </div>
      </div>
      {scannerOpen && (
        <Suspense fallback={null}>
          <PairingQrScanner
            open={scannerOpen}
            onClose={() => setScannerOpen(false)}
            onDetected={(payload) => {
              setScannerOpen(false);
              setMode('pair');
              setPairCode(payload.code);
              setQrCrossOriginWarning(Boolean(payload.crossOriginWarning));
              if (payload.daemonUrl) {
                setWsUrl(defaultBrowserWsUrl(payload.daemonUrl));
              }
              setBootStatus(
                payload.crossOriginWarning
                  ? `Scanned cross-origin daemon ${payload.daemonUrl ?? ''} — verify the host before clicking Redeem & Connect.`
                  : `Scanned pairing code ${payload.code} — click Redeem & Connect.`,
              );
            }}
          />
        </Suspense>
      )}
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
  useEffect(() => {
    if (!props.open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        props.onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [props.open, props.onCancel]);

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
