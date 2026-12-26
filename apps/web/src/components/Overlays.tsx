import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Camera, KeyRound, Keyboard, Play, RefreshCw, Search, ShieldCheck, X } from 'lucide-react';
import { isTopmostModal, renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { SHORTCUT_REGISTRY } from '../lib/shortcut-registry.ts';
import { ErrorBoundary, ToastStack, type ToastItem } from './AppChromeOverlays.tsx';
import { OidcSsoLoginButton } from './OidcSsoControls.tsx';
import { RelayPairForm } from './RelayPairForm.tsx';
import {
  relayBase64UrlDecode,
  type GoodVibesClient,
  type ParsedRelayPairingPayload,
  type redeemPairingCodeOverRelay,
} from '@goodvibes/client-runtime';
import {
  getDaemonBootDiagnostics,
  restartLocalDaemon,
  startLocalDaemon,
  type DaemonBootDiagnostics,
} from '../lib/desktop-actions.ts';
import {
  bootstrapLocalLoopbackSessionDetailed,
  defaultSameOriginWsUrl,
  discoverLocalDaemon,
  isLoopbackBrowserOrigin,
  isTauriDesktop,
  parseSafeDaemonUrl,
  subscribeDesktopDaemonEvents,
  triggerGuardedLocalReauthReload,
  validateDaemonWsUrl,
  waitForDesktopDaemon,
} from '../lib/desktop-bridge.ts';
import { savePushDeviceId } from '../lib/push-client.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isInputMethodKey } from '../lib/safe-browser.ts';
import {
  encodeWebAuthnStepUpAssertion,
  extractStepUpPrompt,
  isStepUpRequiredError,
  mintStepUpChallenge,
  parseStepUpChallenge,
  resolveStepUpRpcBinding,
  type StepUpChallengeData,
  type StepUpChallengePrompt,
  type StepUpRpcClient,
} from '../lib/step-up-rpc.ts';

export {
  extractStepUpPrompt,
  isStepUpRequiredError,
  parseStepUpChallenge,
  type StepUpChallengeData,
  type StepUpChallengePrompt,
};

const PairingQrScanner = lazy(() =>
  import('./PairingQrScanner.tsx').then((m) => ({ default: m.PairingQrScanner })),
);

export { ErrorBoundary, ToastStack, useModalPortalTarget, type ToastItem };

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
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({
    open: props.open,
    backdropRef,
    dialogRef,
    portalTarget,
    layer: 'default',
    onEscape: props.onClose,
  });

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
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        });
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

  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={() => props.onClose()}>
      <div ref={dialogRef} tabIndex={-1} className="gv-modal gv-palette" role="dialog" aria-modal="true" aria-label="Command Palette" onClick={(e) => e.stopPropagation()}>
        <div className="gv-palette-input-row">
          <Search size={16} />
          <input
            autoFocus
            className="gv-palette-input"
            placeholder="Search chats, jump to destination, or open any modal..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (isInputMethodKey(e)) return;
              if (e.key === 'Escape') {
                if (e.defaultPrevented || !isTopmostModal(dialogRef.current)) return;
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
  return renderInModalPortal(modal, portalTarget);
}

