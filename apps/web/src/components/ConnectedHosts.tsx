/** The computers this app is or can be connected with: how it reaches each, how it stands, and switching between them. */
import { Fragment } from 'react';
import type { EnvironmentPoolRecord, RouteKind } from '@goodvibes/client-runtime';
import { WARNING } from './FormField.tsx';

const WAY: Readonly<Record<RouteKind, string>> = {
  loopback: 'on this computer',
  lan: 'in your network',
  tailnet: 'over Tailscale',
  public: 'over the internet',
  ssh: 'over SSH',
  relay: 'over the relay',
};

function hostLine({ activeRoute, routes, connected, connection, powerState }: EnvironmentPoolRecord): string {
  const route = activeRoute ?? routes[0];
  const stands = connected ? 'connected'
    : powerState === 'sleeping' ? 'asleep'
      : powerState === 'offline' ? "doesn't answer"
        : connection === 'disconnected' ? 'not connected' : 'connecting…';
  return route ? `${stands}, ${WAY[route.kind]}` : stands;
}

export function ConnectedHosts({ hosts, currentId, onSwitch, onDisconnect }: {
  readonly hosts: readonly EnvironmentPoolRecord[];
  /** The one the app shows. */
  readonly currentId: string | undefined;
  readonly onSwitch?: ((id: string) => void) | undefined;
  readonly onDisconnect?: ((id: string) => void) | undefined;
}) {
  return (
    <div className="gv-card" data-testid="connected-hosts">
      <strong>Computers this app is connected with</strong>
      {hosts.map((host) => {
        const { environmentId: id, connected, lastError } = host;
        const name = host.label ?? id;
        const isAway = host.powerState === 'sleeping' || host.powerState === 'offline';
        return (
          <Fragment key={id}>
            <div className="gv-row-between" data-row={id} style={{ fontSize: 12 }}>
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><strong>{name}</strong> <span className="gv-muted">{hostLine(host)}</span></span>
              {id === currentId ? <span className="gv-pill gv-pill-ok">shown now</span> : (
                <span className="gv-row-wrap" style={{ justifyContent: 'flex-end' }}>
                  <button type="button" className="gv-btn" disabled={isAway || !onSwitch} onClick={() => onSwitch?.(id)}>Switch to it</button>
                  {connected && onDisconnect && <button type="button" className="gv-btn" aria-label={`Disconnect ${name}`} onClick={() => onDisconnect(id)}>Disconnect</button>}
                </span>
              )}
            </div>
            {lastError && !connected && <div style={WARNING}>{lastError.message}</div>}
          </Fragment>
        );
      })}
    </div>
  );
}
