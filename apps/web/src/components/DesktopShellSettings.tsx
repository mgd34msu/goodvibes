import { useEffect, useState } from 'react';
import { ExternalLink, Play, RefreshCw, SquarePlus } from 'lucide-react';
import { getDaemonBootDiagnostics, openDeepLink, runLocalDaemon, type DesktopInfo } from '../lib/desktop-actions.ts';
import { isDesktopShell, openNewDesktopWindow } from '../lib/desktop-bridge.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { DesktopHostsCard } from './DesktopHosts.tsx';

export interface DesktopShellSettingsProps {
  readonly desktopInfo: DesktopInfo | null;
  readonly activeSessionId?: string | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function DesktopShellSettings(props: DesktopShellSettingsProps) {
  const { desktopInfo, activeSessionId, onNotify } = props;
  const [daemonBusy, setDaemonBusy] = useState(false);
  /** Missing until the app has said it. This window can be on another computer, so its connection doesn't tell. */
  const [isRunning, setIsRunning] = useState<boolean | undefined>(undefined);
  const [deepLinkUrl, setDeepLinkUrl] = useState('goodvibes://chat');
  useEffect(() => {
    void getDaemonBootDiagnostics().then((now) => setIsRunning(now?.daemonAlive === true));
  }, []);

  if (!isDesktopShell()) return null;

  const runDaemon = async (command: Parameters<typeof runLocalDaemon>[0]): Promise<void> => {
    setDaemonBusy(true);
    const res = await runLocalDaemon(command);
    setDaemonBusy(false);
    setIsRunning((res ?? await getDaemonBootDiagnostics())?.daemonAlive === true);
    if (res?.ok) onNotify('The service runs on this computer.', 'success');
    else onNotify(`The service could not be started${res?.message ? `: ${res.message}` : '.'}`, 'error');
  };

  return (
    <div className="gv-dest-stack" data-testid="desktop-shell-settings">
      <div className="gv-card">
        <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <strong>Desktop App</strong>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              onClick={() => { openNewDesktopWindow('#/chat').catch((err: unknown) => onNotify(errMsg(err), 'error')); }}
            >
              <SquarePlus size={12} /> New Window
            </button>
            {isRunning ? (
              <button
                type="button"
                className="gv-btn"
                disabled={daemonBusy}
                onClick={() => void runDaemon('restart_local_daemon')}
              >
                <RefreshCw size={12} /> Restart the Service
              </button>
            ) : (
              <button
                type="button"
                className="gv-btn"
                disabled={daemonBusy || isRunning === undefined}
                onClick={() => void runDaemon('start_local_daemon')}
              >
                <Play size={12} /> Start the Service
              </button>
            )}
          </div>
        </div>
        {desktopInfo && (
          <div className="gv-muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
            Version {desktopInfo.version} for {desktopInfo.platform}. Its data is in <code>{desktopInfo.stateDir}</code>.
          </div>
        )}
      </div>

      <DesktopHostsCard onNotify={onNotify} />

      <div className="gv-card">
        <strong>Links Into the App</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          An address that begins with <code>goodvibes://</code> opens this app at that place, also from other programs.
        </div>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <input
            className="gv-input gv-mono"
            style={{ flex: 1, minWidth: 220 }}
            aria-label="Link into the app"
            placeholder="goodvibes://chat"
            value={deepLinkUrl}
            onChange={(e) => setDeepLinkUrl(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={!deepLinkUrl.trim()}
            onClick={async () => {
              if (!await openDeepLink(deepLinkUrl.trim())) {
                onNotify('This is no link the app can open. The ones below show what they look like.', 'error');
              }
            }}
          >
            <ExternalLink size={12} /> Open It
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
              This Chat
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
