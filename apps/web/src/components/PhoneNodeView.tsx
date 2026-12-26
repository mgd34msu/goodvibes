import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  BellOff,
  CheckCircle2,
  Download,
  Play,
  QrCode,
  RefreshCw,
  Send,
  ShieldAlert,
  Smartphone,
  Trash2,
} from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  assessPairingOrigin,
  getDefaultPairingOrigin,
  savePairingOrigin,
} from '../lib/pairing-origin.ts';
import {
  DEVICE_CAPABILITIES,
  PhoneNodeExecutor,
  clearPhoneNodeIdentity,
  getSharedPhoneNodeExecutor,
  loadPhoneNodeIdentity,
  savePhoneNodeIdentity,
  type DeviceCapabilityId,
  type DeviceGrantDecision,
  type DeviceGrants,
  type PhoneNodeActivity,
  type PhoneNodeIdentity,
} from '../lib/phone-node.ts';
import {
  getSavedPushDeviceId,
  inspectBrowserPushState,
  savePushDeviceId,
  sendTestPush,
  subscribeDevicePush,
  unsubscribeDevicePush,
  type BrowserPushState,
} from '../lib/push-client.ts';
import { isDesktopShell } from '../lib/desktop-bridge.ts';
import {
  applyPwaUpdate,
  checkForPwaUpdate,
  promptPwaInstall,
  usePwaState,
} from '../lib/pwa.ts';
import { isRead, useReadings, type Reading, type WhyRead } from '../lib/readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { ListEnd } from './ListEnd.tsx';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';

export interface PairedDeviceRow {
  readonly id: string;
  readonly name: string;
  readonly principalId: string;
  readonly scopes: readonly string[];
  readonly revokedAt?: number | undefined;
}

interface BrowserCapabilities {
  readonly secureContext: boolean;
  readonly serviceWorker: boolean;
  readonly pushManager: boolean;
  readonly notifications: string;
  readonly camera: boolean;
  readonly speechRecognition: boolean;
  readonly webLocks: boolean;
  readonly screenWakeLock: boolean;
}

function probeCapabilities(): BrowserCapabilities {
  return {
    secureContext: typeof window !== 'undefined' ? Boolean(window.isSecureContext) : false,
    serviceWorker: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    pushManager: typeof window !== 'undefined' && 'PushManager' in window,
    notifications: typeof Notification !== 'undefined' ? Notification.permission : 'unsupported',
    camera: typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia),
    speechRecognition: Boolean(
      Reflect.get(globalThis, 'SpeechRecognition') || Reflect.get(globalThis, 'webkitSpeechRecognition'),
    ),
    webLocks: typeof navigator !== 'undefined' && 'locks' in navigator,
    screenWakeLock: typeof navigator !== 'undefined' && 'wakeLock' in navigator,
  };
}

export function resolveSelectedPushDeviceId(input: {
  readonly devices: readonly PairedDeviceRow[];
  readonly savedDeviceId: string;
  readonly previousDeviceId: string;
}): string {
  const active = input.devices.filter((d) => !d.revokedAt);
  if (active.length === 0) {
    // When the device list is empty (e.g. non-admin paired phone hitting 403 on remote.listDevices
    // or transient fetch error), preserve the host-scoped saved paired deviceId so Web Push stays usable.
    // Only clear when an authoritative non-empty list shows every device is revoked.
    return input.devices.length === 0 ? input.savedDeviceId : '';
  }
  if (input.savedDeviceId && active.some((d) => d.id === input.savedDeviceId)) {
    return input.savedDeviceId;
  }
  if (input.previousDeviceId && active.some((d) => d.id === input.previousDeviceId)) {
    return input.previousDeviceId;
  }
  return active[0]?.id ?? '';
}

