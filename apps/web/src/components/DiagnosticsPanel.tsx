/** How the service does: what it runs with, who is connected, how fast it answers and which providers it leaves alone. */
import { Suspense, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { AlertTriangle, Copy, Cpu, HeartPulse, Radio, RefreshCw, Server } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import type { CopiedHome, SessionRecord } from '@goodvibes/contracts';
import { UNEXPECTED_ERRORS, unexpectedErrorTimes, type UnexpectedError } from '@goodvibes/contracts/unexpected-errors';
import { lazy } from '../lib/lazy-part.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { mayDoEverything, useRights } from '../lib/rights.ts';
import { useReadings } from '../lib/use-readings.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { CopiedHomeChoice } from './ClonedInstall.tsx';
import { Collapsible } from './Collapsible.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { Tab } from './Tab.tsx';

const ObservabilityOperatorPanel = lazy(() =>
  import('./ObservabilityOperatorPanel.tsx').then((m) => ({ default: m.ObservabilityOperatorPanel })),
);
const DaemonOpsPanel = lazy(() =>
  import('./DaemonOpsPanel.tsx').then((m) => ({ default: m.DaemonOpsPanel })),
);
const OidcAdminPanel = lazy(() =>
  import('./OidcAdminPanel.tsx').then((m) => ({ default: m.OidcAdminPanel })),
);

interface ServiceStatus {
  readonly version: string;
  readonly managedPolicy: { readonly organization: string; readonly withoutEffect?: string | undefined } | null;
  readonly vaultKeyStorage: { readonly storage: 'keychain' | 'file'; readonly backend?: string | undefined };
  readonly dbDiagnostics: { readonly integrityWarning: string | null };
  readonly failedBootModules?: Readonly<Record<string, string>> | undefined;
  readonly unexpectedErrors: readonly UnexpectedError[];
}

interface TransportMetrics {
  readonly ws: {
    readonly connectedClients: number;
    readonly subscribedClients: number;
    readonly memoizedSerializationHits: number;
    readonly memoizedSerializationMisses: number;
    readonly broadcastDeliveries: number;
  };
  readonly sseClients: number;
  readonly outboxWorker: {
    readonly runningEffects: number;
    readonly waitingApprovalEffects: number;
    readonly maxConcurrentEffects: number;
  };
}

interface PerfMetrics {
  readonly bootTiming: Readonly<Record<string, number>> & { readonly totalBootMs: number };
  readonly rpcLatency: {
    readonly byMethod?: Readonly<Record<string, {
      readonly count: number;
      readonly errors: number;
      readonly p50Ms: number;
      readonly p95Ms: number;
      readonly maxMs: number;
    }>> | undefined;
  };
}

interface ProviderHold {
  readonly provider: string;
  readonly status: string;
  readonly until: number;
  readonly reason?: string | undefined;
}

const BOOT_STEPS = [
  ['lockMs', 'making sure it runs only once'],
  ['vaultMs', 'opening the stored keys'],
  ['sqliteMs', 'opening the database'],
  ['modulesMs', 'starting the modules'],
  ['listenMs', 'opening its address'],
] as const;

const HOLD_REASONS: Readonly<Record<string, string>> = {
  rate_limited: 'Too many requests',
  auth_error: 'The key was refused',
  unavailable: 'Not available',
};

const SMALL = { fontSize: 12 } as const;

const ms = (value: number): string => `${value < 10 ? value.toFixed(1) : Math.round(value)} ms`;

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="gv-row-between" style={{ gap: 8 }}>
      <span className="gv-muted">{label}</span>
      <span style={{ textAlign: 'right' }}>{children}</span>
    </div>
  );
}

function Card({ icon, title, children }: { readonly icon: ReactNode; readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="gv-card">
      <div className="gv-row" style={{ marginBottom: 6 }}>{icon} <strong>{title}</strong></div>
      <div className="gv-dest-stack" style={{ gap: 4, ...SMALL }}>{children}</div>
    </div>
  );
}

