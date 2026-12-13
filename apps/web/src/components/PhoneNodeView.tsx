import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  BellOff,
  CheckCircle2,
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
import { errMsg } from '../lib/rpc-helpers.ts';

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
  const g = globalThis as unknown as {
    SpeechRecognition?: unknown;
    webkitSpeechRecognition?: unknown;
  };
  return {
    secureContext: typeof window !== 'undefined' ? Boolean(window.isSecureContext) : false,
    serviceWorker: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    pushManager: typeof window !== 'undefined' && 'PushManager' in window,
    notifications: typeof Notification !== 'undefined' ? Notification.permission : 'unsupported',
    camera: typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia),
    speechRecognition: Boolean(g.SpeechRecognition || g.webkitSpeechRecognition),
    webLocks: typeof navigator !== 'undefined' && 'locks' in navigator,
    screenWakeLock: typeof navigator !== 'undefined' && 'wakeLock' in navigator,
  };
}

export function PhoneNodeView(props: {
  readonly client: GoodVibesClient | null;
  readonly initialDevices?: readonly PairedDeviceRow[] | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, initialDevices, onNotify } = props;
  const devicesReqGenRef = useRef(0);
  const executorRef = useRef<PhoneNodeExecutor | null>(null);
  if (!executorRef.current) {
    executorRef.current = new PhoneNodeExecutor();
  }

  const [caps, setCaps] = useState<BrowserCapabilities>(probeCapabilities);
  const [devices, setDevices] = useState<PairedDeviceRow[]>(() => (initialDevices ? [...initialDevices] : []));
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(() => getSavedPushDeviceId());
  const [pairingBaseOrigin, setPairingBaseOrigin] = useState<string>(getDefaultPairingOrigin);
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

  // Local phone-node identity, DeviceGrants, and idempotent capability activity log
  const [nodeIdentity, setNodeIdentity] = useState<PhoneNodeIdentity | null>(loadPhoneNodeIdentity);
  const [nodeLabelInput, setNodeLabelInput] = useState<string>(() => loadPhoneNodeIdentity()?.label ?? 'My Phone Node');
  const [grants, setGrants] = useState<DeviceGrants>(() => executorRef.current!.getGrants());
  const [activity, setActivity] = useState<readonly PhoneNodeActivity[]>(() => executorRef.current!.getActivity());
  const [executedCount, setExecutedCount] = useState<number>(() => executorRef.current!.getExecutedCount());
  const [runningCap, setRunningCap] = useState<DeviceCapabilityId | null>(null);

  const activeDevices = useMemo(() => devices.filter((d) => !d.revokedAt), [devices]);
  const originAssessment = useMemo(() => assessPairingOrigin(pairingBaseOrigin), [pairingBaseOrigin]);

  const syncSelectedDevice = useCallback((list: readonly PairedDeviceRow[]): void => {
    const active = list.filter((d) => !d.revokedAt);
    setSelectedDeviceId((prev) => {
      if (prev && active.some((d) => d.id === prev)) return prev;
      const first = active[0]?.id ?? '';
      if (first) savePushDeviceId(first);
      return first;
    });
  }, []);

  const refreshPushState = useCallback(async (isCancelled?: () => boolean): Promise<void> => {
    const inspected = await inspectBrowserPushState();
    if (!isCancelled?.()) {
      setPushState(inspected);
      setCaps(probeCapabilities());
    }
  }, []);

  const loadDevices = useCallback(async (): Promise<void> => {
    if (!client) return;
    const reqGen = ++devicesReqGenRef.current;
    try {
      const res = await client.call<{ devices: PairedDeviceRow[] }>('remote.listDevices', {});
      if (reqGen !== devicesReqGenRef.current) return;
      const list = res.devices ?? [];
      setDevices(list);
      syncSelectedDevice(list);
    } catch (err) {
      if (reqGen !== devicesReqGenRef.current) return;
      onNotify(errMsg(err), 'error');
    }
  }, [client, onNotify, syncSelectedDevice]);

  useEffect(() => {
    let cancelled = false;
    setCaps(probeCapabilities());
    void refreshPushState(() => cancelled);
    if (initialDevices) {
      setDevices([...initialDevices]);
      syncSelectedDevice(initialDevices);
    } else {
      void loadDevices();
    }
    return () => {
      cancelled = true;
      devicesReqGenRef.current += 1;
    };
  }, [client, initialDevices, loadDevices, refreshPushState, syncSelectedDevice]);

  const handleEnablePush = async (): Promise<void> => {
    if (!client) return;
    setBusyPush(true);
    try {
      const res = await subscribeDevicePush(client, selectedDeviceId);
      await refreshPushState();
      onNotify(
        res.rotated
          ? 'Rotated VAPID key and registered Web Push for this device!'
          : 'Web Push notifications registered for this device!',
        'success',
      );
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setBusyPush(false);
    }
  };

  const handleDisablePush = async (): Promise<void> => {
    setBusyPush(true);
    try {
      await unsubscribeDevicePush(client, selectedDeviceId);
      await refreshPushState();
      onNotify('Unsubscribed this browser from Web Push', 'info');
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setBusyPush(false);
    }
  };

  const handleTestPush = async (): Promise<void> => {
    if (!client) return;
    setBusyPush(true);
    try {
      await sendTestPush(client, selectedDeviceId);
      onNotify('Dispatched test Web Push notification', 'success');
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setBusyPush(false);
    }
  };

  const generateQr = async (): Promise<void> => {
    if (!client) return;
    const assessment = assessPairingOrigin(pairingBaseOrigin);
    if (assessment.posture === 'invalid') {
      onNotify(assessment.warning ?? 'Enter a valid http:// or https:// pairing origin first.', 'error');
      return;
    }
    const saved = savePairingOrigin(assessment.origin);
    const effectiveOrigin = saved ?? assessment.origin;
    try {
      const res = await client.call<{ code: string; url: string; svg: string }>('remote.pairingQr', {
        baseUrl: effectiveOrigin,
        ttlMs: 300_000,
      });
      setPairCode(res.code);
      setPairUrl(res.url);
      setQrSvgUri(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(res.svg)}`);
      onNotify(
        assessment.reachableFromPhone
          ? 'Generated fresh mobile pairing QR code'
          : 'Generated loopback QR code (not reachable from a phone — switch to Tailscale/LAN URL)',
        assessment.reachableFromPhone ? 'success' : 'info',
      );
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  const bindThisDeviceAsNode = (): void => {
    const targetDevice = activeDevices.find((d) => d.id === selectedDeviceId);
    const nextIdentity: PhoneNodeIdentity = {
      nodeId: targetDevice?.id ?? `phone_${Date.now().toString(36)}`,
      label: nodeLabelInput.trim() || targetDevice?.name || 'Phone Node',
    };
    savePhoneNodeIdentity(nextIdentity);
    setNodeIdentity(nextIdentity);
    onNotify(`Registered this browser as phone node "${nextIdentity.label}"`, 'success');
  };

  const unbindThisDeviceNode = (): void => {
    executorRef.current?.clearExecutedMarkers();
    clearPhoneNodeIdentity();
    setNodeIdentity(null);
    setExecutedCount(0);
    onNotify('Unbound local phone node identity and cleared idempotency markers', 'info');
  };

  const handleSetGrant = (cap: DeviceCapabilityId, decision: DeviceGrantDecision): void => {
    const next = executorRef.current!.setGrant(cap, decision);
    setGrants(next);
  };

  const runCapabilitySelfTest = async (cap: DeviceCapabilityId): Promise<void> => {
    setRunningCap(cap);
    try {
      const workId = `verify_${cap}_${Date.now().toString(36)}`;
      const outcome = await executorRef.current!.executeWork(
        { workId, capability: cap },
        async () => true,
      );
      setActivity(executorRef.current!.getActivity());
      setExecutedCount(executorRef.current!.getExecutedCount());
      if (outcome.status === 'completed') {
        onNotify(`Verified "${cap}" capability on this device`, 'success');
      } else {
        onNotify(outcome.error ?? `Capability "${cap}" failed`, 'error');
      }
    } finally {
      setRunningCap(null);
    }
  };

  const pushBadgeLabel = pushState.subscribed
    ? 'subscribed'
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
          <strong><Smartphone size={14} /> Mobile / Phone Node Capabilities</strong>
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
        <div className="gv-cap-grid">
          {([
            ['Secure Context (HTTPS)', caps.secureContext ? 'ok' : 'unavailable'],
            ['Service Worker', caps.serviceWorker ? 'ready' : 'unavailable'],
            ['Web Push Manager', caps.pushManager ? 'ready' : 'unavailable'],
            ['Notification Perm', caps.notifications],
            ['Camera QR Scan', caps.camera ? 'ready' : 'unavailable'],
            ['Wake Word Speech', caps.speechRecognition ? 'ready' : 'unavailable'],
            ['Single-Tab Web Locks', caps.webLocks ? 'ready' : 'unavailable'],
            ['Screen Wake Lock', caps.screenWakeLock ? 'ready' : 'unavailable'],
          ] as const).map(([label, status]) => (
            <div key={label} className="gv-cap-tile">
              <span className="gv-muted">{label}</span>
              <strong className={status === 'ok' || status === 'ready' || status === 'granted' ? 'gv-text-success' : ''}>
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
          {activeDevices.length === 0 ? (
            <div className="gv-muted" style={{ fontSize: 12 }}>
              Pair this device first via QR code to bind Web Push alerts to an active paired device.
            </div>
          ) : (
            <select
              aria-label="Target paired device for Web Push"
              className="gv-select"
              value={selectedDeviceId}
              onChange={(e) => {
                setSelectedDeviceId(e.target.value);
                savePushDeviceId(e.target.value);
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
              <Bell size={13} /> {busyPush ? 'Working…' : pushState.subscribed ? 'Re-sync Web Push' : 'Enable Web Push'}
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
              disabled={originAssessment.posture === 'invalid'}
              onClick={() => void generateQr()}
            >
              Generate QR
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
              <button type="button" className="gv-btn gv-btn-danger" onClick={unbindThisDeviceNode}>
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
            activity.slice(0, 12).map((entry) => (
              <div key={entry.workId} className="gv-row-between" style={{ fontSize: 12 }}>
                <span className="gv-truncate">
                  <strong>{entry.capability}</strong> · {entry.detail}
                </span>
                <span className={`gv-pill ${entry.ok ? 'gv-pill-ok' : 'gv-pill-danger'}`}>
                  {entry.ok ? 'ok' : 'denied/err'}
                </span>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="gv-card">
        <div className="gv-row-between">
          <strong>Paired Companion Devices ({devices.length})</strong>
          <button type="button" className="gv-btn" onClick={() => void loadDevices()}>
            <RefreshCw size={12} /> Refresh
          </button>
        </div>
        {devices.length === 0 ? (
          <div className="gv-muted" style={{ fontSize: 12 }}>No paired remote devices yet.</div>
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
                  onClick={async () => {
                    if (!client) return;
                    try {
                      await client.call('remote.revokeDevice', { deviceId: dev.id });
                      await loadDevices();
                      onNotify(`Revoked ${dev.name}`, 'info');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  <Trash2 size={12} /> Revoke
                </button>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