export function PhoneNodeView(props: {
  readonly client: GoodVibesClient | null;
  readonly executor?: PhoneNodeExecutor | undefined;
  readonly initialDevices?: readonly PairedDeviceRow[] | undefined;
  /** How it stands with them, and what reads them, where the page around it does. */
  readonly devicesReading?: Reading | undefined;
  readonly onLoadDevices?: ((why: WhyRead) => Promise<void>) | undefined;
  readonly isPrimaryHost?: boolean | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const {
    client,
    initialDevices,
    onLoadDevices,
    isPrimaryHost = true,
    onNotify,
  } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const { readings, read } = useReadings(client);
  const devicesReading = onLoadDevices ? props.devicesReading : readings['devices'];
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;
  const executor = props.executor ?? getSharedPhoneNodeExecutor(client);
  const executorRef = useRef<PhoneNodeExecutor>(executor);
  executorRef.current = executor;
  const qrTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const generatingQrRef = useRef(false);
  const [confirmRevokeDevice, setConfirmRevokeDevice] = useState<PairedDeviceRow | null>(null);
  const [generatingQr, setGeneratingQr] = useState(false);
  const notifyRpcErr = useCallback((err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  }, [onNotify]);

  const clearPairingQr = useCallback((): void => {
    if (qrTimerRef.current !== null) {
      clearTimeout(qrTimerRef.current);
      qrTimerRef.current = null;
    }
    setQrSvgUri('');
    setPairCode('');
    setPairUrl('');
  }, []);

  const showPairingQr = useCallback((code: string, url: string, svgUri: string, ttlMs = 300_000): void => {
    if (qrTimerRef.current !== null) {
      clearTimeout(qrTimerRef.current);
    }
    setPairCode(code);
    setPairUrl(url);
    setQrSvgUri(svgUri);
    qrTimerRef.current = setTimeout(() => {
      qrTimerRef.current = null;
      if (mountedRef.current) {
        setPairCode('');
        setPairUrl('');
        setQrSvgUri('');
      }
    }, ttlMs);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostGenRef.current += 1;
      generatingQrRef.current = false;
      if (qrTimerRef.current !== null) {
        clearTimeout(qrTimerRef.current);
        qrTimerRef.current = null;
      }
    };
  }, []);

  const [caps, setCaps] = useState<BrowserCapabilities>(probeCapabilities);
  const pwa = usePwaState();
  const [checkingPwaUpdate, setCheckingPwaUpdate] = useState(false);
  const [devices, setDevices] = useState<PairedDeviceRow[]>(() => (initialDevices ? [...initialDevices] : []));
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(() => getSavedPushDeviceId(client));
  const [pairingBaseOrigin, setPairingBaseOrigin] = useState<string>(() => getDefaultPairingOrigin(client));
  const [qrSvgUri, setQrSvgUri] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [pairUrl, setPairUrl] = useState('');
  const [pushState, setPushState] = useState<BrowserPushState>({
    supported: false,
    secureContext: false,
    permission: 'unsupported',
    subscribed: false,
  });
  const [busyPush, setBusyPush] = useState(false);

  // Local phone-node identity, DeviceGrants, and idempotent capability activity log (host-scoped)
  const [nodeIdentity, setNodeIdentity] = useState<PhoneNodeIdentity | null>(() =>
    loadPhoneNodeIdentity(client, { allowLegacyDefault: isPrimaryHost }),
  );
  const [nodeLabelInput, setNodeLabelInput] = useState<string>(() =>
    loadPhoneNodeIdentity(client, { allowLegacyDefault: isPrimaryHost })?.label ?? 'My Phone Node',
  );
  const [grants, setGrants] = useState<DeviceGrants>(() => executor.getGrants());
  const [activity, setActivity] = useState<readonly PhoneNodeActivity[]>(() => executor.getActivity());
  const [drawnActivity, setDrawnActivity] = useState(LIST_PAGE_ROWS);
  const [executedCount, setExecutedCount] = useState<number>(() => executor.getExecutedCount());
  const [runningCap, setRunningCap] = useState<DeviceCapabilityId | null>(null);
  const [confirmUnbindNode, setConfirmUnbindNode] = useState<PhoneNodeIdentity | null>(null);
  const [confirmPushAction, setConfirmPushAction] = useState<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly danger?: boolean | undefined;
    readonly run: () => Promise<void>;
  } | null>(null);

  // Reset host-scoped secrets, QR codes, identity, and push state whenever active client or route scope changes
  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      hostGenRef.current += 1;
      setDevices(initialDevices ? [...initialDevices] : []);
      setPushState({
        supported: false,
        secureContext: false,
        permission: 'unsupported',
        subscribed: false,
      });
      clearPairingQr();
      generatingQrRef.current = false;
      setGeneratingQr(false);
      setBusyPush(false);
      setRunningCap(null);
      setConfirmRevokeDevice(null);
      setConfirmUnbindNode(null);
      setConfirmPushAction(null);
    }
    setPairingBaseOrigin(getDefaultPairingOrigin(client));
    setSelectedDeviceId(getSavedPushDeviceId(client));
    const nextIdent = loadPhoneNodeIdentity(client, { allowLegacyDefault: isPrimaryHost });
    setNodeIdentity(nextIdent);
    setNodeLabelInput(nextIdent?.label ?? 'My Phone Node');
  }, [client, executor, isPrimaryHost]);

  // Stay live-synchronized with the host-scoped PhoneNodeExecutor used by App.tsx
  useEffect(() => {
    const syncFromExecutor = (): void => {
      setGrants(executor.getGrants());
      setActivity(executor.getActivity());
      setExecutedCount(executor.getExecutedCount());
    };
    syncFromExecutor();
    return executor.subscribe(syncFromExecutor);
  }, [executor]);

  const activeDevices = useMemo(() => devices.filter((d) => !d.revokedAt), [devices]);
  const originAssessment = useMemo(() => assessPairingOrigin(pairingBaseOrigin), [pairingBaseOrigin]);

  const syncSelectedDevice = useCallback((list: readonly PairedDeviceRow[], persistDefault = false): void => {
    const reqClient = client;
    const savedForHost = getSavedPushDeviceId(reqClient);
    setSelectedDeviceId((prev) => {
      const next = resolveSelectedPushDeviceId({
        devices: list,
        savedDeviceId: savedForHost,
        previousDeviceId: prev,
      });
      if (persistDefault && next && next !== savedForHost && activeClientRef.current === reqClient) {
        savePushDeviceId(next, reqClient);
      }
      return next;
    });
  }, [client]);

  const refreshPushState = useCallback(async (isCancelled?: () => boolean): Promise<void> => {
    const reqClient = client;
    const reqHostGen = hostGenRef.current;
    const inspected = await inspectBrowserPushState(reqClient);
    if (!isCancelled?.() && isCurrentHost(reqClient, reqHostGen)) {
      setPushState(inspected);
      setCaps(probeCapabilities());
    }
  }, [client]);

  const loadDevices = (why: WhyRead): Promise<void> => (onLoadDevices
    ? onLoadDevices(why)
    : read<{ devices: PairedDeviceRow[] }>('devices', 'remote.listDevices', {}, ({ devices: list }) => {
      setDevices(list);
      syncSelectedDevice(list, true);
    }, why));

  useEffect(() => {
    let cancelled = false;
    setCaps(probeCapabilities());
    void refreshPushState(() => cancelled);
    if (initialDevices) {
      setDevices([...initialDevices]);
      // Never auto-write localStorage from a parent-supplied initialDevices prop (prevents cross-host ID corruption)
      syncSelectedDevice(initialDevices, false);
    } else {
      void loadDevices({});
    }
    return () => {
      cancelled = true;
    };
  }, [client, initialDevices, refreshPushState, syncSelectedDevice]);

  const executeEnablePush = async (forceTakeover: boolean): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    setBusyPush(true);
    try {
      const res = await subscribeDevicePush(reqClient, selectedDeviceId, { forceTakeover });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      await refreshPushState();
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify(
        res.rotated
          ? 'Rotated VAPID key and registered Web Push for this device!'
          : 'Web Push notifications registered for this device!',
        'success',
      );
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) {
        notifyRpcErr(err);
      }
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setBusyPush(false);
      }
    }
  };

  const handleEnablePush = (): void => {
    if (!client) return;
    if (pushState.ownedByOtherHost) {
      setConfirmPushAction({
        title: 'Switch Web Push to This Host?',
        message: `Web Push is currently bound to another daemon host (${pushState.ownerScope ?? 'another host'}). Switching this browser's push subscription to the current host will stop push notifications from the previous host.`,
        confirmLabel: 'Switch Push Host',
        danger: true,
        run: () => executeEnablePush(true),
      });
      return;
    }
    void executeEnablePush(false);
  };

  const executeDisablePush = async (): Promise<void> => {
    const reqClient = client;
    const reqHostGen = hostGenRef.current;
    setBusyPush(true);
    try {
      await unsubscribeDevicePush(reqClient, selectedDeviceId);
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      await refreshPushState();
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify('Unsubscribed this browser from Web Push', 'info');
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) {
        notifyRpcErr(err);
      }
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setBusyPush(false);
      }
    }
  };

  const handleDisablePush = (): void => {
    setConfirmPushAction({
      title: 'Unsubscribe from Web Push?',
      message: 'Disable background Web Push approval and alert notifications for this browser?',
      confirmLabel: 'Unsubscribe',
      danger: true,
      run: () => executeDisablePush(),
    });
  };

  const handleTestPush = async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    setBusyPush(true);
    try {
      await sendTestPush(reqClient, selectedDeviceId);
      if (isCurrentHost(reqClient, reqHostGen)) {
        onNotify('Dispatched test Web Push notification', 'success');
      }
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) {
        notifyRpcErr(err);
      }
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setBusyPush(false);
      }
    }
  };

  const generateQr = async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient || generatingQrRef.current) return;
    const reqHostGen = hostGenRef.current;
    const assessment = assessPairingOrigin(pairingBaseOrigin);
    if (assessment.posture === 'invalid') {
      onNotify(assessment.warning ?? 'Enter a valid http:// or https:// pairing origin first.', 'error');
      return;
    }
    const saved = savePairingOrigin(assessment.origin, reqClient);
    const effectiveOrigin = saved ?? assessment.origin;
    generatingQrRef.current = true;
    setGeneratingQr(true);
    try {
      const res = await callWithStepUp<{ code: string; url: string; svg: string }>('remote.pairingQr', {
        baseUrl: effectiveOrigin,
        ttlMs: 300_000,
      });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      showPairingQr(res.code, res.url, `data:image/svg+xml;charset=utf-8,${encodeURIComponent(res.svg)}`, 300_000);
      onNotify(
        assessment.reachableFromPhone
          ? 'Generated fresh mobile pairing QR code (auto-clears in 5 min)'
          : 'Generated loopback QR code (not reachable from a phone — switch to Tailscale/LAN URL)',
        assessment.reachableFromPhone ? 'success' : 'info',
      );
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) {
        notifyRpcErr(err);
      }
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        generatingQrRef.current = false;
        setGeneratingQr(false);
      }
    }
  };

  const bindThisDeviceAsNode = (): void => {
    const targetDevice = activeDevices.find((d) => d.id === selectedDeviceId);
    const nextIdentity: PhoneNodeIdentity = {
      nodeId: targetDevice?.id ?? (selectedDeviceId || `phone_${Date.now().toString(36)}`),
      label: nodeLabelInput.trim() || targetDevice?.name || 'Phone Node',
    };
    savePhoneNodeIdentity(nextIdentity, client);
    setNodeIdentity(loadPhoneNodeIdentity(client, { allowLegacyDefault: isPrimaryHost }) ?? nextIdentity);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('goodvibes:phone-node-changed', { detail: nextIdentity }));
    }
    onNotify(`Registered this browser as phone node "${nextIdentity.label}" for this host`, 'success');
  };

  const unbindThisDeviceNode = (): void => {
    executorRef.current?.clearExecutedMarkers();
    const reset = executorRef.current?.resetGrants({ allowLegacyDefault: isPrimaryHost });
    clearPhoneNodeIdentity(client, { allowLegacyDefault: isPrimaryHost });
    if (reset) setGrants(reset);
    setNodeIdentity(null);
    setExecutedCount(0);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('goodvibes:phone-node-changed', { detail: null }));
    }
    onNotify('Unbound local phone node identity for this host and reset capability grants', 'info');
  };

  const handleSetGrant = (cap: DeviceCapabilityId, decision: DeviceGrantDecision): void => {
    const next = executorRef.current!.setGrant(cap, decision);
    setGrants(next);
  };

  const runCapabilitySelfTest = async (cap: DeviceCapabilityId): Promise<void> => {
    const reqClient = client;
    const reqHostGen = hostGenRef.current;
    setRunningCap(cap);
    try {
      const workId = `verify_${cap}_${Date.now().toString(36)}`;
      const outcome = await executorRef.current!.executeWork(
        { workId, capability: cap },
        async () => true,
      );
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      setActivity(executorRef.current!.getActivity());
      setExecutedCount(executorRef.current!.getExecutedCount());
      if (outcome.status === 'completed') {
        onNotify(`Verified "${cap}" capability on this device`, 'success');
      } else {
        onNotify(outcome.error ?? `Capability "${cap}" failed`, 'error');
      }
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setRunningCap(null);
      }
    }
  };

  const isRefused = devicesReading?.isRefused === true;

  const pushBadgeLabel = pushState.subscribed
    ? 'subscribed'
    : pushState.ownedByOtherHost
      ? 'other host'
      : !pushState.supported || !pushState.secureContext
        ? 'unavailable'
        : 'idle';

  return (
    <div className="gv-dest-stack">
      {!caps.secureContext && (
        <div className="gv-banner-warn">
          <ShieldAlert size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
          This page is not running in a secure context (HTTPS or localhost). Camera QR scanning, Web Push, and microphone wake-word require HTTPS (e.g. Tailscale HTTPS or Cloudflare Tunnel).
        </div>
      )}

      <div className="gv-card">
        <div className="gv-row-between">
          <strong><Smartphone size={14} /> Mobile PWA &amp; Phone Node Capabilities</strong>
          <div className="gv-row" style={{ gap: 6 }}>
            {pwa.updateAvailable && !isDesktopShell() && (
              <button
                type="button"
                className="gv-btn gv-btn-primary"
                onClick={() => void applyPwaUpdate()}
              >
                <RefreshCw size={12} /> Reload to Update PWA
              </button>
            )}
            {pwa.canInstall && !pwa.installed && (
              <button
                type="button"
                className="gv-btn gv-btn-primary"
                onClick={async () => {
                  const outcome = await promptPwaInstall();
                  if (outcome === 'accepted') onNotify('GoodVibes PWA installed', 'success');
                }}
              >
                <Download size={12} /> Install PWA
              </button>
            )}
            {pwa.supported && (
              <button
                type="button"
                className="gv-btn"
                disabled={checkingPwaUpdate}
                onClick={async () => {
                  setCheckingPwaUpdate(true);
                  try {
                    const hasUpdate = await checkForPwaUpdate();
                    onNotify(hasUpdate ? 'A new version is ready. Load it with "Reload to Update PWA".' : 'This is the newest version', 'info');
                  } catch (err) {
                    onNotify(errMsg(err), 'error');
                  } finally {
                    setCheckingPwaUpdate(false);
                  }
                }}
              >
                <RefreshCw size={12} /> {checkingPwaUpdate ? 'Checking…' : 'Check Update'}
              </button>
            )}
            <button
              type="button"
              className="gv-btn"
              onClick={() => {
                setCaps(probeCapabilities());
                void refreshPushState();
              }}
            >
              <RefreshCw size={12} /> Re-probe
            </button>
          </div>
        </div>
        {pwa.iosSafari && !pwa.installed && (
          <div className="gv-muted" style={{ fontSize: 12 }}>
            On iOS Safari, tap <strong>Share</strong> → <strong>Add to Home Screen</strong> to install GoodVibes as a full-screen PWA and enable Web Push notifications.
          </div>
        )}
        <div className="gv-cap-grid">
          {([
            ['PWA Mode', pwa.installed ? 'installed' : pwa.canInstall ? 'installable' : 'browser tab'],
            ['Network', pwa.online ? 'online' : 'offline'],
            ['Secure Context (HTTPS)', caps.secureContext ? 'ok' : 'unavailable'],
            ['Service Worker', pwa.swState === 'active' ? 'ready' : pwa.swState === 'update-ready' ? 'update ready' : caps.serviceWorker ? pwa.swState : 'unavailable'],
            ['Web Push Manager', caps.pushManager ? 'ready' : 'unavailable'],
            ['Notification Perm', caps.notifications],
            ['Camera QR Scan', caps.camera ? 'ready' : 'unavailable'],
            ['Wake Word Speech', caps.speechRecognition ? 'ready' : 'unavailable'],
            ['Single-Tab Web Locks', caps.webLocks ? 'ready' : 'unavailable'],
            ['Screen Wake Lock', caps.screenWakeLock ? 'ready' : 'unavailable'],
          ] as const).map(([label, status]) => (
            <div key={label} className="gv-cap-tile">
              <span className="gv-muted">{label}</span>
              <strong className={status === 'ok' || status === 'ready' || status === 'granted' || status === 'installed' || status === 'online' ? 'gv-text-success' : ''}>
                {status}
              </strong>
            </div>
          ))}
        </div>
      </div>

      <div className="gv-dest-grid">
        <div className="gv-card">
          <div className="gv-row-between">
            <strong><Bell size={14} /> Push Approvals &amp; Alerts</strong>
            <span className={`gv-pill ${pushState.subscribed ? 'gv-pill-ok' : ''}`}>{pushBadgeLabel}</span>
          </div>
          <div className="gv-muted" style={{ fontSize: 12 }}>
            Receive approval prompts and turn completion notifications directly on this mobile PWA even when backgrounded.
          </div>
          {pushState.ownedByOtherHost && (
            <div className="gv-banner-warn" style={{ fontSize: 11 }}>
              <ShieldAlert size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              Web Push is currently bound to another daemon host (<code>{pushState.ownerScope ?? 'other'}</code>). Switching push to this host will replace that subscription.
            </div>
          )}
          {activeDevices.length === 0 ? (
            selectedDeviceId ? (
              <div className="gv-muted" style={{ fontSize: 12 }}>
                Using locally paired device ID <code>{selectedDeviceId}</code>
                {isRefused ? ' (full companion device list requires owner/admin access).' : '.'}
              </div>
            ) : (
              <div className="gv-muted" style={{ fontSize: 12 }}>
                Pair this device first via QR code to bind Web Push alerts to an active paired device.
              </div>
            )
          ) : (
            <select
              aria-label="Target paired device for Web Push"
              className="gv-select"
              value={selectedDeviceId}
              onChange={(e) => {
                setSelectedDeviceId(e.target.value);
                savePushDeviceId(e.target.value, client);
              }}
            >
              {activeDevices.map((d) => (
                <option key={d.id} value={d.id}>{d.name} ({d.principalId})</option>
              ))}
            </select>
          )}
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={busyPush || !selectedDeviceId || !caps.secureContext || !caps.pushManager}
              onClick={() => void handleEnablePush()}
            >
              <Bell size={13} /> {busyPush ? 'Working…' : pushState.subscribed ? 'Re-sync Web Push' : pushState.ownedByOtherHost ? 'Switch Push to This Host' : 'Enable Web Push'}
            </button>
            {pushState.subscribed && (
              <>
                <button
                  type="button"
                  className="gv-btn"
                  disabled={busyPush || !selectedDeviceId}
                  onClick={() => void handleTestPush()}
                >
                  <Send size={12} /> Send Test Push
                </button>
                <button
                  type="button"
                  className="gv-btn gv-btn-danger"
                  disabled={busyPush}
                  onClick={() => void handleDisablePush()}
                >
                  <BellOff size={12} /> Unsubscribe
                </button>
              </>
            )}
          </div>
          {pushState.endpoint && (
            <div className="gv-muted gv-truncate" style={{ fontSize: 11 }}>
              Active endpoint: <code>{pushState.endpoint}</code>
            </div>
          )}
        </div>

        <div className="gv-card">
          <div className="gv-row-between">
            <strong><QrCode size={14} /> Pair Another Device</strong>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={generatingQr || originAssessment.posture === 'invalid'}
              onClick={() => void generateQr()}
            >
              {generatingQr ? 'Generating…' : 'Generate QR'}
            </button>
          </div>
          <label className="gv-muted" style={{ fontSize: 11 }}>
            Reachable Daemon Origin (Tailscale HTTPS, Cloudflare Tunnel, or LAN URL)
            <input
              className="gv-input"
              style={{ marginTop: 4 }}
              aria-label="Pairing base origin URL"
              placeholder="https://my-box.tailnet.ts.net"
              value={pairingBaseOrigin}
              onChange={(e) => setPairingBaseOrigin(e.target.value)}
            />
          </label>
          {originAssessment.warning && (
            <div className="gv-banner-warn" style={{ fontSize: 11 }}>
              <ShieldAlert size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              {originAssessment.warning}
            </div>
          )}
          {qrSvgUri ? (
            <div className="gv-dest-stack" style={{ alignItems: 'center' }}>
              <div className="gv-row-between" style={{ width: '100%' }}>
                <span className="gv-muted" style={{ fontSize: 11 }}>One-time pairing QR (auto-clears in 5 min)</span>
                <button type="button" className="gv-btn" onClick={clearPairingQr}>Dismiss</button>
              </div>
              <img
                src={qrSvgUri}
                alt="GoodVibes pairing QR code"
                style={{ width: 180, height: 180, borderRadius: 8, background: '#fff', padding: 6 }}
              />
              <code className="gv-mono">{pairCode}</code>
              <span className="gv-muted gv-truncate" style={{ fontSize: 11, maxWidth: '100%' }}>{pairUrl}</span>
            </div>
          ) : (
            <div className="gv-muted" style={{ fontSize: 12 }}>
              Generate a one-time pairing QR to scan from your phone&apos;s GoodVibes Connection Gate.
            </div>
          )}
        </div>
      </div>

      <div className="gv-dest-grid">
        <div className="gv-card">
          <div className="gv-row-between">
            <strong><CheckCircle2 size={14} /> Local Phone-as-Node Runtime &amp; Device Grants</strong>
            <span className={`gv-pill ${nodeIdentity ? 'gv-pill-ok' : ''}`}>
              {nodeIdentity ? `bound · ${executedCount} executed` : 'unbound'}
            </span>
          </div>
          <div className="gv-row" style={{ gap: 6 }}>
            <input
              className="gv-input"
              style={{ flex: 1 }}
              aria-label="Phone node display label"
              placeholder="Phone Node label (e.g. Pixel 9 Pro)"
              value={nodeLabelInput}
              onChange={(e) => setNodeLabelInput(e.target.value)}
            />
            {nodeIdentity ? (
              <button
                type="button"
                className="gv-btn gv-btn-danger"
                onClick={() => setConfirmUnbindNode(nodeIdentity)}
              >
                Unbind Node
              </button>
            ) : (
              <button type="button" className="gv-btn gv-btn-accent" onClick={bindThisDeviceAsNode}>
                Bind This Device
              </button>
            )}
          </div>
          <div className="gv-muted" style={{ fontSize: 11 }}>
            Control per-capability permissions for agent-requested device actions. Executed work IDs are persisted locally for idempotency across reloads.
          </div>
          {DEVICE_CAPABILITIES.map((cap) => (
            <div key={cap} className="gv-row-between" style={{ fontSize: 12 }}>
              <strong style={{ textTransform: 'capitalize' }}>{cap}</strong>
              <div className="gv-row" style={{ gap: 6 }}>
                <select
                  aria-label={`Grant policy for ${cap}`}
                  className="gv-select"
                  value={grants[cap]}
                  onChange={(e) => handleSetGrant(cap, e.target.value as DeviceGrantDecision)}
                >
                  <option value="ask">Ask each time</option>
                  <option value="allow">Allow</option>
                  <option value="deny">Deny</option>
                </select>
                <button
                  type="button"
                  className="gv-btn"
                  disabled={runningCap !== null || grants[cap] === 'deny'}
                  onClick={() => void runCapabilitySelfTest(cap)}
                >
                  <Play size={11} /> {runningCap === cap ? 'Running…' : 'Test'}
                </button>
              </div>
            </div>
          ))}
        </div>

        <div className="gv-card">
          <div className="gv-row-between">
            <strong><Activity size={14} /> Capability Activity Log ({activity.length})</strong>
          </div>
          {activity.length === 0 ? (
            <div className="gv-muted" style={{ fontSize: 12 }}>
              No local device capability executions recorded in this session yet.
            </div>
          ) : (
            <div className="gv-long-list" style={{ maxHeight: 320 }}>
              {activity.slice(0, drawnActivity).map((entry) => (
                <div key={entry.workId} className="gv-row-between" style={{ fontSize: 12 }}>
                  <span style={{ minWidth: 0 }}>
                    <strong>{entry.capability}</strong> · {entry.detail}
                  </span>
                  <span className={`gv-pill ${entry.ok ? 'gv-pill-ok' : 'gv-pill-danger'}`} style={{ flexShrink: 0 }}>
                    {entry.ok ? 'ok' : 'denied/err'}
                  </span>
                </div>
              ))}
              <ListEnd
                shown={drawnActivity}
                hasMore={drawnActivity < activity.length}
                onMore={() => setDrawnActivity((n) => n + LIST_PAGE_ROWS)}
              />
            </div>
          )}
        </div>
      </div>

      <div className="gv-card">
        <div className="gv-row-between">
          <strong>Paired Companion Devices{devicesReading?.isShown ? ` (${devices.length})` : ''}</strong>
          <button type="button" className="gv-btn" onClick={() => void loadDevices({ isByPerson: true })}>
            <RefreshCw size={12} /> Refresh
          </button>
        </div>
        {!isRefused && (
          <ReadingLine reading={devicesReading} what="The paired devices" onLoad={() => void loadDevices({ isByPerson: true })} />
        )}
        {isRefused ? (
          <div className="gv-muted" style={{ fontSize: 12 }}>
            {selectedDeviceId
              ? <>Paired locally as device <code>{selectedDeviceId}</code>. Listing or revoking other companion devices requires owner/admin permissions.</>
              : 'Listing or revoking companion devices requires owner/admin permissions. Local Phone Node controls and capability grants remain active above.'}
          </div>
        ) : devices.length === 0 ? (
          isRead(devicesReading) && <div className="gv-muted" style={{ fontSize: 12 }}>No paired remote devices yet.</div>
        ) : (
          devices.map((dev) => (
            <div key={dev.id} className="gv-row-between" style={{ fontSize: 12 }}>
              <span>
                <strong>{dev.name}</strong> · <code>{dev.principalId}</code>
                {dev.revokedAt ? <span className="gv-pill gv-pill-danger" style={{ marginLeft: 6 }}>revoked</span> : null}
              </span>
              {!dev.revokedAt && (
                <button
                  type="button"
                  className="gv-btn gv-btn-danger"
                  onClick={() => setConfirmRevokeDevice(dev)}
                >
                  <Trash2 size={12} /> Revoke
                </button>
              )}
            </div>
          ))
        )}
      </div>
      <ConfirmDialog
        open={confirmUnbindNode !== null}
        title="Unbind Phone Node?"
        message={`Unbind "${confirmUnbindNode?.label ?? ''}" as a phone node for this host, clear all locally persisted idempotency markers, and reset capability grants to Ask?`}
        confirmLabel="Unbind Node"
        danger
        onCancel={() => setConfirmUnbindNode(null)}
        onConfirm={() => {
          setConfirmUnbindNode(null);
          unbindThisDeviceNode();
        }}
      />
      <ConfirmDialog
        open={confirmRevokeDevice !== null}
        title="Revoke Paired Companion Device?"
        message={`Revoke access for "${confirmRevokeDevice?.name ?? ''}" (${confirmRevokeDevice?.principalId ?? ''})? Active companion sessions will be disconnected.`}
        confirmLabel="Revoke Device"
        danger
        onCancel={() => setConfirmRevokeDevice(null)}
        onConfirm={async () => {
          const target = confirmRevokeDevice;
          setConfirmRevokeDevice(null);
          const reqClient = client;
          if (!reqClient || !target) return;
          const reqHostGen = hostGenRef.current;
          try {
            await callWithStepUp('remote.revokeDevice', { deviceId: target.id });
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            await loadDevices({ isChanged: true });
            if (isCurrentHost(reqClient, reqHostGen)) {
              onNotify(`Revoked ${target.name}`, 'info');
            }
          } catch (err) {
            if (isCurrentHost(reqClient, reqHostGen) && !isStepUpCancelledError(err)) {
              onNotify(errMsg(err), 'error');
            }
          }
        }}
      />
      <ConfirmDialog
        open={confirmPushAction !== null}
        title={confirmPushAction?.title ?? ''}
        message={confirmPushAction?.message ?? ''}
        confirmLabel={confirmPushAction?.confirmLabel ?? 'Confirm'}
        danger={confirmPushAction?.danger}
        onCancel={() => setConfirmPushAction(null)}
        onConfirm={() => {
          const pending = confirmPushAction;
          setConfirmPushAction(null);
          if (pending) void pending.run();
        }}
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
