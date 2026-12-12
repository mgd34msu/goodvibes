import { useEffect, useMemo, useState } from 'react';
import { Bell, QrCode, RefreshCw, ShieldAlert, Smartphone, Trash2 } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';

interface PairedDeviceRow {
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

function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const buf = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

export function PhoneNodeView(props: {
  readonly client: GoodVibesClient | null;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, onNotify } = props;
  const [caps, setCaps] = useState<BrowserCapabilities>(probeCapabilities);
  const [devices, setDevices] = useState<PairedDeviceRow[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(() => {
    try { return window.localStorage.getItem('gv_push_device_id') ?? ''; } catch { return ''; }
  });
  const [qrSvgUri, setQrSvgUri] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [pairUrl, setPairUrl] = useState('');
  const [pushStatus, setPushStatus] = useState<'idle' | 'subscribed' | 'error'>('idle');
  const [busyPush, setBusyPush] = useState(false);

  const activeDevices = useMemo(() => devices.filter((d) => !d.revokedAt), [devices]);

  const loadDevices = async (): Promise<void> => {
    if (!client) return;
    try {
      const res = await client.call<{ devices: PairedDeviceRow[] }>('remote.listDevices', {});
      const list = res.devices ?? [];
      setDevices(list);
      const active = list.filter((d) => !d.revokedAt);
      setSelectedDeviceId((prev) => {
        if (prev && active.some((d) => d.id === prev)) return prev;
        const first = active[0]?.id ?? '';
        try { if (first) window.localStorage.setItem('gv_push_device_id', first); } catch { /* ignore */ }
        return first;
      });
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  useEffect(() => {
    setCaps(probeCapabilities());
    void loadDevices();
  }, [client]);

  const enableWebPush = async (): Promise<void> => {
    if (!client) return;
    if (!caps.secureContext || !caps.serviceWorker || !caps.pushManager) {
      onNotify('Web Push requires a secure context (HTTPS/localhost) with Service Worker + PushManager support.', 'error');
      return;
    }
    if (!selectedDeviceId) {
      onNotify('Pair a device first using the QR code below before enabling Web Push.', 'error');
      return;
    }
    setBusyPush(true);
    try {
      const perm = await Notification.requestPermission();
      setCaps(probeCapabilities());
      if (perm !== 'granted') {
        onNotify('Notification permission was not granted.', 'error');
        return;
      }
      const vapid = await client.call<{ publicKeyBase64Url: string }>('remote.vapidKey', {});
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      const sub = existing ?? await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapid.publicKeyBase64Url),
      });
      const json = sub.toJSON();
      const p256dh = json.keys?.['p256dh'];
      const auth = json.keys?.['auth'];
      await client.call('remote.registerPush', {
        deviceId: selectedDeviceId,
        endpoint: sub.endpoint,
        ...(p256dh && p256dh.length >= 16 ? { p256dh } : {}),
        ...(auth && auth.length >= 8 ? { auth } : {}),
      });
      try { window.localStorage.setItem('gv_push_device_id', selectedDeviceId); } catch { /* ignore */ }
      setPushStatus('subscribed');
      onNotify('Web Push notifications registered for this device!', 'success');
    } catch (err) {
      setPushStatus('error');
      onNotify(errMsg(err), 'error');
    } finally {
      setBusyPush(false);
    }
  };

  const generateQr = async (): Promise<void> => {
    if (!client) return;
    try {
      const baseOrigin = window.location.origin.startsWith('http') ? window.location.origin : 'http://127.0.0.1:4878';
      const res = await client.call<{ code: string; url: string; svg: string }>('remote.pairingQr', {
        baseUrl: baseOrigin,
        ttlMs: 300_000,
      });
      setPairCode(res.code);
      setPairUrl(res.url);
      setQrSvgUri(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(res.svg)}`);
      onNotify('Generated fresh mobile pairing QR code', 'success');
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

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
          <button type="button" className="gv-btn" onClick={() => setCaps(probeCapabilities())}>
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
            <span className={`gv-pill ${pushStatus === 'subscribed' ? 'gv-pill-ok' : ''}`}>{pushStatus}</span>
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
                try { window.localStorage.setItem('gv_push_device_id', e.target.value); } catch { /* ignore */ }
              }}
            >
              {activeDevices.map((d) => (
                <option key={d.id} value={d.id}>{d.name} ({d.principalId})</option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={busyPush || !selectedDeviceId || !caps.secureContext || !caps.pushManager}
            onClick={() => void enableWebPush()}
          >
            <Bell size={13} /> {busyPush ? 'Registering…' : 'Enable Web Push on This Device'}
          </button>
        </div>

        <div className="gv-card">
          <div className="gv-row-between">
            <strong><QrCode size={14} /> Pair Another Device</strong>
            <button type="button" className="gv-btn gv-btn-accent" onClick={() => void generateQr()}>
              Generate QR
            </button>
          </div>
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
