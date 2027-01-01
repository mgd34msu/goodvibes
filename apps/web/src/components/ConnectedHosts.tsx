/** The computers this app is or can be connected with: how it reaches each, how it stands, switching between them and naming them. */
import { MACHINE_GROUP_WORDS as WORDS, saidOfNewName, type EnvironmentPoolRecord, type RouteKind } from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-state.ts';
import { nameMachine, type Machine } from '../lib/pooled-machines.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { WARNING } from './FormField.tsx';
import { RenameField } from './RenameField.tsx';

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

function HostRow({ host, isCurrent, onSwitch, onDisconnect, onName }: {
  readonly host: Machine;
  /** The app shows it. */
  readonly isCurrent: boolean;
  readonly onSwitch: ((id: string) => void) | undefined;
  readonly onDisconnect: ((id: string) => void) | undefined;
  readonly onName: (typed: string) => void;
}) {
  const { environmentId: id, machineId, connected, lastError, isNamedHere, powerState } = host;
  const [newName, setNewName] = usePlaceState<string | undefined>(`typed.hosts.name ${machineId}`, undefined);
  const name = host.label ?? id;
  const isAway = powerState === 'sleeping' || powerState === 'offline';
  return (
    <div className="gv-dest-stack" data-row={machineId} style={{ gap: 4 }}>
      <div className="gv-row-between" style={{ fontSize: 12 }}>
        <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><strong>{name}</strong> <span className="gv-muted">{hostLine(host)}</span></span>
        <span className="gv-row-wrap" style={{ justifyContent: 'flex-end' }}>
          {isCurrent ? <span className="gv-pill gv-pill-ok">shown now</span> : (
            <>
              <button type="button" className="gv-btn" disabled={isAway || !onSwitch} onClick={() => onSwitch?.(id)}>Switch to it</button>
              {connected && onDisconnect && <button type="button" className="gv-btn" aria-label={`Disconnect ${name}`} onClick={() => onDisconnect(id)}>Disconnect</button>}
            </>
          )}
          {isNamedHere && newName === undefined && (
            <button type="button" className="gv-btn" aria-label={`Rename ${name}`} onClick={() => setNewName(name)}>{WORDS.rename}</button>
          )}
        </span>
      </div>
      {isNamedHere && newName !== undefined && (
        <RenameField
          of={name}
          help="Only this app calls it that. Leave this empty to take away the name you gave it."
          typed={newName}
          onType={setNewName}
          onSave={() => {
            onName(newName);
            setNewName(undefined);
          }}
        />
      )}
      {lastError && !connected && <div style={WARNING}>{lastError.message}</div>}
    </div>
  );
}

export function ConnectedHosts({ hosts, currentId, onSwitch, onDisconnect, onNotify }: {
  readonly hosts: readonly Machine[];
  /** The one the app shows. */
  readonly currentId: string | undefined;
  readonly onSwitch?: ((id: string) => void) | undefined;
  readonly onDisconnect?: ((id: string) => void) | undefined;
  readonly onNotify: Notify;
}) {
  const name = (host: Machine, typed: string): void => {
    const now = nameMachine(host, typed, hosts.flatMap(({ machineId, label }) => (machineId === host.machineId || !label ? [] : [label])));
    onNotify(now === undefined ? 'It has no name of yours any more.' : saidOfNewName(host.label ?? '', now), 'success');
  };
  return (
    <div className="gv-card" data-testid="connected-hosts">
      <strong>Computers this app is connected with</strong>
      {hosts.map((host) => (
        <HostRow
          key={host.machineId}
          host={host}
          isCurrent={host.environmentId === currentId}
          onSwitch={onSwitch}
          onDisconnect={onDisconnect}
          onName={(typed) => name(host, typed)}
        />
      ))}
    </div>
  );
}
