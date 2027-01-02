import { Suspense, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Camera, KeyRound, Keyboard, Play, Search, ShieldCheck, X } from 'lucide-react';
import { lazy } from '../lib/lazy-part.ts';
import { isTopmostModal, renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { noteNewPlace } from '../lib/keypress-guard.ts';
import { MOD_KEY, SHORTCUT_REGISTRY } from '../lib/shortcut-registry.ts';
import { useTouch } from '../lib/touch-keyboard.ts';
import { ErrorBoundary, ToastStack, type ToastItem } from './AppChromeOverlays.tsx';
import { ShortcutHint } from './ShortcutHint.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { OidcSsoLoginButton } from './OidcSsoControls.tsx';
import { RelayPairForm } from './RelayPairForm.tsx';
import { SecretInput } from './SecretInput.tsx';
import {
  foundText,
  fromService,
  NotReachedError,
  refusedCode,
  relayBase64UrlDecode,
  SignInRefusedError,
  SOMETHING_ELSE,
  WHICH_TOKEN_LASTS,
  type GoodVibesClient,
  type NotConnectedError,
  type ParsedRelayPairingPayload,
  type redeemPairingCodeOverRelay,
} from '@goodvibes/client-runtime';
import type { PluginQuestion } from '@goodvibes/contracts';
import {
  getDaemonBootDiagnostics,
  runLocalDaemon,
  startWithoutSecrets,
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
  validateDaemonWsUrl,
} from '../lib/desktop-bridge.ts';
import { rowId } from '../lib/mention-list.ts';
import { savePushDeviceId } from '../lib/push-client.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isInputMethodKey } from '../lib/safe-browser.ts';
import { useServiceStart } from '../lib/service-start.ts';
import { isSharePage } from '../lib/share-link-state.ts';
import { isUpdating } from '../lib/update-watch.ts';
import { useChatSearch } from '../lib/use-chat-search.ts';
import { encodeWebAuthnStepUpAssertion, mintStepUpChallenge, whyPasskey } from '../lib/step-up-answer.ts';
import {
  extractStepUpPrompt,
  isStepUpRequiredError,
  parseStepUpChallenge,
  NO_PASSKEY_HERE,
  notMadeAt,
  PASSKEY_NOT_USED,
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

/** How often it is asked how the service on this computer is, while there is no connection to it. */
const LOOK_AT_SERVICE_MS = 1_000;

const DesktopAppUpdate = lazy(() =>
  import('./DesktopAppUpdate.tsx').then((m) => ({ default: m.DesktopAppUpdate })),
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

/** The row for more chats, among those that are named by their chat or action. */
const MORE = 'more';

export function CommandPalette(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly client: GoodVibesClient | null;
  readonly actions: readonly PaletteAction[];
  readonly recentSessions?: readonly { readonly id: string; readonly title: string }[] | undefined;
  readonly onSelectSession: (sessionId: string) => void;
}) {
  const [query, setQuery] = useState('');
  /** The row that the person has moved to, and where it stood then. */
  const [chosen, setChosen] = useState<{ readonly id: string; readonly at: number }>();
  const found = useChatSearch(props.open ? props.client : null, query);
  const isTouch = useTouch();
  const listId = useId();
  const listRef = useRef<HTMLDivElement | null>(null);
  const movedByKey = useRef(false);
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
    if (!props.open) setQuery('');
  }, [props.open]);

  const q = query.trim();
  const chats = q
    ? found.chats.map((chat) => ({ ...chat, excerpt: chat.excerpt ?? '', pill: foundText(chat) }))
    : (props.recentSessions ?? []).slice(0, 5).map((s) => ({
        sessionId: s.id,
        title: s.title,
        excerpt: 'Recent chat',
        pill: 'Chat',
      }));
  const chatsLeft = q ? found.left : 0;
  const actionsAt = chats.length + (chatsLeft > 0 ? 1 : 0);
  const filteredActions = q
    ? props.actions
        .map((a) => ({ a, score: Math.max(fuzzyScoreWeb(q, a.label), fuzzyScoreWeb(q, `${a.group} ${a.label}`)) }))
        .filter((x) => x.score > 0)
        .sort((x, y) => y.score - x.score)
        .map((x) => x.a)
    : [...props.actions];
  const totalItems = actionsAt + filteredActions.length;
  const ids = [...chats.map((chat) => chat.sessionId), ...(chatsLeft > 0 ? [MORE] : []), ...filteredActions.map(({ id }) => id)];
  // The chats come later than the actions and stand above them. In the place of the row for more of them stands the next chat then.
  const activeIndex = Math.max(0, chosen?.id === MORE ? Math.min(chosen.at, totalItems - 1) : chosen ? ids.indexOf(chosen.id) : 0);
  const choose = (at: number): void => {
    const id = ids[at];
    setChosen(id === undefined ? undefined : { id, at });
  };

  useEffect(() => {
    setChosen(undefined);
  }, [query, props.open]);

  useEffect(() => {
    if (movedByKey.current) listRef.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    movedByKey.current = false;
  }, [activeIndex]);

  if (!props.open) return null;

  const executeIndex = (idx: number): void => {
    const chat = chats[idx];
    if (chat) {
      props.onSelectSession(chat.sessionId);
      props.onClose();
      return;
    }
    if (idx < actionsAt) {
      found.showMore();
      return;
    }
    const action = filteredActions[idx - actionsAt];
    if (action) {
      action.run();
      props.onClose();
    }
  };
  const move = (by: number): void => {
    movedByKey.current = true;
    choose((activeIndex + by + totalItems) % totalItems);
  };
  // The browser says that the pointer moved also when the list was scrolled under it
  const pointedAt = (idx: number) => ({ movementX, movementY }: { readonly movementX: number; readonly movementY: number }): void => {
    if (movementX !== 0 || movementY !== 0) choose(idx);
  };
  const idAt = (idx: number): string | undefined => {
    const of = ids[idx];
    return of && rowId(listId, of);
  };
  const rowAt = (idx: number) => ({
    id: idAt(idx),
    type: 'button',
    role: 'option',
    'aria-selected': activeIndex === idx,
    className: `gv-palette-item ${activeIndex === idx ? 'active' : ''}`,
    style: activeIndex === idx ? { background: 'var(--bg-hover, rgba(255,255,255,0.08))' } : undefined,
    onPointerMove: pointedAt(idx),
    onClick: () => executeIndex(idx),
  } as const);

  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={() => props.onClose()}>
      <div ref={dialogRef} tabIndex={-1} className="gv-modal gv-palette" role="dialog" aria-modal="true" aria-label="Search and actions" onClick={(e) => e.stopPropagation()}>
        <div className="gv-palette-input-row">
          <Search size={16} />
          <input
            autoFocus
            className="gv-palette-input"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={totalItems > 0}
            aria-controls={listId}
            aria-activedescendant={idAt(activeIndex)}
            placeholder="Search chats and actions"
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
                move(1);
              } else if (e.key === 'ArrowUp' && totalItems > 0) {
                e.preventDefault();
                move(-1);
              } else if (e.key === 'Enter' && totalItems > 0) {
                e.preventDefault();
                executeIndex(activeIndex);
              }
            }}
          />
          {isTouch
            ? <button type="button" className="gv-icon-btn" aria-label="Close the search" onClick={() => props.onClose()}><X size={16} /></button>
            : <kbd className="gv-kbd">Esc</kbd>}
        </div>

        <div ref={listRef} id={listId} className="gv-palette-list" role="listbox" aria-label="Chats and actions">
          {q && found.problem && <div role="alert" style={{ color: 'var(--warn)', padding: '4px 10px' }}>{found.problem}</div>}
          {q && found.query !== q && chats.length === 0 && <div role="status" className="gv-section-label">Searching chats…</div>}
          {chats.length > 0 && (
            <>
              <div className="gv-section-label">{q ? `Matching Chats (${chats.length + chatsLeft})` : 'Recent Chats'}</div>
              {chats.map((r, idx) => (
                <button key={r.sessionId} {...rowAt(idx)}>
                  <span><strong>{r.title || r.sessionId}</strong>{r.excerpt && <> — <span className="gv-muted">{r.excerpt}</span></>}</span>
                  <span className="gv-pill">{r.pill}</span>
                </button>
              ))}
              {chatsLeft > 0 && (
                <button {...rowAt(chats.length)} onMouseDown={(e) => e.preventDefault()}>
                  <span className="gv-muted">Show more ({chatsLeft} left)</span>
                </button>
              )}
            </>
          )}

          <div className="gv-section-label">Actions ({filteredActions.length})</div>
          {filteredActions.map((a, idx) => (
            <button key={a.id} {...rowAt(actionsAt + idx)}>
              <span>{a.label} <span className="gv-muted">· {a.group}</span></span>
              {a.shortcut && <ShortcutHint>{a.shortcut}</ShortcutHint>}
            </button>
          ))}
        </div>
        {!isTouch && (
          <div className="gv-row-between gv-muted" style={{ padding: '6px 12px', fontSize: 11, borderTop: '1px solid var(--border)' }}>
            <span>↑↓ choose · Enter open · Esc close</span>
            <span>{MOD_KEY}+K / {MOD_KEY}+P</span>
          </div>
        )}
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
    throw new Error("This browser can't use passkeys here.");
  }

  let challenge = input.prompt.stepUpChallenge;
  if (!challenge) {
    if (!input.client) {
      throw new Error('The connection is gone. Connect again, then use the passkey.');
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
  }).catch((err: unknown) => {
    throw err instanceof DOMException && err.name === 'SecurityError' ? new Error(notMadeAt(window.location.host), { cause: err }) : err;
  });
  if (!cred || cred.type !== 'public-key') {
    throw new Error(PASSKEY_NOT_USED);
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
      const retryPrompt = assertionSubmitted ? extractStepUpPrompt(err) : null;
      if (assertionSubmitted) setOverrideChallenge(retryPrompt?.stepUpChallenge ?? null);
      const wasNotUsed = err instanceof DOMException && err.name === 'NotAllowedError';
      setVerifyError(retryPrompt ? whyPasskey(retryPrompt) : wasNotUsed ? `${PASSKEY_NOT_USED} ${NO_PASSKEY_HERE}` : errMsg(err));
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
        aria-label="Your Passkey Is Needed"
        style={{ maxWidth: 460, padding: 18 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between" style={{ marginBottom: 8 }}>
          <strong><ShieldCheck size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />Your Passkey Is Needed</strong>
          <button type="button" className="gv-icon-btn" aria-label="Close" disabled={verifying} onClick={handleCancelClick}>
            <X size={15} />
          </button>
        </div>
        <p className="gv-muted" style={{ margin: '0 0 10px', fontSize: 13 }}>{whyPasskey(prompt)}</p>
        {prompt.machine && <p style={{ margin: '0 0 10px', fontSize: 13 }}>For the machine <strong>{prompt.machine}</strong></p>}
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
            <KeyRound size={13} /> {verifying ? 'Waiting for the Passkey…' : 'Use Passkey'}
          </button>
        </div>
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}

export function ConnectionGate(props: {
  readonly connection: string;
  readonly lastError?: NotConnectedError | undefined;
  readonly initialPairCode?: string | undefined;
  readonly initialDaemonUrl?: string | undefined;
  readonly crossOriginWarning?: boolean | undefined;
  readonly blockedExternalNotice?: { readonly wsUrl: string; readonly token?: string | undefined; readonly reason: string } | undefined;
  readonly stepUpPrompt?: StepUpChallengePrompt | null | undefined;
  readonly client?: StepUpRpcClient & Partial<Pick<GoodVibesClient, 'resume'>> | null | undefined;
  readonly onStepUpVerified?: ((assertion: string, prompt?: StepUpChallengePrompt) => void | Promise<void>) | undefined;
  readonly onDismissStepUp?: (() => void) | undefined;
  readonly onDismissPair?: (() => void) | undefined;
  readonly onDismissBlockedExternal?: (() => void) | undefined;
  readonly onReconnect: (wsUrl: string, token: string) => void;
  readonly onReconnectRelay?: ((relay: ParsedRelayPairingPayload, token: string) => void) | undefined;
  readonly redeemOverRelay?: typeof redeemPairingCodeOverRelay | undefined;
}) {
  const isOverRelay = props.client?.getActiveRoute?.()?.kind === 'relay';
  /** The computer has removed this device. */
  const isRemoved = props.connection !== 'connected' && props.client?.getState?.().isRemoved === true;
  const [mode, setMode] = useState<'direct' | 'pair' | 'relay'>(() => (
    props.initialPairCode ? 'pair' : !isRemoved ? 'direct' : isOverRelay ? 'relay' : 'pair'
  ));
  const safeWsUrlRef = useRef<string>(defaultBrowserWsUrl(props.crossOriginWarning ? undefined : props.initialDaemonUrl));
  const [wsUrl, setWsUrl] = useState(() => props.blockedExternalNotice?.wsUrl ?? defaultBrowserWsUrl(props.initialDaemonUrl));
  const [token, setToken] = useState(() => props.blockedExternalNotice?.token ?? '');
  const [pairCode, setPairCode] = useState(props.initialPairCode ?? '');
  const [relayPayloadInput, setRelayPayloadInput] = useState('');
  const [deviceName, setDeviceName] = useState('Browser');
  const [bootStatus, setBootStatus] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);
  const [qrCrossOriginWarning, setQrCrossOriginWarning] = useState(false);
  const [stepUpModalOpen, setStepUpModalOpen] = useState(false);
  const [connectBusy, setConnectBusy] = useState(false);
  const [bootDiagnostics, setBootDiagnostics] = useState<DaemonBootDiagnostics | null>(null);
  const [askingToSetAside, setAskingToSetAside] = useState(false);
  const setAsideIn = bootDiagnostics?.setAsideIn;
  const [startingDaemon, setStartingDaemon] = useState(false);
  const [restartingDaemon, setRestartingDaemon] = useState(false);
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

  const stepUpPrompt = props.stepUpPrompt ?? null;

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
    if (!stepUpPrompt) {
      setStepUpModalOpen(false);
    }
  }, [stepUpPrompt]);

  useEffect(() => {
    if (props.connection === 'connected' && !props.blockedExternalNotice && !stepUpPrompt && !hasPendingPair) {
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
  }, [props.connection, props.blockedExternalNotice, stepUpPrompt, hasPendingPair]);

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
    let next: ReturnType<typeof setTimeout> | undefined;
    // How the start goes on is told only of one that this app has begun itself.
    const syncDiagnostics = (): void => {
      void getDaemonBootDiagnostics().then((diag) => {
        if (cancelled) return;
        // Once the service it waited for runs, the page is connected in the next moment.
        if (diag) setBootDiagnostics((prev) => (diag.daemonAlive && prev && !prev.daemonAlive && prev.waiting ? { ...diag, waiting: prev.waiting } : diag));
        clearTimeout(next);
        next = setTimeout(syncDiagnostics, LOOK_AT_SERVICE_MS);
      });
    };
    syncDiagnostics();
    const unsub = subscribeDesktopDaemonEvents({
      onBootError: (ev) => {
        if (cancelled || !mountedRef.current) return;
        const lines = ev.logTail ? ev.logTail.split(/\r?\n/).filter(Boolean) : [];
        setBootDiagnostics((prev) => ({ logPath: prev?.logPath ?? '', lastError: ev.message, tailLines: lines.length ? lines : (prev?.tailLines ?? []), daemonAlive: false, waiting: null }));
        syncDiagnostics();
      },
      onWaiting: (waiting) => {
        if (cancelled || !mountedRef.current) return;
        setBootDiagnostics((prev) => ({ logPath: prev?.logPath ?? '', lastError: null, tailLines: prev?.tailLines ?? [], daemonAlive: false, waiting }));
        syncDiagnostics();
      },
      onReady: (ev) => {
        if (cancelled || !mountedRef.current) return;
        syncDiagnostics();
        if (!hasPendingPair && !props.blockedExternalNotice) void reconnectDiscoveredLocal(ev.wsUrl || ev.url);
      },
    });
    return () => { cancelled = true; clearTimeout(next); unsub(); };
  }, [hasPendingPair, isDesktop, props.blockedExternalNotice, props.connection, props.lastError, reconnectDiscoveredLocal]);

  const runDaemon = useCallback(async (command: 'start_local_daemon' | 'restart_local_daemon'): Promise<void> => {
    if (!isTauriDesktop()) return;
    const pollGen = ++localBootPollGenRef.current;
    const setRunning = command === 'start_local_daemon' ? setStartingDaemon : setRestartingDaemon;
    setRunning(true);
    setBootStatus('');
    const res = await runLocalDaemon(command);
    if (!mountedRef.current) return;
    setRunning(false);
    if (localBootPollGenRef.current !== pollGen) return;
    if (!res) {
      setBootStatus('The service could not be started. Its log below says why.');
      return;
    }
    setBootDiagnostics(res);
    setBootStatus(res.message);
    if (res.ok) await reconnectDiscoveredLocal(res.wsUrl ?? res.url);
  }, [reconnectDiscoveredLocal]);

  const route = props.client?.getActiveRoute?.();
  const isOwnService = !route || (route.kind !== 'relay' && URL.canParse(route.url) && new URL(route.url).host === globalThis.location?.host);
  const doing = useServiceStart(!isDesktop && isOwnService && props.connection !== 'connected', () => {
    void props.client?.resume?.().catch(() => {});
  });
  const recoveryLog = (bootDiagnostics?.tailLines ?? []).join('\n');
  // The newest lines say what has happened. It stays where the user has scrolled to until there are more.
  const toLogEnd = useCallback((log: HTMLPreElement | null): void => {
    if (log) log.scrollTop = log.scrollHeight;
  }, [recoveryLog]);

  if (props.connection === 'connected' && !props.blockedExternalNotice && !stepUpPrompt && !hasPendingPair) return null;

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

  const scan = (
    <button type="button" className="gv-btn" onClick={() => setScannerOpen(true)}>
      <Camera size={13} /> Scan QR
    </button>
  );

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
      const resp = await fromService(fetch(`${redeemBaseUrl}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: cleanCode,
          deviceName: deviceName.trim() || 'Browser',
          principalId: `client-${Date.now().toString(36)}`,
        }),
      }));
      const data = (await resp.json().catch(() => undefined)) as {
        ok?: boolean;
        bearerToken?: string;
        deviceToken?: string;
        device?: { id?: string };
        message?: string;
      } | undefined;
      if (!mountedRef.current || userConnectGenRef.current !== attemptGen) return;
      const issuedToken = data?.bearerToken ?? data?.deviceToken;
      if (!resp.ok || !data?.ok || !issuedToken) {
        const { status } = resp;
        // What GoodVibes says to a text that can't be a code, or without the part that takes one, is for programs
        const said = data?.ok === false && (status === 400 || status === 404) ? refusedCode(status).message : data?.message;
        setBootStatus(said ?? (status >= 500 ? "GoodVibes can't answer right now. Try again in a moment" : SOMETHING_ELSE));
        return;
      }
      if (typeof data.device?.id === 'string' && data.device.id.trim()) {
        savePushDeviceId(data.device.id.trim(), normalizedWsUrl);
      }
      acceptedExternalWsRef.current = normalizedWsUrl;
      safeWsUrlRef.current = normalizedWsUrl;
      setPairCode('');
      setQrCrossOriginWarning(false);
      setBootStatus('This device is paired. Connecting…');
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

  const { lastError } = props;
  const isAway = lastError instanceof NotReachedError;
  const isAuthError = lastError instanceof SignInRefusedError;
  const isPairingRefused = isAuthError && isOverRelay;
  const isShareOver = isAuthError && isSharePage();
  const isTokenRefused = isAuthError && Boolean(props.client?.getAuthToken?.());
  const canLocalBootstrap = isLoopbackBrowserOrigin() && !props.initialPairCode && !props.blockedExternalNotice;
  const waiting = props.connection !== 'connected' && !isPairingRefused && !isRemoved && !hasPendingPair ? doing ?? bootDiagnostics?.waiting : undefined;
  const address = validateDaemonWsUrl(route?.url || wsUrl);
  // Then the update has failed for good, and the end of the log says why.
  const isServiceGone = isDesktop && bootDiagnostics !== null && !bootDiagnostics.daemonAlive && !waiting && address.ok && address.isLoopback;
  const isUpdated = isUpdating(props.client) && !isServiceGone;
  const showDesktopBootRecovery = isDesktop && bootDiagnostics !== null && props.connection !== 'connected' && !waiting && (
    props.connection === 'disconnected'
    || props.connection === 'reconnecting'
    || Boolean(lastError)
    || Boolean(bootDiagnostics.lastError)
    || !bootDiagnostics.daemonAlive
  );
  // The line above says it already when nothing more is known.
  const recoveryError = bootDiagnostics?.lastError ?? (isAway ? undefined : lastError?.message);

  return (
    <div className="gv-conn-banner">
      {stepUpPrompt && (
        <div className="gv-banner-warn gv-row-between" role="alert" style={{ marginBottom: 8, gap: 8, flexWrap: 'wrap' }}>
          <span>
            <ShieldCheck size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
            {whyPasskey(stepUpPrompt)}
          </span>
          <div className="gv-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              onClick={() => setStepUpModalOpen(true)}
            >
              <KeyRound size={13} /> Use Passkey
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
              : <>This code pairs you with another computer, <code>{wsUrl}</code>. Go on only if it is yours.</>}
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
              Don't Connect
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
              Don't Connect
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
              Don't Connect
            </button>
          ) : null}
        </div>
      )}
      {(props.connection !== 'connected' || props.blockedExternalNotice || hasPendingPair) && (
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 10 }}>
        <span>
          <strong>
            {props.connection === 'connected' && hasPendingPair
              ? 'You opened a link that pairs this device'
              : waiting
                ? waiting
              : isRemoved
                ? 'This device was removed'
              : isPairingRefused
                ? 'This browser is not paired any more'
              : isShareOver
                ? 'This share link is not valid any more'
              : isTokenRefused
                ? 'GoodVibes doesn\'t accept this access token'
              : isAuthError
                ? 'You are not signed in'
              : isAway
                ? lastError.message
                : props.connection === 'connected' ? 'Connected' : props.connection === 'disconnected' ? 'Not connected' : 'Connecting…'}
          </strong>
          {props.connection === 'connected' && hasPendingPair
            ? <> — the code is filled in below</>
            : waiting
              ? ''
            : isRemoved
              ? <> — what you typed there is kept. To connect again, pair this device again</>
            : isPairingRefused
              ? <> — pair it again to connect over the relay</>
            : isShareOver
              ? <> — open a new one, or connect another way</>
            : isTokenRefused
              ? <> — it is wrong, or doesn't work any more. Enter the one that is now in daemon.json on the computer with GoodVibes, or sign in with the code that “goodvibes pair” shows in a terminal</>
            : isAuthError
              ? <> — connect locally, or sign in with the code that “goodvibes pair” shows in a terminal</>
              : lastError && !isAway
                ? ` — ${lastError.message}`
                : isUpdated && lastError
                  ? ' — it is installing the update and starts again after that'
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
              Don't Connect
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
                setBootStatus('Connecting…');
                try {
                  const res = await bootstrapLocalLoopbackSessionDetailed({ preferFreshNonce: true });
                  if (!mountedRef.current || userConnectGenRef.current !== attemptGen) return;
                  if (res.ok) {
                    setBootStatus('');
                    props.onReconnect(defaultBrowserWsUrl(), '');
                  } else if (res.status === 'refused') {
                    setMode('pair');
                    setBootStatus('GoodVibes can’t tell that you started this browser yourself, so it needs the code');
                  } else {
                    setBootStatus('GoodVibes doesn’t answer on this computer. “goodvibes daemon” in a terminal starts it');
                  }
                } finally {
                  if (mountedRef.current && userConnectGenRef.current === attemptGen) {
                    setConnectBusy(false);
                  }
                }
              }}
            >
              Connect on This Computer
            </button>
          )}
          {/* Not loaded later: this view opens when the service that would send it is away. */}
          <OidcSsoLoginButton daemonUrl={wsUrl} />
          <div className="gv-segmented" role="group" aria-label="How to connect">
            <button type="button" className={`gv-segmented-btn ${mode === 'direct' ? 'active' : ''}`} aria-pressed={mode === 'direct'} onClick={() => setMode('direct')}>
              Access Token
            </button>
            <button type="button" className={`gv-segmented-btn ${mode === 'pair' ? 'active' : ''}`} aria-pressed={mode === 'pair'} onClick={() => setMode('pair')}>
              Pairing Code
            </button>
            <button type="button" className={`gv-segmented-btn ${mode === 'relay' ? 'active' : ''}`} aria-pressed={mode === 'relay'} onClick={() => setMode('relay')}>
              Relay
            </button>
          </div>
          {isDesktop && !showDesktopBootRecovery && (
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={!waiting && (startingDaemon || restartingDaemon)}
              onClick={() => void runDaemon(waiting ? 'restart_local_daemon' : 'start_local_daemon')}
            >
              <Play size={13} /> {waiting ? 'Restart the Service' : startingDaemon ? 'Starting…' : 'Start the Service'}
            </button>
          )}
          {waiting && setAsideIn && (
            <button type="button" className="gv-btn" onClick={() => setAskingToSetAside(true)}>
              Start without Passwords and Keys
            </button>
          )}
          <ConfirmDialog
            open={askingToSetAside && Boolean(waiting && setAsideIn)}
            title="Start without your passwords and API keys?"
            message={`You then enter them again. The files with the old ones are kept, in a folder in ${setAsideIn} whose name begins with “secrets.set-aside”.`}
            confirmLabel="Start without Them"
            onConfirm={() => {
              setAskingToSetAside(false);
              void startWithoutSecrets().then((problem) => { if (problem && mountedRef.current) setBootStatus(problem); });
            }}
            onCancel={() => setAskingToSetAside(false)}
          />
          {mode !== 'relay' && (
            <input
              className="gv-input"
              style={{ width: 200 }}
              aria-label="Address of GoodVibes"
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
              <SecretInput
                className="gv-input"
                style={{ width: 150 }}
                aria-label="Access token"
                placeholder="Access token"
                value={token}
                onText={setToken}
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
              <div className="gv-muted" style={{ flexBasis: '100%', fontSize: 11 }}>{WHICH_TOKEN_LASTS}</div>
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
                style={{ width: 150 }}
                aria-label="Name of this device"
                placeholder="Name of this device"
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
              />
              {scan}
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={!pairCode.trim() || connectBusy}
                onClick={() => void redeemPairCode()}
              >
                Pair and Connect
              </button>
            </>
          ) : (
            <RelayPairForm
              relayPayload={relayPayloadInput}
              onChangeRelayPayload={setRelayPayloadInput}
              scan={scan}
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
        <section className="gv-banner-warn" data-testid="desktop-boot-recovery" aria-label="Service on this computer" style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
            <div className="gv-row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <AlertTriangle size={14} />
              <strong>Service on This Computer</strong>
              {bootDiagnostics && (
                <span className={`gv-pill ${bootDiagnostics.daemonAlive ? 'gv-pill-ok' : 'gv-pill-warn'}`}>
                  {bootDiagnostics.daemonAlive ? 'running' : 'not running'}
                </span>
              )}
            </div>
            <div className="gv-row" style={{ gap: 6 }}>
              {bootDiagnostics?.daemonAlive ? (
                <button type="button" className="gv-btn gv-btn-accent" disabled={startingDaemon || restartingDaemon} onClick={() => void runDaemon('restart_local_daemon')}>
                  <Play size={13} /> {restartingDaemon ? 'Restarting…' : 'Restart the Service'}
                </button>
              ) : (
                <button type="button" className="gv-btn gv-btn-accent" disabled={startingDaemon || restartingDaemon} onClick={() => void runDaemon('start_local_daemon')}>
                  <Play size={13} /> {startingDaemon ? 'Starting…' : 'Start the Service'}
                </button>
              )}
            </div>
          </div>
          {recoveryError && <div role="alert" style={{ fontSize: 12 }}><strong>Last error:</strong> {recoveryError}</div>}
          {bootDiagnostics?.logPath && <div className="gv-muted gv-mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>Log: {bootDiagnostics.logPath}</div>}
          {recoveryLog ? (
            <pre ref={toLogEnd} className="gv-mono" data-testid="desktop-boot-log-tail" style={{ margin: 0, padding: '8px 10px', maxHeight: 150, overflow: 'auto', fontSize: 11, lineHeight: 1.45, borderRadius: 6, background: 'rgba(0, 0, 0, 0.25)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {recoveryLog}
            </pre>
          ) : (
            <div className="gv-muted" style={{ fontSize: 12 }}>The log is empty.</div>
          )}
          {/* A newer version may be what starts here, such as when the data was used by one already. */}
          {!isUpdated && <Suspense fallback={null}><DesktopAppUpdate /></Suspense>}
        </section>
      )}
      {scannerOpen && (
        <Suspense fallback={null}>
          <PairingQrScanner
            open={scannerOpen}
            onClose={() => setScannerOpen(false)}
            onDetected={(payload) => {
              setScannerOpen(false);
              setMode(payload.relayCode ? 'relay' : 'pair');
              if (payload.relayCode) {
                setRelayPayloadInput(payload.relayCode);
                setBootStatus('');
                return;
              }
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
                  ? `The code leads to ${payload.daemonUrl ?? normalizedWsUrl}. Press “Pair and Connect” only if that computer is yours`
                  : `The code is ${payload.code}. Press “Pair and Connect”`,
              );
            }}
          />
        </Suspense>
      )}
      <StepUpVerificationModal
        open={stepUpModalOpen && stepUpPrompt !== null}
        prompt={stepUpPrompt}
        client={props.client ?? null}
        onCancel={() => setStepUpModalOpen(false)}
        onVerified={async (assertion) => {
          if (props.onStepUpVerified) {
            await props.onStepUpVerified(assertion, stepUpPrompt ?? undefined);
            setStepUpModalOpen(false);
            setBootStatus('Your passkey was right');
          } else {
            throw new Error("A passkey can't be used for this connection.");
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
  /** What leaves everything as it is, where "Cancel" would be taken for the other answer. */
  readonly dismissLabel?: string | undefined;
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
        <p className="gv-muted" style={{ margin: '0 0 16px', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{props.message}</p>
        {props.children}
        <div className="gv-row" style={{ justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="gv-btn"
            data-modal-initial-focus={props.danger ? 'true' : undefined}
            onClick={() => props.onCancel()}
          >
            {props.dismissLabel ?? 'Cancel'}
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

export function PluginPromptModal(props: {
  readonly prompt: PluginQuestion | null;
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
    // The next question stands where the last one was answered.
    if (props.prompt?.kind !== 'input') dialogRef.current?.focus();
    noteNewPlace();
    // A connection that is made again brings the same question as another object, and what is typed here stays.
  }, [props.prompt?.promptId]);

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
        data-modal-initial-focus="true"
        aria-label={`The plugin ${active.pluginId} asks`}
        style={{ maxWidth: 460, padding: 18 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between" style={{ marginBottom: 8 }}>
          <strong>The plugin <code>{active.pluginId}</code> asks</strong>
          <button
            type="button"
            className="gv-icon-btn"
            aria-label="Cancel"
            disabled={submitting}
            onClick={() => void submit(undefined, true)}
          >
            <X size={15} />
          </button>
        </div>
        <div className="gv-dest-stack" style={{ gap: 6, marginBottom: 12, minHeight: 0, overflow: 'auto' }}>
          <p className="gv-muted" style={{ margin: 0, fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            <ExpandableText key={active.promptId} id={`prompt ${active.promptId}`} text={active.prompt} chars={20_000} />
          </p>
          {active.kind === 'select' && (active.choices ?? []).map((choice) => (
            <button
              key={choice}
              type="button"
              className={`gv-btn ${selectedChoice === choice ? 'gv-btn-accent' : ''}`}
              aria-pressed={selectedChoice === choice}
              style={{ flex: 'none', justifyContent: 'flex-start', textAlign: 'left', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
              disabled={submitting}
              onClick={() => setSelectedChoice(choice)}
            >
              {choice}
            </button>
          ))}
        </div>
        {active.kind === 'input' && (
          <input
            autoFocus
            className="gv-input"
            style={{ width: '100%', marginBottom: 14 }}
            placeholder="Your answer"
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
