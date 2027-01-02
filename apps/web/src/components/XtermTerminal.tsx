import { useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { fenced } from '../lib/code-fence.ts';
import { PtyStreamWriter, type PendingPtyChunk } from '../lib/pty-hydration.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError, quietly } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import {
  createTerminalBackend,
  readTerminalTheme,
  type TerminalBackend,
  type TerminalBackendKind,
  type TerminalBackendPreference,
  type TerminalDisposable,
} from '../lib/terminal-backend.ts';
import { TerminalInput } from '../lib/terminal-input.ts';
import { StepUpVerificationModal } from './Overlays.tsx';

const LINES_TO_SEND = 120;
/** What a person does in the terminal. */
const USES = ['pointerdown', 'focusin', 'keydown'] as const;

export function XtermTerminal(props: {
  readonly client: GoodVibesClient;
  readonly ptyId: string;
  readonly isNativePty?: boolean | undefined;
  /** It had ended before it was opened here. */
  readonly exitCode?: number | undefined;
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
  const inputRef = useRef<TerminalInput | null>(null);
  const exitCodeRef = useRef(props.exitCode ?? null);
  const exitedRef = useRef(false);
  /** Something was typed here since the last answer. */
  const isUsedRef = useRef(false);
  const [dims, setDims] = useState<{ cols: number; rows: number }>({ cols: 80, rows: 24 });
  const [exitedCode, setExitedCode] = useState<number | null>(null);
  const [activeBackendKind, setActiveBackendKind] = useState<TerminalBackendKind>('xterm');

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;

    let exitCode = exitCodeRef.current;
    exitedRef.current = exitCode !== null;
    setExitedCode(exitCode);
    let disposed = false;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let ro: ResizeObserver | null = null;
    let themeObserver: MutationObserver | null = null;
    let dataDisposable: TerminalDisposable | null = null;
    let unsubEvents: (() => void) | null = null;
    let unsubState: (() => void) | null = null;
    let hydrateGen = 0;
    // A terminal has one size and can be open in several windows. It gets that of the window in which it is used.
    const takeSize = (): void => {
      const own = backendRef.current;
      if (own && !disposed && !exitedRef.current) void quietly(client)('pty.resize', { ptyId, cols: own.cols, rows: own.rows }).catch(() => {});
    };
    const noteUse = ({ type }: Event): void => {
      if (type === 'keydown') isUsedRef.current = true;
      else takeSize();
    };
    // xterm hands on none of the keys it takes.
    for (const type of USES) host.addEventListener(type, noteUse, true);
    const send = async (data: string): Promise<void> => {
      const { cols, rows } = await callWithStepUp<{ readonly cols?: number; readonly rows?: number }>('pty.write', { ptyId, data });
      const own = backendRef.current;
      // What a terminal answers a program by itself comes from every window: each would take the size back from the other.
      if (!isUsedRef.current || !own || cols === undefined) return;
      isUsedRef.current = false;
      if (cols !== own.cols || rows !== own.rows) takeSize();
    };
    const input = new TerminalInput(
      send,
      (err) => { if (!disposed && !isStepUpCancelledError(err)) onNotify(errMsg(err), 'error'); },
    );
    inputRef.current = input;

    void createBackend({
      convertEol: isNativePty === false,
      theme: readTerminalTheme(),
      preference: preferredBackend,
      onBlockedHyperlink: () => {
        if (!disposed) onNotify("This link can't be opened: there is a name or password in its address.", 'error');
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
      const say = (line: string): void => backend.write(`\r\n\x1b[90m${line}\x1b[0m\r\n`);
      const sayItEnded = (): void => { if (exitCode !== null) say(exitCode === 0 ? 'The terminal has ended.' : `The terminal has ended with code ${exitCode}.`); };
      let prevConn = client.getState().connection;

      const pushResize = (): void => {
        if (disposed) return;
        const fitted = backend.fit();
        if (!fitted) return;
        const { cols, rows } = fitted;
        setDims({ cols, rows });
        if (exitedRef.current) return;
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
          .call<{ buffer: string; vtBuffer?: string; totalChars?: number; cols?: number; rows?: number }>('pty.buffer', { ptyId })
          .then((res) => {
            if (disposed || hydrateGen !== gen) return;
            const initial = typeof res.vtBuffer === 'string'
              ? res.vtBuffer
              : typeof res.buffer === 'string'
                ? res.buffer.replace(/\r?\n/g, '\r\n')
                : '';
            suppressingReplayOnData = true;
            // What a program has drawn belongs to the size it had. The one there is room for here comes after that.
            if (res.cols && res.rows) backend.resize(res.cols, res.rows);
            writer.hydrate(initial, res.totalChars, pendingChunks, () => {
              if (disposed || hydrateGen !== gen) return;
              suppressingReplayOnData = false;
              pushResize();
            });
            pendingChunks.length = 0;
            sayItEnded();
            hydrating = false;
            if (focusAfter) backend.focus();
          })
          .catch((err: unknown) => {
            if (disposed || hydrateGen !== gen) return;
            hydrating = false;
            suppressingReplayOnData = false;
            say(`What this terminal has shown so far could not be loaded: ${errMsg(err)}`);
            for (const item of pendingChunks) writer.writeChunk(item);
            pendingChunks.length = 0;
            sayItEnded();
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
          exitCode = ev.exitCode;
          exitCodeRef.current = exitCode;
          setExitedCode(ev.exitCode);
          if (!hydrating) sayItEnded();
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
        input.write(data);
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
      for (const type of USES) host.removeEventListener(type, noteUse, true);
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
      cancelAll('Another terminal was opened before the passkey was used.');
    };
  }, [ptyId, cancelAll]);

  useEffect(() => {
    backendRef.current?.setConvertEol(isNativePty === false);
  }, [isNativePty]);

  const sendSeq = (seq: string): void => {
    if (exitedRef.current) return;
    isUsedRef.current = true;
    inputRef.current?.write(seq);
    backendRef.current?.focus();
  };

  const sendToChat = (): void => {
    const { text = '', linesBefore = 0 } = backendRef.current?.extractRecentText(LINES_TO_SEND) ?? {};
    if (!text) return onNotify('The terminal has shown nothing yet.', 'info');
    const left = linesBefore > 0 ? `, the last ${LINES_TO_SEND} lines of it. ${linesBefore.toLocaleString('en-US')} more come before them` : '';
    onSendToChat?.(`Terminal output${left}:\n${fenced(text)}`);
    if (left) onNotify(`The last ${LINES_TO_SEND} lines are sent. To send others, mark them first.`, 'info');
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
          {dims.cols}×{dims.rows}{exitedCode === null ? '' : exitedCode === 0 ? ' · ended' : ` · ended with code ${exitedCode}`}
        </span>
        {onSendToChat && (
          <button type="button" className="gv-btn" title={`Sends what is marked, otherwise the last ${LINES_TO_SEND} lines`} onClick={sendToChat}>
            Send to Chat
          </button>
        )}
        <button type="button" className="gv-btn gv-btn-danger" onClick={() => onKill(ptyId)}>
          Close
        </button>
      </div>
      <div
        ref={hostRef}
        className="gv-xterm-host"
        data-terminal-surface="true"
        data-terminal-backend={activeBackendKind}
        aria-label="Terminal"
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
