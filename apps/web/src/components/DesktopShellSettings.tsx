import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Play, Plus, RefreshCw, Server, SquarePlus } from 'lucide-react';
import {
  openDeepLink,
  restartLocalDaemon,
  saveDesktopHost,
  startLocalDaemon,
  switchDesktopHost,
  type DesktopInfo,
} from '../lib/desktop-actions.ts';
import {
  isDesktopShell,
  listDesktopHosts,
  openNewDesktopWindow,
  type DesktopHostProfile,
  type DesktopHostsStore,
} from '../lib/desktop-bridge.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { emptied } from '../lib/typed-text.ts';

const ROUTE_TIERS = ['local', 'lan', 'tailscale', 'relay', 'ssh', 'public'] as const;

export interface DesktopShellSettingsProps {
  readonly desktopInfo: DesktopInfo | null;
  readonly activeSessionId?: string | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function DesktopShellSettings(props: DesktopShellSettingsProps) {
  const { desktopInfo, activeSessionId, onNotify } = props;
  const [hostsStore, setHostsStore] = useState<DesktopHostsStore | null>(null);
  const [hostId, setHostId] = useState('');
  const [hostLabel, setHostLabel] = useState('');
  const [hostUrl, setHostUrl] = useState('');
  const [hostRelayUrl, setHostRelayUrl] = useState('');
  const [hostTier, setHostTier] = useState<string>('tailscale');
  const [hostIsDefault, setHostIsDefault] = useState(false);
  const [savingHost, setSavingHost] = useState(false);
  const [switchingHostId, setSwitchingHostId] = useState<string | null>(null);
  const [daemonBusy, setDaemonBusy] = useState(false);
  const [deepLinkUrl, setDeepLinkUrl] = useState('goodvibes://chat');

  const refreshHosts = useCallback(async (): Promise<void> => {
    const store = await listDesktopHosts();
    if (store) setHostsStore(store);
  }, []);

  useEffect(() => {
    if (!isDesktopShell()) return;
    void refreshHosts();
  }, [refreshHosts]);

  if (!isDesktopShell()) return null;

  const activeHostId = hostsStore?.activeHostId ?? hostsStore?.active_host_id ?? 'local';

  const handleSaveHost = async (): Promise<void> => {
    if (!hostId.trim() || !hostUrl.trim() || savingHost) return;
    setSavingHost(true);
    try {
      const saved = await saveDesktopHost({
        id: hostId.trim(),
        label: hostLabel.trim() || hostId.trim(),
        url: hostUrl.trim(),
        relayUrl: hostRelayUrl.trim() || null,
        routeTier: hostTier,
        isDefault: hostIsDefault,
      });
      if (!saved) {
        onNotify('Could not save desktop host profile (check host ID and HTTPS/loopback URL).', 'error');
        return;
      }
      setHostsStore(saved);
      setHostId(emptied(hostId));
      setHostLabel(emptied(hostLabel));
      setHostUrl(emptied(hostUrl));
      setHostRelayUrl(emptied(hostRelayUrl));
      setHostIsDefault(false);
      onNotify('Saved desktop host profile', 'success');
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setSavingHost(false);
    }
  };

  const handleSwitchHost = async (targetId: string): Promise<void> => {
    if (!targetId || switchingHostId !== null) return;
    setSwitchingHostId(targetId);
    try {
      const switched = await switchDesktopHost(targetId);
      if (!switched) {
        onNotify(`Failed to switch desktop host to "${targetId}"`, 'error');
        return;
      }
      await refreshHosts();
      onNotify(`Switched desktop host to ${switched.label}`, 'success');
    } catch (err) {
      onNotify(errMsg(err), 'error');
    } finally {
      setSwitchingHostId(null);
    }
  };

  const editHostProfile = (host: DesktopHostProfile): void => {
    setHostId(host.id);
    setHostLabel(host.label);
    setHostUrl(host.url);
    setHostRelayUrl(host.relayUrl ?? host.relay_url ?? '');
    setHostTier(host.routeTier ?? host.route_tier ?? 'local');
    setHostIsDefault(Boolean(host.isDefault ?? host.is_default));
  };

  return (
    <div className="gv-dest-stack" data-testid="desktop-shell-settings">
      <div className="gv-card">
        <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <strong>Tauri Desktop Shell Diagnostics &amp; Controls</strong>
          <div className="gv-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              onClick={() => void openNewDesktopWindow('#/chat')}
            >
              <SquarePlus size={12} /> New Window
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={daemonBusy}
              onClick={async () => {
                setDaemonBusy(true);
                try {
                  const msg = await startLocalDaemon();
                  onNotify(msg, 'success');
                } catch (err) {
                  onNotify(errMsg(err), 'error');
                } finally {
                  setDaemonBusy(false);
                }
              }}
            >
              <Play size={12} /> Start Daemon
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={daemonBusy}
              onClick={async () => {
                setDaemonBusy(true);
                try {
                  const res = await restartLocalDaemon();
                  onNotify(
                    res?.message || (res?.ok ? 'Local daemon restarted' : 'Local daemon restart failed'),
                    res?.ok ? 'success' : 'error',
                  );
                } catch (err) {
                  onNotify(errMsg(err), 'error');
                } finally {
                  setDaemonBusy(false);
                }
              }}
            >
              <RefreshCw size={12} /> Restart Daemon
            </button>
          </div>
        </div>
        {desktopInfo && (
          <div className="gv-muted" style={{ fontSize: 12 }}>
            Version {desktopInfo.version} · Platform: {desktopInfo.platform} · State: <code>{desktopInfo.stateDir}</code>
          </div>
        )}
      </div>

      <div className="gv-card">
        <div className="gv-row-between">
          <strong><Server size={13} /> Desktop Host Profiles</strong>
          <button type="button" className="gv-btn" onClick={() => void refreshHosts()}>
            <RefreshCw size={12} /> Refresh
          </button>
        </div>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          Manage local and remote daemon host profiles stored in <code>desktop-hosts.json</code> (mode 0600).
        </div>
        {hostsStore && hostsStore.hosts.length > 0 && (
          <div className="gv-dest-stack" style={{ gap: 6 }}>
            {hostsStore.hosts.map((host) => {
              const isActive = host.id === activeHostId;
              const tier = host.routeTier ?? host.route_tier ?? 'local';
              const isDef = Boolean(host.isDefault ?? host.is_default);
              return (
                <div key={host.id} className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                  <div className="gv-row-wrap" style={{ gap: 6 }}>
                    <strong>{host.label}</strong>
                    <span className="gv-pill gv-mono">{host.id}</span>
                    <span className="gv-pill">{tier}</span>
                    {isDef && <span className="gv-pill">default</span>}
                    {isActive && <span className="gv-pill gv-pill-ok">active</span>}
                    <code className="gv-muted">{host.url}</code>
                  </div>
                  <div className="gv-row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => editHostProfile(host)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={isActive || switchingHostId === host.id}
                      onClick={() => void handleSwitchHost(host.id)}
                    >
                      {switchingHostId === host.id ? 'Switching…' : isActive ? 'Active' : 'Switch'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
          <input
            className="gv-input gv-mono"
            style={{ width: 120 }}
            placeholder="host-id"
            aria-label="Desktop host ID"
            value={hostId}
            onChange={(e) => setHostId(e.target.value)}
          />
          <input
            className="gv-input"
            style={{ width: 130 }}
            placeholder="Label"
            aria-label="Desktop host label"
            value={hostLabel}
            onChange={(e) => setHostLabel(e.target.value)}
          />
          <input
            className="gv-input gv-mono"
            style={{ flex: 1, minWidth: 180 }}
            placeholder="https://box.tailnet.ts.net:4878"
            aria-label="Desktop host URL"
            value={hostUrl}
            onChange={(e) => setHostUrl(e.target.value)}
          />
          <input
            className="gv-input gv-mono"
            style={{ width: 160 }}
            placeholder="Relay URL (optional)"
            aria-label="Desktop host relay URL"
            value={hostRelayUrl}
            onChange={(e) => setHostRelayUrl(e.target.value)}
          />
          <select
            className="gv-select"
            aria-label="Desktop host route tier"
            value={hostTier}
            onChange={(e) => setHostTier(e.target.value)}
          >
            {ROUTE_TIERS.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
          <label className="gv-check-label" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={hostIsDefault}
              onChange={(e) => setHostIsDefault(e.target.checked)}
            />
            Default
          </label>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={savingHost || !hostId.trim() || !hostUrl.trim()}
            onClick={() => void handleSaveHost()}
          >
            <Plus size={12} /> {savingHost ? 'Saving…' : 'Save Host'}
          </button>
        </div>
      </div>

      <div className="gv-card">
        <strong>Desktop Deep-Link &amp; Quick Route Jump</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          Jump to an allowlisted <code>goodvibes://</code> route or open a destination in a separate desktop window.
        </div>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <input
            className="gv-input gv-mono"
            style={{ flex: 1, minWidth: 220 }}
            aria-label="Desktop deep-link URL"
            placeholder="goodvibes://chat"
            value={deepLinkUrl}
            onChange={(e) => setDeepLinkUrl(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={!deepLinkUrl.trim()}
            onClick={async () => {
              const routed = await openDeepLink(deepLinkUrl.trim());
              if (routed) {
                onNotify(`Navigated via deep link to ${routed}`, 'success');
              } else {
                onNotify('Invalid or unsupported goodvibes:// deep-link route', 'error');
              }
            }}
          >
            <ExternalLink size={12} /> Open Deep Link
          </button>
        </div>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          {(['chat', 'work', 'library', 'personal', 'places', 'plugins'] as const).map((dest) => (
            <button
              key={dest}
              type="button"
              className="gv-btn"
              style={{ fontSize: 11, padding: '2px 8px' }}
              onClick={() => {
                const uri = `goodvibes://${dest}`;
                setDeepLinkUrl(uri);
                void openDeepLink(uri);
              }}
            >
              goodvibes://{dest}
            </button>
          ))}
          {activeSessionId && (
            <button
              type="button"
              className="gv-btn"
              style={{ fontSize: 11, padding: '2px 8px' }}
              onClick={() => {
                const uri = `goodvibes://session/${activeSessionId}`;
                setDeepLinkUrl(uri);
                void openDeepLink(uri);
              }}
            >
              Current Session
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