export function ShortcutsModal(props: { readonly open: boolean; readonly onClose: () => void }) {
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({
    open: props.open,
    backdropRef,
    dialogRef,
    portalTarget,
    layer: 'default',
    onEscape: props.onClose,
  });

  if (!props.open) return null;
  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={() => props.onClose()}>
      <div ref={dialogRef} tabIndex={-1} className="gv-modal" role="dialog" aria-modal="true" aria-label="Keyboard Shortcuts" onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between">
          <h3><Keyboard size={16} /> Keyboard Shortcuts</h3>
          <button type="button" className="gv-icon-btn" aria-label="Close keyboard shortcuts" onClick={() => props.onClose()}><X size={16} /></button>
        </div>
        <div className="gv-shortcuts-grid">
          {SHORTCUT_REGISTRY.map((spec) => (
            <div key={spec.id} className="gv-row-between gv-shortcut-row">
              <span>{spec.description}</span>
              <kbd className="gv-kbd">{spec.displayKeys}</kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}

function defaultBrowserWsUrl(initialDaemonUrl?: string): string {
  if (initialDaemonUrl) {
    const parsed = parseSafeDaemonUrl(initialDaemonUrl);
    if (parsed) {
      const wsProto = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : 'ws:';
      const cleanPath = parsed.pathname.replace(/\/+$/, '');
      const wsPath = cleanPath.endsWith('/ws') ? cleanPath : `${cleanPath}/ws`;
      return `${wsProto}//${parsed.host}${wsPath}`;
    }
  }
  if (typeof window !== 'undefined' && !isTauriDesktop() && window.location.protocol.startsWith('http')) {
    return defaultSameOriginWsUrl();
  }
  return 'ws://127.0.0.1:4878/ws';
}

/**
 * Mint (or reuse an already-issued) request-bound WebAuthn step-up challenge and invoke
 * `navigator.credentials.get` to produce the base64url assertion expected by the daemon.
 */
export async function requestWebAuthnStepUpAssertion(input: {
  readonly client: StepUpRpcClient | null;
  readonly prompt: StepUpChallengePrompt;
  readonly credentialsGet?: ((options: CredentialRequestOptions) => Promise<Credential | null>) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<string> {
  const credentialsGet = input.credentialsGet
    ?? (typeof navigator !== 'undefined' && navigator.credentials?.get
      ? (opts: CredentialRequestOptions) => navigator.credentials.get(opts)
      : undefined);
  if (!credentialsGet) {
    throw new Error('WebAuthn passkey step-up is unavailable in this browser.');
  }

  let challenge = input.prompt.stepUpChallenge;
  if (!challenge) {
    if (!input.client) {
      throw new Error('Daemon client unavailable to mint WebAuthn step-up challenge.');
    }
    challenge = await mintStepUpChallenge(
      input.client,
      input.prompt,
      input.fetchImpl ? { fetchImpl: input.fetchImpl } : undefined,
    );
  }

  const challengeBytes = relayBase64UrlDecode(challenge.challenge);
  const challengeBuf = new ArrayBuffer(challengeBytes.byteLength);
  new Uint8Array(challengeBuf).set(challengeBytes);

  const allowCredentials: PublicKeyCredentialDescriptor[] | undefined = challenge.allowCredentialIds?.map((id) => {
    const rawId = relayBase64UrlDecode(id);
    const idBuf = new ArrayBuffer(rawId.byteLength);
    new Uint8Array(idBuf).set(rawId);
    return { type: 'public-key', id: idBuf };
  });

  const cred = await credentialsGet({
    publicKey: {
      challenge: challengeBuf,
      ...(challenge.rpId ? { rpId: challenge.rpId } : {}),
      ...(allowCredentials && allowCredentials.length > 0 ? { allowCredentials } : {}),
      userVerification: 'required',
      timeout: challenge.timeoutMs ?? 60_000,
    },
  });
  if (!cred || cred.type !== 'public-key') {
    throw new Error('Passkey step-up assertion was cancelled.');
  }
  const pk = cred as PublicKeyCredential;
  return encodeWebAuthnStepUpAssertion(pk);
}

export function StepUpVerificationModal(props: {
  readonly open: boolean;
  readonly prompt: StepUpChallengePrompt | null;
  readonly client: StepUpRpcClient | null;
  readonly performAssertion?: ((prompt: StepUpChallengePrompt) => Promise<string>) | undefined;
  readonly onVerified: (assertion: string, promptId?: string) => void | Promise<void>;
  readonly onCancel: (promptId?: string) => void;
}) {
  const [verifying, setVerifying] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [overrideChallenge, setOverrideChallenge] = useState<StepUpChallengeData | null | undefined>(undefined);
  const promptGenRef = useRef(0);
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const isOpen = props.open && props.prompt !== null;

  const promptIdentityKey = props.prompt
    ? [
        props.prompt.promptId ?? '',
        props.prompt.code ?? '',
        props.prompt.method,
        props.prompt.path,
        props.prompt.sessionId ?? '',
        props.prompt.refusalCode ?? '',
        props.prompt.reason ?? '',
        props.prompt.stepUpChallenge?.challengeId ?? '',
        props.prompt.stepUpChallenge?.challenge ?? '',
      ].join('\u0000')
    : '';

  useEffect(() => {
    promptGenRef.current += 1;
    setVerifyError(null);
    setVerifying(false);
    setOverrideChallenge(undefined);
  }, [props.open, props.prompt, promptIdentityKey]);

  const handleCancelClick = useCallback((): void => {
    if (verifying) return;
    promptGenRef.current += 1;
    setVerifying(false);
    setVerifyError(null);
    setOverrideChallenge(undefined);
    props.onCancel(props.prompt?.promptId);
  }, [props.onCancel, props.prompt?.promptId, verifying]);

  useModalFocusTrap({
    open: isOpen,
    backdropRef,
    dialogRef,
    portalTarget,
    layer: 'stepup',
    onEscape: () => {
      if (!verifying) handleCancelClick();
    },
  });

  if (!isOpen || !props.prompt) return null;
  const prompt = props.prompt;
  const activeChallenge = overrideChallenge === undefined ? prompt.stepUpChallenge : (overrideChallenge ?? undefined);

  const handleVerify = async (): Promise<void> => {
    if (verifying) return;
    const gen = promptGenRef.current;
    const boundPromptId = prompt.promptId;
    setVerifying(true);
    setVerifyError(null);
    const effectivePrompt: StepUpChallengePrompt =
      overrideChallenge === undefined
        ? prompt
        : { ...prompt, stepUpChallenge: overrideChallenge ?? undefined };
    let assertionSubmitted = false;
    try {
      const assertion = props.performAssertion
        ? await props.performAssertion(effectivePrompt)
        : await requestWebAuthnStepUpAssertion({ client: props.client, prompt: effectivePrompt });
      if (promptGenRef.current !== gen) return;
      assertionSubmitted = true;
      await props.onVerified(assertion, boundPromptId);
    } catch (err) {
      if (promptGenRef.current !== gen) return;
      if (assertionSubmitted) {
        const retryPrompt = extractStepUpPrompt(err);
        setOverrideChallenge(retryPrompt?.stepUpChallenge ?? null);
      }
      setVerifyError(errMsg(err));
    } finally {
      if (promptGenRef.current === gen) {
        setVerifying(false);
      }
    }
  };

  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop gv-modal-layer-stepup" onClick={handleCancelClick}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Passkey Step-Up Verification"
        style={{ maxWidth: 460, padding: 18 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between" style={{ marginBottom: 8 }}>
          <strong><ShieldCheck size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />Passkey Step-Up Verification</strong>
          <button type="button" className="gv-icon-btn" aria-label="Close step-up dialog" disabled={verifying} onClick={handleCancelClick}>
            <X size={15} />
          </button>
        </div>
        <p className="gv-muted" style={{ margin: '0 0 10px', fontSize: 13 }}>
          {prompt.reason ?? 'This relayed action requires hardware passkey confirmation (WebAuthn STEP_UP_REQUIRED).'}
        </p>
        <div className="gv-row-wrap" style={{ gap: 6, marginBottom: 10, fontSize: 11 }}>
          <span className="gv-pill"><code>{prompt.method}</code></span>
          <span className="gv-pill"><code>{prompt.path}</code></span>
          {prompt.refusalCode && <span className="gv-pill gv-pill-warn">{prompt.refusalCode}</span>}
          {activeChallenge && <span className="gv-pill gv-pill-ok">challenge ready</span>}
        </div>
        {prompt.nextAction && (
          <div className="gv-muted" style={{ fontSize: 12, marginBottom: 8 }}>
            Next action: <strong>{prompt.nextAction}</strong>
          </div>
        )}
        {prompt.next && prompt.next.length > 0 && (
          <ul className="gv-muted" style={{ margin: '0 0 12px', paddingLeft: 18, fontSize: 12 }}>
            {prompt.next.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ul>
        )}
        {verifyError && (
          <div className="gv-banner-warn" role="alert" style={{ marginBottom: 10, fontSize: 12 }}>
            {verifyError}
          </div>
        )}
        <div className="gv-row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="gv-btn" disabled={verifying} onClick={handleCancelClick}>
            Cancel
          </button>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            data-modal-initial-focus="true"
            disabled={verifying}
            onClick={() => void handleVerify()}
          >
            <KeyRound size={13} /> {verifying ? 'Waiting for Passkey…' : 'Verify with Passkey'}
          </button>
        </div>
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}

export function ConnectionGate(props: {
  readonly connection: string;
  readonly lastError?: string | undefined;
  readonly initialPairCode?: string | undefined;
  readonly initialDaemonUrl?: string | undefined;
  readonly crossOriginWarning?: boolean | undefined;
  readonly blockedExternalNotice?: { readonly wsUrl: string; readonly token?: string | undefined; readonly reason: string } | undefined;
  readonly stepUpPrompt?: StepUpChallengePrompt | null | undefined;
  readonly client?: StepUpRpcClient | null | undefined;
  readonly onStepUpVerified?: ((assertion: string, prompt?: StepUpChallengePrompt) => void | Promise<void>) | undefined;
  readonly onDismissStepUp?: (() => void) | undefined;
  readonly onDismissPair?: (() => void) | undefined;
  readonly onDismissBlockedExternal?: (() => void) | undefined;
  readonly onReconnect: (wsUrl: string, token: string) => void;
  readonly onReconnectRelay?: ((relay: ParsedRelayPairingPayload, token: string) => void) | undefined;
  readonly redeemOverRelay?: typeof redeemPairingCodeOverRelay | undefined;
}) {
  const [mode, setMode] = useState<'direct' | 'pair' | 'relay'>(props.initialPairCode ? 'pair' : 'direct');
  const safeWsUrlRef = useRef<string>(defaultBrowserWsUrl(props.crossOriginWarning ? undefined : props.initialDaemonUrl));
  const [wsUrl, setWsUrl] = useState(() => props.blockedExternalNotice?.wsUrl ?? defaultBrowserWsUrl(props.initialDaemonUrl));
  const [token, setToken] = useState(() => props.blockedExternalNotice?.token ?? '');
  const [pairCode, setPairCode] = useState(props.initialPairCode ?? '');
  const [relayPayloadInput, setRelayPayloadInput] = useState('');
  const [deviceName, setDeviceName] = useState('Web Client');
  const [bootStatus, setBootStatus] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);
  const [qrCrossOriginWarning, setQrCrossOriginWarning] = useState(false);
  const [stepUpModalOpen, setStepUpModalOpen] = useState(false);
  const [connectBusy, setConnectBusy] = useState(false);
  const [bootDiagnostics, setBootDiagnostics] = useState<DaemonBootDiagnostics | null>(null);
  const [startingDaemon, setStartingDaemon] = useState(false);
  const [restartingDaemon, setRestartingDaemon] = useState(false);
  const [refreshingDiagnostics, setRefreshingDiagnostics] = useState(false);
  const userConnectGenRef = useRef(0);
  const localBootPollGenRef = useRef(0);
  const onReconnectRef = useRef(props.onReconnect);
  onReconnectRef.current = props.onReconnect;
  const isDesktop = isTauriDesktop();
  const prevConnectionRef = useRef(props.connection);
  const prevClientRef = useRef(props.client);
  const prevModeRef = useRef(mode);
  const prevBlockedNoticeRef = useRef(props.blockedExternalNotice);
  const prevInitialPairCodeRef = useRef(props.initialPairCode);
  const acceptedExternalWsRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const hasPendingPair = Boolean(props.initialPairCode);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      userConnectGenRef.current += 1;
      localBootPollGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const prevConnection = prevConnectionRef.current;
    prevConnectionRef.current = props.connection;
    // Only cancel in-flight pairing/boot attempts when transitioning into a live connection
    // (never on background reconnecting <-> disconnected churn while /api/pair/redeem is in flight,
    // and never when a #pair= handoff link is actively awaiting user redemption).
    if (prevConnection !== 'connected' && props.connection === 'connected' && !props.blockedExternalNotice && !hasPendingPair) {
      userConnectGenRef.current += 1;
      localBootPollGenRef.current += 1;
      setConnectBusy(false);
    }
  }, [props.connection, props.blockedExternalNotice, hasPendingPair]);

  useEffect(() => {
    if (prevClientRef.current !== props.client) {
      prevClientRef.current = props.client;
      userConnectGenRef.current += 1;
      localBootPollGenRef.current += 1;
      setConnectBusy(false);
    }
  }, [props.client]);

  useEffect(() => {
    if (prevModeRef.current !== mode) {
      prevModeRef.current = mode;
      userConnectGenRef.current += 1;
      localBootPollGenRef.current += 1;
      setConnectBusy(false);
    }
  }, [mode]);

  const effectiveStepUpPrompt = useMemo<StepUpChallengePrompt | null>(() => {
    if (props.stepUpPrompt) return props.stepUpPrompt;
    if (!props.lastError || !isStepUpRequiredError(props.lastError)) return null;
    const fallbackBinding = /\/api\/ws-ticket\b/i.test(props.lastError)
      ? { method: 'POST' as const, path: '/api/ws-ticket' }
      : /\/api\/browser-session\b/i.test(props.lastError)
        ? { method: 'POST' as const, path: '/api/browser-session' }
        : resolveStepUpRpcBinding(props.client, 'shell.snapshot');
    return extractStepUpPrompt(props.lastError, fallbackBinding);
  }, [props.stepUpPrompt, props.lastError, props.client]);

  useEffect(() => {
    const prevPairCode = prevInitialPairCodeRef.current;
    prevInitialPairCodeRef.current = props.initialPairCode;
    if (props.initialPairCode) {
      setMode('pair');
      setPairCode(props.initialPairCode);
    } else if (prevPairCode) {
      if (!acceptedExternalWsRef.current) {
        setWsUrl(safeWsUrlRef.current);
      }
      setPairCode('');
      setQrCrossOriginWarning(false);
      setBootStatus('');
    }
    if (props.initialDaemonUrl) {
      const nextUrl = defaultBrowserWsUrl(props.initialDaemonUrl);
      if (!props.crossOriginWarning && !props.blockedExternalNotice) {
        safeWsUrlRef.current = nextUrl;
      }
      setWsUrl(nextUrl);
    }
  }, [props.initialPairCode, props.initialDaemonUrl, props.crossOriginWarning, props.blockedExternalNotice]);

  useEffect(() => {
    const prevNotice = prevBlockedNoticeRef.current;
    prevBlockedNoticeRef.current = props.blockedExternalNotice;
    if (props.blockedExternalNotice) {
      acceptedExternalWsRef.current = null;
      setMode('direct');
      setWsUrl(props.blockedExternalNotice.wsUrl);
      setToken(props.blockedExternalNotice.token ?? '');
      setBootStatus(props.blockedExternalNotice.reason);
    } else if (prevNotice) {
      // Blocked external ?ws= was dismissed/cleared: immediately revert poisoned wsUrl & token
      // unless the user explicitly connected to that exact external target.
      if (acceptedExternalWsRef.current !== prevNotice.wsUrl) {
        setWsUrl(safeWsUrlRef.current);
        setToken('');
        setQrCrossOriginWarning(false);
        setBootStatus('');
      }
      acceptedExternalWsRef.current = null;
    }
  }, [props.blockedExternalNotice]);

  useEffect(() => {
    if (!effectiveStepUpPrompt) {
      setStepUpModalOpen(false);
    }
  }, [effectiveStepUpPrompt]);

  useEffect(() => {
    if (props.connection === 'connected' && !props.blockedExternalNotice && !effectiveStepUpPrompt && !hasPendingPair) {
      setWsUrl(safeWsUrlRef.current);
      setToken('');
      setPairCode('');
      setRelayPayloadInput('');
      setBootStatus('');
      setQrCrossOriginWarning(false);
      setBootDiagnostics(null);
      setStartingDaemon(false);
      setRestartingDaemon(false);
    }
  }, [props.connection, props.blockedExternalNotice, effectiveStepUpPrompt, hasPendingPair]);

  const refreshBootDiagnostics = useCallback(async (): Promise<void> => {
    if (!isTauriDesktop()) return;
    setRefreshingDiagnostics(true);
    try {
      const diag = await getDaemonBootDiagnostics();
      if (mountedRef.current && diag) setBootDiagnostics(diag);
    } finally {
      if (mountedRef.current) setRefreshingDiagnostics(false);
    }
  }, []);

  const reconnectDiscoveredLocal = useCallback(async (fallbackUrl?: string | null): Promise<void> => {
    const discovered = await discoverLocalDaemon();
    if (!mountedRef.current) return;
    if (discovered?.wsUrl) { onReconnectRef.current(discovered.wsUrl, discovered.token ?? ''); return; }
    if (fallbackUrl) {
      const v = validateDaemonWsUrl(fallbackUrl);
      if (v.ok) onReconnectRef.current(v.wsUrl, '');
    }
  }, []);

  useEffect(() => {
    if (!isDesktop || props.connection === 'connected') return undefined;
    let cancelled = false;
    const syncDiagnostics = (): void => {
      void getDaemonBootDiagnostics().then((diag) => {
        if (!cancelled && mountedRef.current && diag) setBootDiagnostics(diag);
      });
    };
    syncDiagnostics();
    const unsub = subscribeDesktopDaemonEvents({
      onBootError: (ev) => {
        if (cancelled || !mountedRef.current) return;
        const lines = ev.logTail ? ev.logTail.split(/\r?\n/).filter(Boolean) : [];
        setBootDiagnostics((prev) => ({ logPath: prev?.logPath ?? '', lastError: ev.message, tailLines: lines.length ? lines : (prev?.tailLines ?? []), daemonAlive: false }));
        syncDiagnostics();
      },
      onReady: (ev) => {
        if (cancelled || !mountedRef.current) return;
        syncDiagnostics();
        if (!hasPendingPair && !props.blockedExternalNotice) void reconnectDiscoveredLocal(ev.wsUrl || ev.url);
      },
    });
    return () => { cancelled = true; unsub(); };
  }, [hasPendingPair, isDesktop, props.blockedExternalNotice, props.connection, props.lastError, reconnectDiscoveredLocal]);

  const handleStartLocalDaemon = useCallback(async (): Promise<void> => {
    if (!isTauriDesktop() || startingDaemon || restartingDaemon) return;
    const pollGen = ++localBootPollGenRef.current;
    setStartingDaemon(true);
    setBootStatus('Starting local daemon…');
    try {
      const msg = await startLocalDaemon();
      if (!mountedRef.current || localBootPollGenRef.current !== pollGen) return;
      setBootStatus(msg || 'Local daemon start requested…');
      const waited = await waitForDesktopDaemon({ timeoutMs: 4000, fallbackPollIntervalMs: 400 });
      if (!mountedRef.current || localBootPollGenRef.current !== pollGen) return;
      await refreshBootDiagnostics();
      if (!mountedRef.current || localBootPollGenRef.current !== pollGen) return;
      if (waited.status === 'ready') {
        onReconnectRef.current(waited.info.wsUrl, waited.info.token ?? '');
      } else if (waited.status === 'boot-error') {
        setBootStatus(waited.error.message);
      } else {
        await reconnectDiscoveredLocal();
      }
    } catch (err) {
      if (mountedRef.current && localBootPollGenRef.current === pollGen) {
        setBootStatus(errMsg(err));
        void refreshBootDiagnostics();
      }
    } finally {
      if (mountedRef.current && localBootPollGenRef.current === pollGen) setStartingDaemon(false);
    }
  }, [reconnectDiscoveredLocal, refreshBootDiagnostics, restartingDaemon, startingDaemon]);

  const handleRestartLocalDaemon = useCallback(async (): Promise<void> => {
    if (!isTauriDesktop() || restartingDaemon || startingDaemon) return;
    const pollGen = ++localBootPollGenRef.current;
    setRestartingDaemon(true);
    setBootStatus('Restarting local daemon…');
    try {
      const res = await restartLocalDaemon();
      if (!mountedRef.current || localBootPollGenRef.current !== pollGen) return;
      if (!res) {
        await refreshBootDiagnostics();
        if (mountedRef.current && localBootPollGenRef.current === pollGen) setBootStatus('Failed to restart local daemon — inspect desktop-daemon-boot.log.');
        return;
      }
      setBootDiagnostics({ logPath: res.logPath, lastError: res.lastError, tailLines: res.tailLines, daemonAlive: res.daemonAlive });
      setBootStatus(res.message || (res.ok ? 'Local daemon restarted.' : 'Local daemon restart failed.'));
      if (res.ok) await reconnectDiscoveredLocal(res.wsUrl ?? res.url);
    } catch (err) {
      if (mountedRef.current && localBootPollGenRef.current === pollGen) {
        setBootStatus(errMsg(err));
        void refreshBootDiagnostics();
      }
    } finally {
      if (mountedRef.current && localBootPollGenRef.current === pollGen) setRestartingDaemon(false);
    }
  }, [reconnectDiscoveredLocal, refreshBootDiagnostics, restartingDaemon, startingDaemon]);

  if (props.connection === 'connected' && !props.blockedExternalNotice && !effectiveStepUpPrompt && !hasPendingPair) return null;

  const connectDirect = (): void => {
    userConnectGenRef.current += 1;
    localBootPollGenRef.current += 1;
    const validated = validateDaemonWsUrl(wsUrl);
    if (!validated.ok) {
      setBootStatus(validated.error);
      return;
    }
    acceptedExternalWsRef.current = validated.wsUrl;
    safeWsUrlRef.current = validated.wsUrl;
    setBootStatus('');
    props.onReconnect(validated.wsUrl, token.trim());
  };

  const beginRelayAttempt = (): (() => boolean) => {
    localBootPollGenRef.current += 1;
    const attemptGen = ++userConnectGenRef.current;
    return () => mountedRef.current && userConnectGenRef.current === attemptGen;
  };

  const handleRelayConnected = (parsed: ParsedRelayPairingPayload, authToken: string): void => {
    if (props.onReconnectRelay) {
      props.onReconnectRelay(parsed, authToken);
    } else {
      props.onReconnect(parsed.relayUrl, authToken);
    }
  };

  const redeemPairCode = async (): Promise<void> => {
    const cleanCode = pairCode.trim();
    if (!cleanCode || connectBusy) return;
    const validated = validateDaemonWsUrl(wsUrl);
    if (!validated.ok) {
      setBootStatus(validated.error);
      return;
    }
    localBootPollGenRef.current += 1;
    const attemptGen = ++userConnectGenRef.current;
    const redeemBaseUrl = validated.httpBaseUrl;
    const normalizedWsUrl = validated.wsUrl;
    setConnectBusy(true);
    try {
      const resp = await fetch(`${redeemBaseUrl}/api/pair/redeem`, {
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
      if (!mountedRef.current || userConnectGenRef.current !== attemptGen) return;
      const issuedToken = data.bearerToken ?? data.deviceToken;
      if (!resp.ok || !data.ok || !issuedToken) {
        setBootStatus(data.message ?? `Pairing failed (HTTP ${resp.status})`);
        return;
      }
      if (typeof data.device?.id === 'string' && data.device.id.trim()) {
        savePushDeviceId(data.device.id.trim(), normalizedWsUrl);
      }
      acceptedExternalWsRef.current = normalizedWsUrl;
      safeWsUrlRef.current = normalizedWsUrl;
      setPairCode('');
      setQrCrossOriginWarning(false);
      setBootStatus('Paired! Connecting...');
      props.onReconnect(normalizedWsUrl, issuedToken);
    } catch (err) {
      if (mountedRef.current && userConnectGenRef.current === attemptGen) {
        setBootStatus(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && userConnectGenRef.current === attemptGen) {
        setConnectBusy(false);
      }
    }
  };

  const isAuthError = /\b401\b|unauthorized|authentication failed/i.test(props.lastError ?? '');
  const isPairingRefused = isAuthError && props.client?.getActiveRoute?.()?.kind === 'relay';
  const canLocalBootstrap = isLoopbackBrowserOrigin() && !props.initialPairCode && !props.blockedExternalNotice;
  const showDesktopBootRecovery = isDesktop && props.connection !== 'connected' && (
    props.connection === 'disconnected'
    || props.connection === 'reconnecting'
    || Boolean(props.lastError)
    || Boolean(bootDiagnostics?.lastError)
    || (bootDiagnostics !== null && !bootDiagnostics.daemonAlive)
  );
  const recoveryError = bootDiagnostics?.lastError ?? props.lastError;
  const recoveryTailLines = bootDiagnostics?.tailLines ?? [];

  return (
    <div className="gv-conn-banner">
      {effectiveStepUpPrompt && (
        <div className="gv-banner-warn gv-row-between" role="alert" style={{ marginBottom: 8, gap: 8, flexWrap: 'wrap' }}>
          <span>
            <ShieldCheck size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
            <strong>Passkey Step-Up Required</strong>
            {effectiveStepUpPrompt.reason ? ` — ${effectiveStepUpPrompt.reason}` : ''}
          </span>
          <div className="gv-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              onClick={() => setStepUpModalOpen(true)}
            >
              <KeyRound size={13} /> Verify with Passkey
            </button>
            {props.onDismissStepUp && (
              <button type="button" className="gv-btn" onClick={() => props.onDismissStepUp?.()}>
                Dismiss
              </button>
            )}
          </div>
        </div>
      )}
      {(props.crossOriginWarning || qrCrossOriginWarning || props.blockedExternalNotice) && (
        <div className="gv-banner-warn gv-row-between" style={{ marginBottom: 8, gap: 8, flexWrap: 'wrap' }}>
          <span>
            {props.blockedExternalNotice
              ? props.blockedExternalNotice.reason
              : <>External daemon target detected from pairing link (<code>{wsUrl}</code>). Verify you trust this host before redeeming.</>}
          </span>
          {props.blockedExternalNotice && props.onDismissBlockedExternal ? (
            <button
              type="button"
              className="gv-btn"
              onClick={() => {
                acceptedExternalWsRef.current = null;
                setWsUrl(safeWsUrlRef.current);
                setToken('');
                setQrCrossOriginWarning(false);
                setBootStatus('');
                props.onDismissBlockedExternal?.();
              }}
            >
              Dismiss &amp; Keep Current Daemon
            </button>
          ) : props.crossOriginWarning && props.onDismissPair ? (
            <button
              type="button"
              className="gv-btn"
              onClick={() => {
                acceptedExternalWsRef.current = null;
                setWsUrl(safeWsUrlRef.current);
                setPairCode('');
                setQrCrossOriginWarning(false);
                setBootStatus('');
                props.onDismissPair?.();
              }}
            >
              Dismiss &amp; Keep Current Daemon
            </button>
          ) : qrCrossOriginWarning ? (
            <button
              type="button"
              className="gv-btn"
              onClick={() => {
                acceptedExternalWsRef.current = null;
                setWsUrl(safeWsUrlRef.current);
                setPairCode('');
                setQrCrossOriginWarning(false);
                setBootStatus('');
              }}
            >
              Dismiss &amp; Keep Current Daemon
            </button>
          ) : null}
        </div>
      )}
      {(props.connection !== 'connected' || props.blockedExternalNotice || hasPendingPair) && (
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
        <span>
          <strong>
            {props.connection === 'connected' && hasPendingPair
              ? 'Pairing handoff ready'
              : isPairingRefused
                ? 'This browser is not paired any more'
              : isAuthError
                ? 'Disconnected from local daemon'
                : `Daemon: ${props.connection}`}
          </strong>
          {props.connection === 'connected' && hasPendingPair
            ? <> — redeem pairing code below or dismiss to keep your current daemon</>
            : isPairingRefused
              ? <> — pair it again to connect over the relay</>
            : isAuthError
              ? <> — reconnect locally or sign in with a pairing code</>
              : props.lastError
                ? ` — ${props.lastError}`
                : ''}
          {bootStatus ? ` · ${bootStatus}` : ''}
        </span>
        <div className="gv-row-wrap">
          {hasPendingPair && !props.crossOriginWarning && !props.blockedExternalNotice && props.onDismissPair && (
            <button
              type="button"
              className="gv-btn"
              onClick={() => {
                acceptedExternalWsRef.current = null;
                setWsUrl(safeWsUrlRef.current);
                setPairCode('');
                setQrCrossOriginWarning(false);
                setBootStatus('');
                props.onDismissPair?.();
              }}
            >
              Dismiss &amp; Keep Current Daemon
            </button>
          )}
          {canLocalBootstrap && (
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={connectBusy}
              onClick={async () => {
                if (connectBusy) return;
                localBootPollGenRef.current += 1;
                const attemptGen = ++userConnectGenRef.current;
                setConnectBusy(true);
                setBootStatus('Connecting...');
                try {
                  const res = await bootstrapLocalLoopbackSessionDetailed({ preferFreshNonce: true });
                  if (!mountedRef.current || userConnectGenRef.current !== attemptGen) return;
                  if (res.ok) {
                    setBootStatus('');
                    props.onReconnect(defaultBrowserWsUrl(), '');
                  } else if (res.status === 'stale-nonce') {
                    setBootStatus('Refreshing local session…');
                    if (!triggerGuardedLocalReauthReload({ force: true })) {
                      setBootStatus('Local daemon restarted — reload this page to refresh your local session.');
                    }
                  } else {
                    setBootStatus('Could not reach local daemon — make sure goodvibes daemon is running');
                  }
                } finally {
                  if (mountedRef.current && userConnectGenRef.current === attemptGen) {
                    setConnectBusy(false);
                  }
                }
              }}
            >
              Connect Locally
            </button>
          )}
          {/* Not loaded later: this view opens when the service that would send it is away. */}
          <OidcSsoLoginButton daemonUrl={wsUrl} />
          <div className="gv-segmented" role="group" aria-label="Connection mode">
            <button type="button" className={`gv-segmented-btn ${mode === 'direct' ? 'active' : ''}`} onClick={() => setMode('direct')}>
              Direct
            </button>
            <button type="button" className={`gv-segmented-btn ${mode === 'pair' ? 'active' : ''}`} onClick={() => setMode('pair')}>
              Pair Code
            </button>
            <button type="button" className={`gv-segmented-btn ${mode === 'relay' ? 'active' : ''}`} onClick={() => setMode('relay')}>
              Relay
            </button>
          </div>
          {isDesktop && !showDesktopBootRecovery && (
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={startingDaemon || restartingDaemon}
              onClick={() => void handleStartLocalDaemon()}
            >
              <Play size={13} /> {startingDaemon ? 'Starting…' : 'Start Local Daemon'}
            </button>
          )}
          {mode !== 'relay' && (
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
          )}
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
          ) : mode === 'pair' ? (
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
                disabled={!pairCode.trim() || connectBusy}
                onClick={() => void redeemPairCode()}
              >
                Redeem &amp; Connect
              </button>
            </>
          ) : (
            <RelayPairForm
              relayPayload={relayPayloadInput}
              onChangeRelayPayload={setRelayPayloadInput}
              pairCode={pairCode}
              onChangePairCode={setPairCode}
              deviceName={deviceName}
              onChangeDeviceName={setDeviceName}
              token={token}
              onChangeToken={setToken}
              busy={connectBusy}
              onBusyChange={setConnectBusy}
              onStatus={setBootStatus}
              onConnectRelay={handleRelayConnected}
              redeemOverRelay={props.redeemOverRelay}
              beginAttempt={beginRelayAttempt}
            />
          )}
        </div>
      </div>
      )}
      {showDesktopBootRecovery && (
        <section className="gv-banner-warn" data-testid="desktop-boot-recovery" aria-label="Desktop Boot Recovery" style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
            <div className="gv-row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <AlertTriangle size={14} />
              <strong>Desktop Boot Recovery</strong>
              {bootDiagnostics && (
                <span className={`gv-pill ${bootDiagnostics.daemonAlive ? 'gv-pill-ok' : 'gv-pill-warn'}`}>
                  {bootDiagnostics.daemonAlive ? 'daemon reachable' : 'daemon offline'}
                </span>
              )}
            </div>
            <div className="gv-row" style={{ gap: 6 }}>
              <button type="button" className="gv-btn" disabled={refreshingDiagnostics || startingDaemon || restartingDaemon} onClick={() => void refreshBootDiagnostics()}>
                <RefreshCw size={12} /> {refreshingDiagnostics ? 'Refreshing…' : 'Refresh Log'}
              </button>
              {!bootDiagnostics?.daemonAlive && (
                <button type="button" className="gv-btn" disabled={startingDaemon || restartingDaemon} onClick={() => void handleStartLocalDaemon()}>
                  <Play size={13} /> {startingDaemon ? 'Starting…' : 'Start Local Daemon'}
                </button>
              )}
              <button type="button" className="gv-btn gv-btn-accent" disabled={startingDaemon || restartingDaemon} onClick={() => void handleRestartLocalDaemon()}>
                <Play size={13} /> {restartingDaemon ? 'Restarting Local Daemon…' : 'Restart Local Daemon'}
              </button>
            </div>
          </div>
          {recoveryError && <div role="alert" style={{ fontSize: 12 }}><strong>Last error:</strong> {recoveryError}</div>}
          {bootDiagnostics?.logPath && <div className="gv-muted gv-mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>Log: {bootDiagnostics.logPath}</div>}
          {recoveryTailLines.length > 0 ? (
            <pre className="gv-mono" data-testid="desktop-boot-log-tail" style={{ margin: 0, padding: '8px 10px', maxHeight: 150, overflow: 'auto', fontSize: 11, lineHeight: 1.45, borderRadius: 6, background: 'rgba(0, 0, 0, 0.25)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {recoveryTailLines.join('\n')}
            </pre>
          ) : (
            <div className="gv-muted" style={{ fontSize: 12 }}>No lines recorded in desktop-daemon-boot.log yet.</div>
          )}
        </section>
      )}
      {scannerOpen && (
        <Suspense fallback={null}>
          <PairingQrScanner
            open={scannerOpen}
            onClose={() => setScannerOpen(false)}
            onDetected={(payload) => {
              setScannerOpen(false);
              setMode('pair');
              const candidateWsUrl = payload.daemonUrl ? defaultBrowserWsUrl(payload.daemonUrl) : wsUrl;
              const nextValidation = validateDaemonWsUrl(candidateWsUrl);
              if (payload.daemonUrl && !nextValidation.ok) {
                // Reject unsafe/blocked QR daemon URLs immediately and revert to the safe URL.
                setWsUrl(safeWsUrlRef.current);
                setPairCode('');
                setQrCrossOriginWarning(false);
                setBootStatus(nextValidation.error);
                return;
              }
              setPairCode(payload.code);
              const normalizedWsUrl = nextValidation.ok ? nextValidation.wsUrl : candidateWsUrl;
              if (payload.daemonUrl) {
                setWsUrl(normalizedWsUrl);
              }
              const hasCrossOriginTarget = Boolean(payload.crossOriginWarning)
                || (nextValidation.ok && nextValidation.crossOriginWarning)
                || (!payload.daemonUrl && qrCrossOriginWarning);
              if (!hasCrossOriginTarget && nextValidation.ok) {
                safeWsUrlRef.current = nextValidation.wsUrl;
              }
              setQrCrossOriginWarning(hasCrossOriginTarget);
              setBootStatus(
                hasCrossOriginTarget
                  ? `Scanned cross-origin daemon ${payload.daemonUrl ?? normalizedWsUrl} — verify the host before clicking Redeem & Connect.`
                  : `Scanned pairing code ${payload.code} — click Redeem & Connect.`,
              );
            }}
          />
        </Suspense>
      )}
      <StepUpVerificationModal
        open={stepUpModalOpen && effectiveStepUpPrompt !== null}
        prompt={effectiveStepUpPrompt}
        client={props.client ?? null}
        onCancel={() => setStepUpModalOpen(false)}
        onVerified={async (assertion) => {
          if (props.onStepUpVerified) {
            await props.onStepUpVerified(assertion, effectiveStepUpPrompt ?? undefined);
            setStepUpModalOpen(false);
            setBootStatus('Passkey step-up verified');
          } else {
            throw new Error('No step-up verification handler is configured for this connection.');
          }
        }}
      />
    </div>
  );
}

export function ConfirmDialog(props: {
  readonly open: boolean;
  readonly title: string;
  readonly message: string;
  /** What stands below the message, for a list. */
  readonly children?: ReactNode;
  readonly confirmLabel?: string | undefined;
  readonly confirmDisabled?: boolean | undefined;
  readonly danger?: boolean | undefined;
  /** A second answer next to the first, for a question with two ways to go ahead. */
  readonly alternative?: { readonly label: string; readonly onChoose: () => void } | undefined;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({
    open: props.open,
    backdropRef,
    dialogRef,
    portalTarget,
    layer: 'confirm',
    onEscape: props.onCancel,
  });

  if (!props.open) return null;
  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop gv-modal-layer-confirm" onClick={() => props.onCancel()}>
      <div ref={dialogRef} tabIndex={-1} className="gv-modal" role="alertdialog" aria-modal="true" aria-label={props.title} style={{ maxWidth: 420, padding: 18 }} onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between" style={{ marginBottom: 8 }}>
          <strong>{props.title}</strong>
          <button type="button" className="gv-icon-btn" aria-label="Close confirmation dialog" onClick={() => props.onCancel()}><X size={15} /></button>
        </div>
        <p className="gv-muted" style={{ margin: '0 0 16px', overflowWrap: 'anywhere' }}>{props.message}</p>
        {props.children}
        <div className="gv-row" style={{ justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="gv-btn"
            data-modal-initial-focus={props.danger ? 'true' : undefined}
            onClick={() => props.onCancel()}
          >
            Cancel
          </button>
          {props.alternative && (
            <button
              type="button"
              className={`gv-btn ${props.danger ? 'gv-btn-danger' : 'gv-btn-accent'}`}
              onClick={() => props.alternative?.onChoose()}
            >
              {props.alternative.label}
            </button>
          )}
          <button
            type="button"
            className={`gv-btn ${props.danger ? 'gv-btn-danger' : 'gv-btn-accent'}`}
            disabled={props.confirmDisabled}
            onClick={() => props.onConfirm()}
          >
            {props.confirmLabel ?? 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}

export interface PluginPromptItem {
  readonly promptId: string;
  readonly pluginId: string;
  readonly kind: 'select' | 'confirm' | 'input';
  readonly prompt: string;
  readonly choices?: readonly string[] | undefined;
}

export function PluginPromptModal(props: {
  readonly prompt: PluginPromptItem | null;
  readonly onRespond: (response: {
    readonly promptId: string;
    readonly value?: string | boolean | undefined;
    readonly cancelled: boolean;
  }) => void | Promise<void>;
}) {
  const [inputValue, setInputValue] = useState('');
  const [selectedChoice, setSelectedChoice] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({
    open: props.prompt !== null,
    backdropRef,
    dialogRef,
    portalTarget,
    layer: 'default',
    onEscape: () => {
      if (props.prompt) {
        void submitForPrompt(props.prompt.promptId, undefined, true);
      }
    },
  });
  const submittingRef = useRef(false);
  const activePromptIdRef = useRef<string | null>(props.prompt?.promptId ?? null);
  const mountedRef = useRef(true);
  const onRespondRef = useRef(props.onRespond);
  onRespondRef.current = props.onRespond;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activePromptIdRef.current = props.prompt?.promptId ?? null;
    submittingRef.current = false;
    setInputValue('');
    setSelectedChoice(props.prompt?.kind === 'select' ? (props.prompt.choices?.[0] ?? '') : '');
    setSubmitting(false);
  }, [props.prompt]);

  const submitForPrompt = async (
    promptId: string,
    value: string | boolean | undefined,
    cancelled: boolean,
  ): Promise<void> => {
    if (submittingRef.current || activePromptIdRef.current !== promptId) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      await onRespondRef.current({
        promptId,
        ...(cancelled ? {} : { value }),
        cancelled,
      });
    } catch {
      // Caller handles notification; prevent unhandled rejections from modal actions
    } finally {
      if (mountedRef.current && activePromptIdRef.current === promptId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  // Escape dismissal is routed centrally via `useModalFocusTrap({ onEscape })`

  if (!props.prompt) return null;
  const active = props.prompt;

  const submit = async (value: string | boolean | undefined, cancelled: boolean): Promise<void> => {
    await submitForPrompt(active.promptId, value, cancelled);
  };

  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={() => void submit(undefined, true)}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Plugin prompt from ${active.pluginId}`}
        style={{ maxWidth: 460, padding: 18 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between" style={{ marginBottom: 8 }}>
          <strong>Plugin Prompt · <code>{active.pluginId}</code></strong>
          <button
            type="button"
            className="gv-icon-btn"
            aria-label="Cancel plugin prompt"
            disabled={submitting}
            onClick={() => void submit(undefined, true)}
          >
            <X size={15} />
          </button>
        </div>
        <p className="gv-muted" style={{ margin: '0 0 12px', fontSize: 13 }}>{active.prompt}</p>
        {active.kind === 'input' && (
          <input
            autoFocus
            className="gv-input"
            style={{ width: '100%', marginBottom: 14 }}
            placeholder="Enter response…"
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isInputMethodKey(e)) {
                e.preventDefault();
                void submit(inputValue, false);
              }
            }}
          />
        )}
        {active.kind === 'select' && (
          <div className="gv-dest-stack" style={{ gap: 6, marginBottom: 14 }}>
            {(active.choices ?? []).map((choice) => (
              <button
                key={choice}
                type="button"
                className={`gv-btn ${selectedChoice === choice ? 'gv-btn-accent' : ''}`}
                style={{ justifyContent: 'flex-start' }}
                disabled={submitting}
                onClick={() => setSelectedChoice(choice)}
              >
                {choice}
              </button>
            ))}
          </div>
        )}
        <div className="gv-row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="button"
            className="gv-btn"
            disabled={submitting}
            onClick={() => void submit(undefined, true)}
          >
            Cancel
          </button>
          {active.kind === 'confirm' ? (
            <>
              <button
                type="button"
                className="gv-btn"
                disabled={submitting}
                onClick={() => void submit(false, false)}
              >
                No
              </button>
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={submitting}
                onClick={() => void submit(true, false)}
              >
                Yes
              </button>
            </>
          ) : (
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={submitting || (active.kind === 'select' && !selectedChoice)}
              onClick={() => void submit(active.kind === 'select' ? selectedChoice : inputValue, false)}
            >
              Submit
            </button>
          )}
        </div>
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}
