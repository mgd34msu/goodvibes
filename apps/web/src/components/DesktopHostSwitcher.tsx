import { useEffect, useState } from 'react';
import { switchDesktopHost } from '../lib/desktop-actions.ts';
import {
  isDesktopShell,
  listDesktopHosts,
  subscribeDesktopMenuEvents,
  type DesktopHostsStore,
} from '../lib/desktop-bridge.ts';

export function DesktopHostSwitcher() {
  const [store, setStore] = useState<DesktopHostsStore | null>(null);
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    if (!isDesktopShell()) return undefined;
    let cancelled = false;
    const refresh = (): void => {
      void listDesktopHosts().then((next) => {
        if (!cancelled && next) setStore(next);
      });
    };
    refresh();
    const unsub = subscribeDesktopMenuEvents({
      onSwitchHost: () => refresh(),
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  if (!isDesktopShell() || !store || store.hosts.length === 0) return null;

  const activeHostId = store.activeHostId ?? store.active_host_id ?? store.hosts[0]?.id ?? 'local';

  return (
    <select
      className="gv-select gv-topbar-secondary"
      aria-label="Desktop host profile"
      title="Switch Desktop Host Profile"
      data-testid="desktop-host-switcher"
      style={{ maxWidth: 160, fontSize: 12, padding: '3px 6px' }}
      disabled={switching}
      value={activeHostId}
      onChange={(e) => {
        const nextId = e.target.value;
        if (!nextId || nextId === activeHostId) return;
        setSwitching(true);
        void switchDesktopHost(nextId)
          .then((switched) => {
            if (switched) {
              setStore((prev) => (prev ? { ...prev, activeHostId: switched.id } : prev));
            }
          })
          .finally(() => setSwitching(false));
      }}
    >
      {store.hosts.map((host) => {
        const tier = host.routeTier ?? host.route_tier ?? 'local';
        return (
          <option key={host.id} value={host.id}>
            {host.label} [{tier}]
          </option>
        );
      })}
    </select>
  );
}
