import { formatRouteTierBadge } from '@goodvibes/client-runtime/hosts';
import { goToHost, useHostsView } from '../lib/desktop-hosts.ts';

/** The computer this window is on, and the way to the others. */
export function DesktopHostSwitcher() {
  const { hosts, shownId, callingId } = useHostsView();
  if (hosts.length === 0) return null;
  const calling = hosts.find(({ id }) => id === callingId);
  return (
    <select
      className="gv-select gv-topbar-secondary"
      aria-label="Host"
      title={calling ? `Calling ${calling.label}…` : 'The computer this window is on'}
      data-testid="desktop-host-switcher"
      style={{ maxWidth: 160, fontSize: 12, padding: '3px 24px 3px 6px' }}
      aria-busy={calling !== undefined}
      value={shownId ?? ''}
      onChange={({ target }) => {
        if (target.value) goToHost(target.value);
      }}
    >
      {shownId === undefined && <option value="">Another connection</option>}
      {hosts.map((host) => (
        <option key={host.id} value={host.id}>
          {host.id === callingId ? `Calling ${host.label}…` : `${host.label} [${formatRouteTierBadge(host.routeTier)}]`}
        </option>
      ))}
    </select>
  );
}
