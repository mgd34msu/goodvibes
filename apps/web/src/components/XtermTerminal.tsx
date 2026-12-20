import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { openExternalUrl, parseSafeDaemonUrl } from '../lib/desktop-bridge.ts';
import { PtyStreamWriter, type PendingPtyChunk } from '../lib/pty-hydration.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';

function readXtermTheme() {
  const styles = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string): string => styles.getPropertyValue(name).trim() || fallback;
  return {
    background: v('--bg-canvas', '#0b0e14'),
    foreground: v('--text-primary', '#e8edf5'),
    cursor: v('--accent', '#2dd4bf'),
    cursorAccent: v('--bg-canvas', '#0b0e14'),
    selectionBackground: v('--accent-soft', 'rgba(45, 212, 191, 0.28)'),
    black: '#1e293b',
    red: v('--danger', '#f87171'),
    green: v('--success', '#34d399'),
    yellow: v('--warning', '#fbbf24'),
    blue: '#60a5fa',
    magenta: '#c084fc',
    cyan: v('--accent', '#2dd4bf'),
    white: '#e2e8f0',
    brightBlack: '#64748b',
    brightRed: '#fca5a5',
    brightGreen: '#6ee7b7',
    brightYellow: '#fde047',
    brightBlue: '#93c5fd',
    brightMagenta: '#e879f9',
    brightCyan: '#5eead4',
    brightWhite: '#ffffff',
  };
}

