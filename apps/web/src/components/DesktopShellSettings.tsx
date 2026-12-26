import { useState } from 'react';
import { ExternalLink, Play, RefreshCw, SquarePlus } from 'lucide-react';
import { openDeepLink, runLocalDaemon, type DesktopInfo } from '../lib/desktop-actions.ts';
import { isDesktopShell, openNewDesktopWindow } from '../lib/desktop-bridge.ts';
import { DesktopHostsCard } from './DesktopHosts.tsx';

export interface DesktopShellSettingsProps {
  readonly desktopInfo: DesktopInfo | null;
  readonly activeSessionId?: string | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function DesktopShellSettings(props: DesktopShellSettingsProps) {
  const { desktopInfo, activeSessionId, onNotify } = props;
  const [daemonBusy, setDaemonBusy] = useState(false);
  const [deepLinkUrl, setDeepLinkUrl] = useState('goodvibes://chat');

  if (!isDesktopShell()) return null;

  const runDaemon = async (command: Parameters<typeof runLocalDaemon>[0]): Promise<void> => {
    setDaemonBusy(true);
    const res = await runLocalDaemon(command);
    setDaemonBusy(false);
    onNotify(res?.message || 'The local daemon could not be started', res?.ok ? 'success' : 'error');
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
              onClick={() => void runDaemon('start_local_daemon')}
            >
              <Play size={12} /> Start Daemon
            </button>
            <button
              type="button"
              className="gv-btn"
              disabled={daemonBusy}
              onClick={() => void runDaemon('restart_local_daemon')}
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

      <DesktopHostsCard onNotify={onNotify} />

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