function Overview({ client, connected, changes, readAgain }: {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  /** Changes when there is something new to say about the service. */
  readonly changes: number | undefined;
  /** Gets what reads all of this anew. */
  readonly readAgain: RefObject<() => Promise<unknown>>;
}) {
  const [status, setStatus] = useState<ServiceStatus>();
  const [transport, setTransport] = useState<TransportMetrics>();
  const [perf, setPerf] = useState<PerfMetrics>();
  const [holds, setHolds] = useState<readonly ProviderHold[]>();
  const { readings, read } = useReadings(client);

  const readStatus = (): Promise<void> => read('status', 'daemon.status', {}, setStatus);
  const readTransport = (): Promise<void> => read('transport', 'daemon.transport.metrics', {}, setTransport);
  const readPerf = (): Promise<void> => read('perf', 'daemon.perf.metrics', {}, setPerf);
  const readHolds = (): Promise<void> => read<{ readonly health: Readonly<Record<string, ProviderHold>> }>(
    'providers',
    'providers.health',
    {},
    ({ health }) => setHolds(Object.values(health).sort((a, b) => a.provider.localeCompare(b.provider))),
  );
  const refresh = (): Promise<unknown> => Promise.all([readStatus(), readTransport(), readPerf(), readHolds()]);
  useEffect(() => { readAgain.current = refresh; });

  useOnChange([client], () => {
    setStatus(undefined);
    setTransport(undefined);
    setPerf(undefined);
    setHolds(undefined);
  });

  useEffect(() => {
    if (client && connected) void refresh();
  }, [client, connected]);
  useOnChange([changes], () => void readStatus());

  if (!connected && !status) {
    return <div className="gv-card gv-muted" style={SMALL}>Not connected. This is shown as soon as the connection is there.</div>;
  }

  const failedModules = Object.entries(status?.failedBootModules ?? {});
  const writes = transport ? transport.ws.memoizedSerializationHits + transport.ws.memoizedSerializationMisses : 0;
  const calls = Object.entries(perf?.rpcLatency.byMethod ?? {}).sort(([, a], [, b]) => b.p95Ms - a.p95Ms);

  return (
    <>
      <Card icon={<Server size={14} />} title="The service">
        <LoadStatusLine reading={readings['status']} what="The state of the service" onLoad={() => void readStatus()} />
        {status && (
          <>
            <Fact label="Version">{status.version}</Fact>
            <Fact label="What unlocks your stored keys is kept">
              {status.vaultKeyStorage.storage === 'keychain'
                ? `in the keychain of the system${status.vaultKeyStorage.backend ? ` (${status.vaultKeyStorage.backend})` : ''}`
                : 'in a file that only your account can read'}
            </Fact>
            {status.managedPolicy && <Fact label="Rules are set by">{status.managedPolicy.organization}</Fact>}
            {status.managedPolicy?.withoutEffect && <div className="gv-banner-warn" role="alert">{status.managedPolicy.withoutEffect}</div>}
            {status.dbDiagnostics.integrityWarning && (
              <div className="gv-banner-warn" role="alert">The database is damaged: {status.dbDiagnostics.integrityWarning}</div>
            )}
            {failedModules.length > 0 && (
              <div className="gv-banner-warn" role="alert">
                <strong>{failedModules.length === 1 ? 'A module did not start' : `${failedModules.length} modules did not start`}</strong>
                {failedModules.map(([id, reason]) => <div key={id}>{id}: {reason}</div>)}
              </div>
            )}
          </>
        )}
      </Card>

      {status && (
        <Card icon={<AlertTriangle size={14} />} title={UNEXPECTED_ERRORS.title}>
          <div className="gv-muted">{status.unexpectedErrors.length === 0 ? UNEXPECTED_ERRORS.none : UNEXPECTED_ERRORS.about}</div>
          {status.unexpectedErrors.map((error) => (
            <div key={`${error.firstAt} ${error.message} ${error.trace}`} style={{ marginTop: 6 }}>
              <div style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{error.message}</div>
              <div className="gv-muted">{unexpectedErrorTimes(error)}</div>
              {error.trace && (
                <Collapsible name={`unexpectedError.${error.firstAt}`} title={UNEXPECTED_ERRORS.trace}>
                  <div className="gv-mono" style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', fontSize: 11.5 }}>{error.trace}</div>
                </Collapsible>
              )}
            </div>
          ))}
        </Card>
      )}

      <Card icon={<Radio size={14} />} title="Connections">
        <LoadStatusLine reading={readings['transport']} what="The connections" onLoad={() => void readTransport()} />
        {transport && (
          <>
            <Fact label="Apps connected">{transport.ws.connectedClients + transport.sseClients}</Fact>
            <Fact label="Of these, following what happens">{transport.ws.subscribedClients + transport.sseClients}</Fact>
            <Fact label="Changes sent to them">{transport.ws.broadcastDeliveries}</Fact>
            {writes > 0 && (
              <Fact label="Sent on without being written out again">
                {Math.round((transport.ws.memoizedSerializationHits / writes) * 100)}%
              </Fact>
            )}
            <Fact label="Replies that began by themselves">{transport.outboxWorker.runningEffects} of at most {transport.outboxWorker.maxConcurrentEffects} at a time</Fact>
            <Fact label="Replies waiting for you">{transport.outboxWorker.waitingApprovalEffects}</Fact>
          </>
        )}
      </Card>

      <Card icon={<Cpu size={14} />} title="Speed">
        <LoadStatusLine reading={readings['perf']} what="The times" onLoad={() => void readPerf()} />
        {perf && (
          <>
            <Fact label="Time to start">{ms(perf.bootTiming.totalBootMs)}</Fact>
            <div className="gv-muted">
              {BOOT_STEPS.map(([step, label]) => `${label} ${ms(perf.bootTiming[step] ?? 0)}`).join(' · ')}
            </div>
            {calls.length > 0 && (
              <div className="gv-long-list" style={{ maxHeight: 320, marginTop: 4 }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}>
                  <thead>
                    <tr className="gv-muted">
                      <th scope="col" style={{ textAlign: 'left', fontWeight: 400, minWidth: 140 }}>What an app asked for</th>
                      <th scope="col" style={NUMBER}>Times</th>
                      <th scope="col" style={NUMBER}>Failed</th>
                      <th scope="col" style={NUMBER}>Half of them within</th>
                      <th scope="col" style={NUMBER}>95% within</th>
                      <th scope="col" style={NUMBER}>Longest</th>
                    </tr>
                  </thead>
                  <tbody>
                    {calls.map(([method, call]) => (
                      <tr key={method} data-row={method}>
                        <td className="gv-mono" style={{ overflowWrap: 'anywhere' }}>{method}</td>
                        <td style={NUMBER}>{call.count}</td>
                        <td style={NUMBER}>{call.errors}</td>
                        <td style={NUMBER}>{ms(call.p50Ms)}</td>
                        <td style={NUMBER}>{ms(call.p95Ms)}</td>
                        <td style={NUMBER}>{ms(call.maxMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </Card>

      <Card icon={<HeartPulse size={14} />} title="Providers that are left alone for now">
        <LoadStatusLine reading={readings['providers']} what="The state of the providers" onLoad={() => void readHolds()} />
        {holds?.length === 0 && <div className="gv-muted">None. Every provider is used as chosen.</div>}
        {holds?.map((hold) => (
          <div key={hold.provider}>
            <Fact label={hold.provider}>
              {HOLD_REASONS[hold.status] ?? 'Not answering as it should'}, tried again at {new Date(hold.until).toLocaleTimeString()}
            </Fact>
            {hold.reason && <div style={{ overflowWrap: 'anywhere' }}>{hold.reason === 'billing' ? 'The account has no credit left.' : hold.reason}</div>}
          </div>
        ))}
      </Card>
    </>
  );
}

const NUMBER = { textAlign: 'right', fontWeight: 400, whiteSpace: 'nowrap', paddingLeft: 10 } as const;

export function DiagnosticsPanel({ client, connected, sessions, listChanges, copiedHome, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly sessions: readonly SessionRecord[];
  readonly listChanges: ClientRuntimeState['listChanges'];
  readonly copiedHome: CopiedHome | undefined;
  readonly onNotify: Notify;
}) {
  const [chosen, setPart] = usePlaceState<'overview' | 'observe' | 'ops' | 'oidc'>('diagnostics', 'overview');
  const isEverythingHere = mayDoEverything(useRights());
  const part = chosen === 'oidc' && !isEverythingHere ? 'overview' : chosen;
  const [isRefreshing, setIsRefreshing] = useState(false);
  const readAgain = useRef<() => Promise<unknown>>(async () => undefined);

  return (
    <div className="gv-dest-stack">
      {/* As high without "Refresh" as with it */}
      <div className="gv-row-wrap" style={{ minHeight: 30 }}>
        {([
          ['overview', 'Overview'],
          ['observe', 'Measurements and decisions'],
          ['ops', 'Service and power'],
          ['oidc', 'Single sign-on'],
        ] as const).filter(([id]) => id !== 'oidc' || isEverythingHere).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`gv-btn ${part === id ? 'gv-btn-accent' : ''}`}
            aria-pressed={part === id}
            onClick={() => setPart(id)}
          >
            {label}
          </button>
        ))}
        {part === 'overview' && (
          <button
            type="button"
            className="gv-icon-btn"
            style={{ marginLeft: 'auto' }}
            aria-label="Refresh"
            title={isRefreshing ? 'Loading…' : 'Refresh'}
            disabled={!client || !connected || isRefreshing}
            onClick={() => {
              setIsRefreshing(true);
              void readAgain.current().finally(() => setIsRefreshing(false));
            }}
          >
            <RefreshCw size={13} />
          </button>
        )}
      </div>
      <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>
        <Tab id="overview" shown={part}>
          {copiedHome && (
            <Card icon={<Copy size={14} />} title="Copied installation">
              <CopiedHomeChoice client={client} copiedHome={copiedHome} isConnected={connected} onNotify={onNotify} />
            </Card>
          )}
          <Overview client={client} connected={connected} changes={listChanges?.diagnostics} readAgain={readAgain} />
        </Tab>
        <Tab id="observe" shown={part}><ObservabilityOperatorPanel client={client} connected={connected} sessions={sessions} onNotify={onNotify} /></Tab>
        <Tab id="ops" shown={part}><DaemonOpsPanel client={client} connected={connected} listChanges={listChanges} onNotify={onNotify} /></Tab>
        <Tab id="oidc" shown={part}><OidcAdminPanel client={client} connected={connected} onNotify={onNotify} /></Tab>
      </Suspense>
    </div>
  );
}
