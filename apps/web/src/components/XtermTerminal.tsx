import { useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { PtyStreamWriter, type PendingPtyChunk } from '../lib/pty-hydration.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import {
  createTerminalBackend,
  readTerminalTheme,
  type TerminalBackend,
  type TerminalBackendKind,
  type TerminalBackendPreference,
  type TerminalDisposable,
} from '../lib/terminal-backend.ts';
import { StepUpVerificationModal } from './Overlays.tsx';

export function XtermTerminal(props: {
  readonly client: GoodVibesClient;
  readonly ptyId: string;
  readonly isNativePty?: boolean | undefined;
  readonly preferredBackend?: TerminalBackendPreference | undefined;
  readonly createBackend?: typeof createTerminalBackend | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onSendToChat?: ((text: string) => void) | undefined;
  readonly onKill: (ptyId: string) => void;
}) {
  const {
    client,
    ptyId,
    isNativePty,
    preferredBackend = 'auto',
    createBackend = createTerminalBackend,
    onNotify,
    onSendToChat,
    onKill,
  } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel, cancelAll } = useStepUpRpc(client);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const backendRef = useRef<TerminalBackend | null>(null);
  const exitedRef = useRef(false);
  const [dims, setDims] = useState<{ cols: number; rows: number }>({ cols: 80, rows: 24 });
  const [exitedCode, setExitedCode] = useState<number | null>(null);
  const [activeBackendKind, setActiveBackendKind] = useState<TerminalBackendKind>('xterm');

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;

    exitedRef.current = false;
    setExitedCode(null);
    let disposed = false;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let ro: ResizeObserver | null = null;
    let themeObserver: MutationObserver | null = null;
    let dataDisposable: TerminalDisposable | null = null;
    let unsubEvents: (() => void) | null = null;
    let unsubState: (() => void) | null = null;
    let hydrateGen = 0;

    void createBackend({
      convertEol: isNativePty === false,
      theme: readTerminalTheme(),
      preference: preferredBackend,
      onBlockedHyperlink: () => {
        if (!disposed) onNotify('Blocked unsafe terminal hyperlink', 'error');
      },
    }).then(({ backend }) => {
      if (disposed) {
        backend.dispose();
        return;
      }

      backend.open(host);
      backendRef.current = backend;
      setActiveBackendKind(backend.kind);

      const writer = new PtyStreamWriter(backend);
      let hydrating = true;
      let suppressingReplayOnData = false;
      const pendingChunks: PendingPtyChunk[] = [];
      let pendingExitCode: number | null = null;
      let prevConn = client.getState().connection;

      const pushResize = (): void => {
        if (disposed || exitedRef.current) return;
        const fitted = backend.fit();
        if (!fitted) return;
        const { cols, rows } = fitted;
        setDims({ cols, rows });
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (!disposed && !exitedRef.current) {
            void callWithStepUp('pty.resize', { ptyId, cols, rows }).catch(() => {});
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
              backend.write(`\r\n\x1b[90m[process exited with code ${pendingExitCode}]\x1b[0m\r\n`);
              pendingExitCode = null;
            }
            hydrating = false;
            pushResize();
            if (focusAfter) backend.focus();
          })
          .catch(() => {
            if (disposed || hydrateGen !== gen) return;
            hydrating = false;
            suppressingReplayOnData = false;
            for (const item of pendingChunks) writer.writeChunk(item);
            pendingChunks.length = 0;
            if (pendingExitCode !== null) {
              backend.write(`\r\n\x1b[90m[process exited with code ${pendingExitCode}]\x1b[0m\r\n`);
              pendingExitCode = null;
            }
            pushResize();
          });
      };

      unsubEvents = client.subscribeEvents((env) => {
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
            backend.write(`\r\n\x1b[90m[process exited with code ${ev.exitCode}]\x1b[0m\r\n`);
          }
        }
      });

      // Re-hydrate PTY buffer whenever the client reconnects after a disconnect window
      unsubState = client.subscribeState((next) => {
        if (disposed) return;
        const wasDisconnected = prevConn !== 'connected';
        prevConn = next.connection;
        if (wasDisconnected && next.connection === 'connected') {
          hydrateFromDaemon(false);
        }
      });

      dataDisposable = backend.onData((data) => {
        if (disposed || exitedRef.current || suppressingReplayOnData) return;
        void callWithStepUp('pty.write', { ptyId, data }).catch((err) => {
          if (!disposed && !isStepUpCancelledError(err)) {
            onNotify(errMsg(err), 'error');
          }
        });
      });

      hydrateFromDaemon(true);

      ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => pushResize()) : null;
      ro?.observe(host);

      themeObserver = typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            if (!disposed) backend.setTheme(readTerminalTheme());
          })
        : null;
      themeObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    }).catch((err) => {
      if (!disposed) onNotify(errMsg(err), 'error');
    });

    return () => {
      disposed = true;
      hydrateGen += 1;
      if (resizeTimer) clearTimeout(resizeTimer);
      ro?.disconnect();
      themeObserver?.disconnect();
      dataDisposable?.dispose();
      unsubState?.();
      unsubEvents?.();
      backendRef.current?.dispose();
      backendRef.current = null;
    };
  }, [client, callWithStepUp, createBackend, ptyId, preferredBackend, onNotify]);

  useEffect(() => {
    return () => {
      cancelAll('Terminal switched before passkey step-up completed.');
    };
  }, [ptyId, cancelAll]);

  useEffect(() => {
    backendRef.current?.setConvertEol(isNativePty === false);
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
    void callWithStepUp('pty.write', { ptyId: reqPtyId, data: seq }).catch((err) => {
      if (
        mountedRef.current
        && activeClientRef.current === reqClient
        && activePtyIdRef.current === reqPtyId
        && !isStepUpCancelledError(err)
      ) {
        onNotify(errMsg(err), 'error');
      }
    });
    backendRef.current?.focus();
  };

  const extractRecentText = (): string => backendRef.current?.extractRecentText(120, 2400) ?? '';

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
          {dims.cols}×{dims.rows} · {activeBackendKind}{exitedCode !== null ? ` · exit ${exitedCode}` : ''}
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
        data-terminal-backend={activeBackendKind}
        aria-label="Interactive VT100 terminal"
      />
      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
