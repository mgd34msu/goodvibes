/** GoodVibes on the device this page is open on: installing it, a new version, and what the browser there lets it do. */
import { useEffect, useState } from 'react';
import { Download, RefreshCw, Smartphone } from 'lucide-react';
import { isDesktopShell } from '../lib/desktop-bridge.ts';
import { applyPwaUpdate, checkForPwaUpdate, promptPwaInstall, usePwaState } from '../lib/pwa.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import type { Notify } from '../lib/use-client-calls.ts';

interface BrowserAbilities {
  readonly isSecure: boolean;
  readonly push: boolean;
  readonly notifications: NotificationPermission | 'unsupported';
  readonly camera: boolean;
  readonly speechRecognition: boolean;
  readonly screenWakeLock: boolean;
}

function browserAbilities(): BrowserAbilities {
  return {
    isSecure: typeof window !== 'undefined' && window.isSecureContext,
    push: typeof window !== 'undefined' && 'PushManager' in window,
    notifications: typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
    camera: typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia),
    speechRecognition: Boolean(Reflect.get(globalThis, 'SpeechRecognition') || Reflect.get(globalThis, 'webkitSpeechRecognition')),
    screenWakeLock: typeof navigator !== 'undefined' && 'wakeLock' in navigator,
  };
}

/** Read again when the person comes back, since the browser's own settings change it. */
export function useBrowserAbilities(): BrowserAbilities {
  const [abilities, setAbilities] = useState(browserAbilities);
  useEffect(() => {
    const look = (): void => setAbilities(browserAbilities());
    document.addEventListener('visibilitychange', look);
    window.addEventListener('focus', look);
    return () => {
      document.removeEventListener('visibilitychange', look);
      window.removeEventListener('focus', look);
    };
  }, []);
  return abilities;
}

const NOTIFICATIONS = { granted: 'allowed', denied: 'blocked in the browser', default: 'not asked yet', unsupported: 'not possible' } as const;
const GOOD = new Set(['installed', 'online', 'yes', 'allowed', 'possible']);

export function ThisDevice({ onNotify }: { readonly onNotify: Notify }) {
  const pwa = usePwaState();
  const abilities = useBrowserAbilities();
  const [isLooking, setLooking] = useState(false);
  const can = (isPossible: boolean): string => (isPossible ? 'possible' : 'not possible');
  const facts = [
    ['GoodVibes as an app', pwa.installed ? 'installed' : pwa.canInstall ? 'can be installed' : 'open in the browser'],
    ['Connection to the network', pwa.online ? 'online' : 'offline'],
    ['Address with https://', abilities.isSecure ? 'yes' : 'no'],
    ['Opens without a connection', pwa.swState === 'active' || pwa.swState === 'update-ready' ? 'yes' : 'no'],
    ['Notifications', abilities.push ? NOTIFICATIONS[abilities.notifications] : 'not possible'],
    ['Camera', can(abilities.camera)],
    ['Listening for the wake word', can(abilities.speechRecognition)],
    ['Keeping the screen on', can(abilities.screenWakeLock)],
  ] as const;

  const look = async (): Promise<void> => {
    setLooking(true);
    try {
      onNotify(await checkForPwaUpdate() ? 'A new version is ready. "Load the new version" shows it.' : 'This is the newest version.', 'info');
    } catch {
      onNotify('The search for a new version did not get through.', 'error');
    } finally {
      setLooking(false);
    }
  };
  const install = async (): Promise<void> => {
    if (await promptPwaInstall() === 'accepted') onNotify('GoodVibes is installed.', 'success');
  };
  return (
    <div className="gv-card" data-testid="this-device">
      <div className="gv-row-between">
        <strong className="gv-row"><Smartphone size={14} /> This device</strong>
        <div className="gv-row-wrap">
          {/* The desktop app starts again for that, with "Update" at the top. */}
          {pwa.updateAvailable && !isDesktopShell() && (
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              onClick={() => { applyPwaUpdate().catch((err: unknown) => onNotify(errMsg(err), 'error')); }}
            >
              <RefreshCw size={12} /> Load the new version
            </button>
          )}
          {pwa.canInstall && !pwa.installed && (
            <button type="button" className="gv-btn gv-btn-accent" onClick={() => void install()}><Download size={12} /> Install GoodVibes</button>
          )}
          {pwa.supported && !pwa.updateAvailable && (
            <button type="button" className="gv-btn" disabled={isLooking} onClick={() => void look()}>
              <RefreshCw size={12} /> {isLooking ? 'Looking…' : 'Look for a new version'}
            </button>
          )}
        </div>
      </div>
      {!abilities.isSecure && (
        <div className="gv-banner-warn" style={{ fontSize: 12 }}>
          This address begins with http://. Notifications, the camera and the wake word need one with https://, such as the one from Tailscale or Cloudflare Tunnel.
        </div>
      )}
      {pwa.iosSafari && !pwa.installed && (
        <div className="gv-muted" style={{ fontSize: 12 }}>
          On an iPhone or iPad, tap <strong>Share</strong> and then <strong>Add to Home Screen</strong> to install GoodVibes. Notifications only work in the installed app there.
        </div>
      )}
      <div className="gv-cap-grid">
        {facts.map(([what, how]) => (
          <div key={what} className="gv-cap-tile">
            <span className="gv-muted">{what}</span>
            <strong className={GOOD.has(how) ? 'gv-text-success' : ''}>{how}</strong>
          </div>
        ))}
      </div>
    </div>
  );
}