export function XtermTerminal(props: {
  readonly client: GoodVibesClient;
  readonly ptyId: string;
  readonly isNativePty?: boolean | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onSendToChat?: ((text: string) => void) | undefined;
  readonly onKill: (ptyId: string) => void;
}) {
  const { client, ptyId, isNativePty, onNotify, onSendToChat, onKill } = props;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const exitedRef = useRef(false);
  const [dims, setDims] = useState<{ cols: number; rows: number }>({ cols: 80, rows: 24 });
  const [exitedCode, setExitedCode] = useState<number | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;

    exitedRef.current = false;
    setExitedCode(null);
    let disposed = false;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "'Geist Mono', 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
      fontSize: 12.5,
      lineHeight: 1.32,
      scrollback: 5000,
      convertEol: isNativePty === false,
      theme: readXtermTheme(),
      linkHandler: {
        allowNonHttpProtocols: false,
        activate: (_event, text) => {
          const parsed = parseSafeDaemonUrl(text);
          if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
            if (!disposed) onNotify('Blocked unsafe terminal hyperlink', 'error');
            return;
          }
          const safeUrl = parsed.toString();
          if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
            if (!window.confirm(`Open external link from terminal?\n\n${safeUrl}`)) return;
          }
          void openExternalUrl(safeUrl).then((opened) => {
            if (!opened && !disposed) {
              onNotify('Blocked unsafe terminal hyperlink', 'error');
            }
          });
        },
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(host);
    termRef.current = term;

    const writer = new PtyStreamWriter(term);
    let hydrating = true;
    let suppressingReplayOnData = false;
    let hydrateGen = 0;
    const pendingChunks: PendingPtyChunk[] = [];
    let pendingExitCode: number | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let prevConn = client.getState().connection;

    const pushResize = (): void => {
      if (disposed || exitedRef.current) return;
      try {
        fitAddon.fit();
      } catch {
        return;
      }
      const cols = Math.max(20, term.cols);
      const rows = Math.max(8, term.rows);
      setDims({ cols, rows });
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!disposed && !exitedRef.current) {
          void client.call('pty.resize', { ptyId, cols, rows }).catch(() => {});
        }
      }, 90);
    };

    const hydrateFromDaemon = (focusAfter: boolean): void => {
      const gen = ++hydrateGen;
      hydrating = true;
      suppressingReplayOnData = true;
      void client
        .call<{ buffer: string; vtBuffer?: string; totalChars?: number }>('pty.buffer', { ptyId })
        .then((res) => {
          if (disposed || hydrateGen !== gen) return;
          const initial = typeof res.vtBuffer === 'string'
            ? res.vtBuffer
            : typeof res.buffer === 'string'
              ? res.buffer.replace(/\r?\n/g, '\r\n')
              : '';
          suppressingReplayOnData = true;
          writer.hydrate(initial, res.totalChars, pendingChunks, () => {
            if (!disposed && hydrateGen === gen) {
              suppressingReplayOnData = false;
            }
          });
          pendingChunks.length = 0;
          if (pendingExitCode !== null) {
            term.write(`\r\n\x1b[90m[process exited with code ${pendingExitCode}]\x1b[0m\r\n`);
            pendingExitCode = null;
          }
          hydrating = false;
          pushResize();
          if (focusAfter) term.focus();
        })
        .catch(() => {
          if (disposed || hydrateGen !== gen) return;
          hydrating = false;
          suppressingReplayOnData = false;
          for (const item of pendingChunks) writer.writeChunk(item);
          pendingChunks.length = 0;
          if (pendingExitCode !== null) {
            term.write(`\r\n\x1b[90m[process exited with code ${pendingExitCode}]\x1b[0m\r\n`);
            pendingExitCode = null;
          }
          pushResize();
        });
    };

    const unsubEvents = client.subscribeEvents((env) => {
      if (disposed) return;
      const ev = env.event;
      if (ev.type === 'pty.output' && ev.ptyId === ptyId) {
        const item: PendingPtyChunk = { chunk: ev.chunk, offset: ev.offset };
        if (hydrating) {
          pendingChunks.push(item);
        } else {
          writer.writeChunk(item);
        }
      } else if (ev.type === 'pty.exited' && ev.ptyId === ptyId) {
        exitedRef.current = true;
        setExitedCode(ev.exitCode);
        if (hydrating) {
          pendingExitCode = ev.exitCode;
        } else {
          term.write(`\r\n\x1b[90m[process exited with code ${ev.exitCode}]\x1b[0m\r\n`);
        }
      }
    });

    // Re-hydrate PTY buffer whenever the client reconnects after a disconnect window
    const unsubState = client.subscribeState((next) => {
      if (disposed) return;
      const wasDisconnected = prevConn !== 'connected';
      prevConn = next.connection;
      if (wasDisconnected && next.connection === 'connected') {
        hydrateFromDaemon(false);
      }
    });

    const dataDisposable = term.onData((data) => {
      if (disposed || exitedRef.current || suppressingReplayOnData) return;
      void client.call('pty.write', { ptyId, data }).catch((err) => {
        if (!disposed && !isStepUpCancelledError(err)) {
          onNotify(errMsg(err), 'error');
        }
      });
    });

    hydrateFromDaemon(true);

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => pushResize()) : null;
    ro?.observe(host);

    const themeObserver = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          if (!disposed) term.options.theme = readXtermTheme();
        })
      : null;
    themeObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    return () => {
      disposed = true;
      hydrateGen += 1;
      if (resizeTimer) clearTimeout(resizeTimer);
      ro?.disconnect();
      themeObserver?.disconnect();
      dataDisposable.dispose();
      unsubState();
      unsubEvents();
      term.dispose();
      termRef.current = null;
    };
  }, [client, ptyId, onNotify]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.convertEol = isNativePty === false;
    }
  }, [isNativePty]);

  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient>(client);
  activeClientRef.current = client;
  const activePtyIdRef = useRef<string>(ptyId);
  activePtyIdRef.current = ptyId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sendSeq = (seq: string): void => {
    if (exitedRef.current) return;
    const reqClient = client;
    const reqPtyId = ptyId;
    void reqClient.call('pty.write', { ptyId: reqPtyId, data: seq }).catch((err) => {
      if (
        mountedRef.current
        && activeClientRef.current === reqClient
        && activePtyIdRef.current === reqPtyId
        && !isStepUpCancelledError(err)
      ) {
        onNotify(errMsg(err), 'error');
      }
    });
    termRef.current?.focus();
  };

  const extractRecentText = (): string => {
    const term = termRef.current;
    if (!term) return '';
    const buf = term.buffer.active;
    const total = buf.length;
    const start = Math.max(0, total - 120);
    const out: string[] = [];
    for (let i = start; i < total; i += 1) {
      const line = buf.getLine(i);
      if (line) out.push(line.translateToString(true));
    }
    return out.join('\n').trim().slice(-2400);
  };

  return (
    <div className="gv-xterm-shell">
      <div className="gv-xterm-shortcuts">
        {([
          ['Ctrl+C', '\u0003'],
          ['Ctrl+D', '\u0004'],
          ['Ctrl+L', '\u000c'],
          ['Tab', '\t'],
          ['Esc', '\u001b'],
        ] as const).map(([label, seq]) => (
          <button
            key={label}
            type="button"
            className="gv-btn"
            disabled={exitedCode !== null}
            title={`Send ${label}`}
            onClick={() => sendSeq(seq)}
          >
            {label}
          </button>
        ))}
        <span className="gv-pill gv-mono">
          {dims.cols}×{dims.rows}{exitedCode !== null ? ` · exit ${exitedCode}` : ''}
        </span>
        {onSendToChat && (
          <button
            type="button"
            className="gv-btn"
            onClick={() => {
              const out = extractRecentText();
              if (out) onSendToChat(`Terminal output:\n\`\`\`\n${out}\n\`\`\``);
            }}
          >
            Send to Chat
          </button>
        )}
        <button type="button" className="gv-btn gv-btn-danger" onClick={() => onKill(ptyId)}>
          Kill
        </button>
      </div>
      <div
        ref={hostRef}
        className="gv-xterm-host"
        data-terminal-surface="true"
        aria-label="Interactive VT100 terminal"
      />
    </div>
  );
}
