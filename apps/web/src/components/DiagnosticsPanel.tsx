import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Activity, Cpu, HeartPulse, Radio, RefreshCw, ShieldCheck } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { lazy } from '../lib/lazy-part.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';

const ObservabilityOperatorPanel = lazy(() =>
  import('./ObservabilityOperatorPanel.tsx').then((m) => ({ default: m.ObservabilityOperatorPanel })),
);
const DaemonOpsPanel = lazy(() =>
  import('./DaemonOpsPanel.tsx').then((m) => ({ default: m.DaemonOpsPanel })),
);
const OidcAdminPanel = lazy(() =>
  import('./OidcSsoControls.tsx').then((m) => ({ default: m.OidcAdminPanel })),
);

interface DaemonStatusSnapshot {
  readonly ok?: boolean | undefined;
  readonly version?: string | undefined;
  readonly cursor?: number | undefined;
  readonly allowThirdPartyPlugins?: boolean | undefined;
  readonly managedPolicy?: {
    readonly active?: boolean | undefined;
    readonly source?: string | undefined;
    readonly path?: string | undefined;
  } | undefined;
  readonly vaultKeyStorage?: {
    readonly backend?: string | undefined;
    readonly locked?: boolean | undefined;
    readonly path?: string | undefined;
  } | undefined;
  readonly failedBootModules?: Readonly<Record<string, string>> | undefined;
}

interface TransportMetricsSnapshot {
  readonly ws?: {
    readonly connectedClients?: number | undefined;
    readonly subscribedClients?: number | undefined;
    readonly memoizedSerializationHits?: number | undefined;
    readonly memoizedSerializationMisses?: number | undefined;
    readonly broadcastDeliveries?: number | undefined;
  } | undefined;
  readonly sseClients?: number | undefined;
  readonly wsOutboxes?: number | undefined;
  readonly wsEventsDropped?: number | undefined;
  readonly outboxWorker?: {
    readonly maxConcurrentEffects?: number | undefined;
    readonly activeEffects?: number | undefined;
    readonly processedCount?: number | undefined;
    readonly deadLetterCount?: number | undefined;
  } | undefined;
}

interface RpcLatencyMetric {
  readonly method: string;
  readonly count: number;
  readonly p50Ms?: number | undefined;
  readonly p95Ms?: number | undefined;
  readonly maxMs?: number | undefined;
}

interface PerfMetricsSnapshot {
  readonly bootMs?: number | undefined;
  readonly bootPhases?: Readonly<Record<string, number>> | undefined;
  readonly uptimeMs?: number | undefined;
  readonly rpcLatencies?: readonly RpcLatencyMetric[] | undefined;
  readonly rpc?: Readonly<Record<string, { readonly count?: number; readonly p50Ms?: number; readonly p95Ms?: number; readonly maxMs?: number }>> | undefined;
}

interface ProviderHealthEntry {
  readonly providerId: string;
  readonly status: string;
  readonly detail: string;
  readonly until?: string | undefined;
}

function parseProviderHealthEntries(raw: unknown): ProviderHealthEntry[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const rec = raw as Record<string, unknown>;
  const out: ProviderHealthEntry[] = [];
  for (const [providerId, val] of Object.entries(rec)) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
    const obj = val as Record<string, unknown>;
    const status = typeof obj['status'] === 'string'
      ? obj['status']
      : typeof obj['reason'] === 'string'
        ? obj['reason']
        : typeof obj['state'] === 'string'
          ? obj['state']
          : 'degraded';
    const detail = typeof obj['message'] === 'string'
      ? obj['message']
      : typeof obj['error'] === 'string'
        ? obj['error']
        : typeof obj['lastError'] === 'string'
          ? obj['lastError']
          : status;
    const rawUntil = obj['cooldownUntil'] ?? obj['until'] ?? obj['retryAfter'];
    const until = typeof rawUntil === 'number' && Number.isFinite(rawUntil)
      ? new Date(rawUntil).toLocaleTimeString()
      : typeof rawUntil === 'string' && rawUntil.trim()
        ? rawUntil.trim()
        : undefined;
    out.push({ providerId, status, detail, ...(until ? { until } : {}) });
  }
  return out.sort((a, b) => a.providerId.localeCompare(b.providerId));
}

function extractRpcLatencies(perf: PerfMetricsSnapshot | null): RpcLatencyMetric[] {
  if (!perf) return [];
  if (Array.isArray(perf.rpcLatencies)) {
    return [...perf.rpcLatencies]
      .filter((row) => typeof row.method === 'string')
      .sort((a, b) => (b.p95Ms ?? 0) - (a.p95Ms ?? 0));
  }
  if (perf.rpc && typeof perf.rpc === 'object') {
    return Object.entries(perf.rpc)
      .map(([method, stats]) => ({
        method,
        count: typeof stats?.count === 'number' ? stats.count : 0,
        p50Ms: typeof stats?.p50Ms === 'number' ? stats.p50Ms : undefined,
        p95Ms: typeof stats?.p95Ms === 'number' ? stats.p95Ms : undefined,
        maxMs: typeof stats?.maxMs === 'number' ? stats.maxMs : undefined,
      }))
      .sort((a, b) => (b.p95Ms ?? 0) - (a.p95Ms ?? 0));
  }
  return [];
}

export function DiagnosticsPanel(props: {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
}) {
  const { client, connected, onNotify } = props;
  const [loading, setLoading] = useState(false);
  const [statusData, setStatusData] = useState<DaemonStatusSnapshot | null>(null);
  const [healthData, setHealthData] = useState<DaemonStatusSnapshot | null>(null);
  const [transportData, setTransportData] = useState<TransportMetricsSnapshot | null>(null);
  const [perfData, setPerfData] = useState<PerfMetricsSnapshot | null>(null);
  const [perfUnsupported, setPerfUnsupported] = useState(false);
  const [providerHealth, setProviderHealth] = useState<readonly ProviderHealthEntry[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [diagSubTab, setDiagSubTab] = useState<'overview' | 'observe' | 'ops' | 'oidc'>('overview');
  const reqGenRef = useRef(0);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;

  const refresh = useCallback(async () => {
    const reqClient = client;
    if (!reqClient || !connected) return;
    const gen = ++reqGenRef.current;
    setLoading(true);
    setLoadError(null);
    setPerfUnsupported(false);
    try {
      const [statusRes, healthRes, transportRes, perfRes, provHealthRes] = await Promise.all([
        reqClient.call<DaemonStatusSnapshot>('daemon.status', {}).catch(() => null),
        reqClient.call<DaemonStatusSnapshot>('daemon.health', {}).catch(() => null),
        reqClient.call<TransportMetricsSnapshot>('daemon.transport.metrics', {}).catch(() => null),
        reqClient
          .call<PerfMetricsSnapshot>('daemon.perf.metrics', {})
          .then((data) => ({ supported: true as const, data }))
          .catch((err) => ({
            supported: !isRpcNotFound(err),
            data: null,
          })),
        reqClient.call<{ health?: unknown }>('providers.health', {}).catch(() => ({ health: {} })),
      ]);
      if (reqGenRef.current !== gen || activeClientRef.current !== reqClient) return;
      setStatusData(statusRes);
      setHealthData(healthRes);
      setTransportData(transportRes);
      setPerfData(perfRes.data);
      setPerfUnsupported(!perfRes.supported);
      setProviderHealth(parseProviderHealthEntries(provHealthRes?.health));
    } catch (err) {
      if (reqGenRef.current !== gen || activeClientRef.current !== reqClient) return;
      const msg = errMsg(err);
      setLoadError(msg);
      onNotify?.(msg, 'error');
    } finally {
      if (reqGenRef.current === gen && activeClientRef.current === reqClient) {
        setLoading(false);
      }
    }
  }, [client, connected, onNotify]);

  useEffect(() => {
    reqGenRef.current += 1;
    setStatusData(null);
    setHealthData(null);
    setTransportData(null);
    setPerfData(null);
    setPerfUnsupported(false);
    setProviderHealth([]);
    setLoadError(null);
    if (client && connected) {
      void refresh();
    }
  }, [client, connected, refresh]);

  const effectiveStatus = healthData ?? statusData;
  const ws = transportData?.ws;
  const hitCount = ws?.memoizedSerializationHits ?? 0;
  const missCount = ws?.memoizedSerializationMisses ?? 0;
  const hitRatio = hitCount + missCount > 0
    ? `${Math.round((hitCount / (hitCount + missCount)) * 100)}%`
    : 'n/a';
  const rpcLatencies = extractRpcLatencies(perfData);
  const failedModules = effectiveStatus?.failedBootModules
    ? Object.entries(effectiveStatus.failedBootModules)
    : [];

  return (
    <div className="gv-dest-stack">
      <div className="gv-row-between" style={{ flexWrap: 'wrap', gap: 6 }}>
        <div className="gv-row">
          <Activity size={15} />
          <strong>Live Daemon Diagnostics &amp; Health</strong>
        </div>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          {([
            ['overview', 'Overview'],
            ['observe', 'Observability & Decisions'],
            ['ops', 'Daemon Ops & Power'],
            ['oidc', 'OIDC SSO'],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`gv-btn ${diagSubTab === id ? 'gv-btn-accent' : ''}`}
              onClick={() => setDiagSubTab(id)}
            >
              {label}
            </button>
          ))}
          <button
            type="button"
            className="gv-btn"
            disabled={!client || !connected || loading}
            onClick={() => void refresh()}
          >
            <RefreshCw size={12} /> {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {diagSubTab === 'observe' && (
        <Suspense fallback={<div className="gv-lazy-fallback">Loading Observability &amp; Decisions…</div>}>
          <ObservabilityOperatorPanel client={client} connected={connected} onNotify={onNotify} />
        </Suspense>
      )}

      {diagSubTab === 'ops' && (
        <Suspense fallback={<div className="gv-lazy-fallback">Loading Daemon Ops &amp; Power…</div>}>
          <DaemonOpsPanel client={client} connected={connected} onNotify={onNotify} />
        </Suspense>
      )}

      {diagSubTab === 'oidc' && (
        <Suspense fallback={<div className="gv-lazy-fallback">Loading OIDC SSO Controls…</div>}>
          <OidcAdminPanel client={client} connected={connected} onNotify={onNotify} />
        </Suspense>
      )}

      {diagSubTab === 'overview' && (
      <>

      {!connected && (
        <div className="gv-card gv-muted" style={{ fontSize: 12 }}>
          Connect to a GoodVibes daemon to inspect live health, transport metrics, RPC latencies, and provider holds.
        </div>
      )}

      {loadError && (
        <div className="gv-banner-warn" style={{ fontSize: 12 }}>
          Diagnostics error: {loadError}
        </div>
      )}

      {/* Daemon Status & Health */}
      <div className="gv-card">
        <div className="gv-row-between" style={{ marginBottom: 6 }}>
          <span className="gv-row"><ShieldCheck size={14} /> <strong>Daemon Status &amp; Security Posture</strong></span>
          {effectiveStatus && (
            <span className={`gv-pill ${effectiveStatus.ok ? 'gv-pill-ok' : 'gv-pill-warn'}`}>
              {effectiveStatus.ok ? 'healthy' : 'degraded'}
            </span>
          )}
        </div>
        {effectiveStatus ? (
          <div className="gv-dest-stack" style={{ gap: 4, fontSize: 12 }}>
            <div className="gv-row-between">
              <span className="gv-muted">Version</span>
              <code className="gv-mono">{effectiveStatus.version ?? 'unknown'}</code>
            </div>
            <div className="gv-row-between">
              <span className="gv-muted">Event Cursor</span>
              <code className="gv-mono">{effectiveStatus.cursor ?? 0}</code>
            </div>
            <div className="gv-row-between">
              <span className="gv-muted">Vault Key Storage</span>
              <span className="gv-pill">{effectiveStatus.vaultKeyStorage?.backend ?? 'default'}</span>
            </div>
            <div className="gv-row-between">
              <span className="gv-muted">Managed Policy</span>
              <span className="gv-pill">{effectiveStatus.managedPolicy?.active ? (effectiveStatus.managedPolicy.source ?? 'active') : 'none'}</span>
            </div>
            {failedModules.length > 0 && (
              <div className="gv-banner-warn" style={{ marginTop: 4 }}>
                <strong>Failed Boot Modules ({failedModules.length}):</strong>
                {failedModules.map(([modId, reason]) => (
                  <div key={modId}><code>{modId}</code>: {reason}</div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="gv-muted" style={{ fontSize: 12 }}>{loading ? 'Loading daemon status…' : 'No status reported yet.'}</div>
        )}
      </div>

      {/* Transport & Fanout Metrics */}
      <div className="gv-card">
        <div className="gv-row" style={{ marginBottom: 6 }}>
          <Radio size={14} />
          <strong>Transport &amp; Event Fanout Metrics</strong>
        </div>
        {transportData ? (
          <div className="gv-dest-stack" style={{ gap: 4, fontSize: 12 }}>
            <div className="gv-row-between">
              <span className="gv-muted">WebSocket Clients (Connected / Subscribed)</span>
              <code className="gv-mono">{ws?.connectedClients ?? 0} / {ws?.subscribedClients ?? 0}</code>
            </div>
            <div className="gv-row-between">
              <span className="gv-muted">SSE Streams / WS Outboxes / Dropped Events</span>
              <code className="gv-mono">
                {transportData.sseClients ?? 0} / {transportData.wsOutboxes ?? 0} / {transportData.wsEventsDropped ?? 0}
              </code>
            </div>
            <div className="gv-row-between">
              <span className="gv-muted">Fanout Broadcasts / Serialization Cache Hit Rate</span>
              <code className="gv-mono">{ws?.broadcastDeliveries ?? 0} · {hitRatio}</code>
            </div>
            {transportData.outboxWorker && (
              <div className="gv-row-between">
                <span className="gv-muted">Outbox Worker (Active / Concurrency / Dead Letters)</span>
                <code className="gv-mono">
                  {transportData.outboxWorker.activeEffects ?? 0} / {transportData.outboxWorker.maxConcurrentEffects ?? 0} / {transportData.outboxWorker.deadLetterCount ?? 0}
                </code>
              </div>
            )}
          </div>
        ) : (
          <div className="gv-muted" style={{ fontSize: 12 }}>{loading ? 'Loading transport metrics…' : 'Transport metrics unavailable.'}</div>
        )}
      </div>

      {/* Boot Timing & RPC p95 Latencies */}
      <div className="gv-card">
        <div className="gv-row" style={{ marginBottom: 6 }}>
          <Cpu size={14} />
          <strong>Boot Timing &amp; RPC p95 Latencies</strong>
        </div>
        {perfUnsupported ? (
          <div className="gv-muted" style={{ fontSize: 12 }}>
            <code>daemon.perf.metrics</code> is not exposed by this daemon build (graceful fallback active).
          </div>
        ) : perfData ? (
          <div className="gv-dest-stack" style={{ gap: 6, fontSize: 12 }}>
            <div className="gv-row-between">
              <span className="gv-muted">Daemon Boot Time</span>
              <code className="gv-mono">{perfData.bootMs !== undefined ? `${Math.round(perfData.bootMs)} ms` : 'n/a'}</code>
            </div>
            {perfData.bootPhases && Object.keys(perfData.bootPhases).length > 0 && (
              <div className="gv-row-wrap" style={{ gap: 6 }}>
                {Object.entries(perfData.bootPhases).map(([phase, ms]) => (
                  <span key={phase} className="gv-pill gv-mono">
                    {phase}: {Math.round(ms)}ms
                  </span>
                ))}
              </div>
            )}
            {rpcLatencies.length > 0 ? (
              <div className="gv-long-list" style={{ gap: 3, marginTop: 4, maxHeight: 320 }}>
                <div className="gv-row-between gv-muted" style={{ fontSize: 11 }}>
                  <span>RPC Method</span>
                  <span>Calls · p50 · p95</span>
                </div>
                {rpcLatencies.map((row) => (
                  <div key={row.method} className="gv-row-between" style={{ fontSize: 11.5 }}>
                    <code className="gv-mono gv-truncate">{row.method}</code>
                    <code className="gv-mono">
                      {row.count} · {row.p50Ms !== undefined ? `${row.p50Ms.toFixed(1)}ms` : '-'} · {row.p95Ms !== undefined ? `${row.p95Ms.toFixed(1)}ms` : '-'}
                    </code>
                  </div>
                ))}
              </div>
            ) : (
              <div className="gv-muted">No RPC latency samples recorded yet.</div>
            )}
          </div>
        ) : (
          <div className="gv-muted" style={{ fontSize: 12 }}>{loading ? 'Loading performance metrics…' : 'No performance metrics yet.'}</div>
        )}
      </div>

      {/* Provider Health Holds */}
      <div className="gv-card">
        <div className="gv-row-between" style={{ marginBottom: 6 }}>
          <span className="gv-row"><HeartPulse size={14} /> <strong>Provider Health Holds</strong></span>
          <span className={`gv-pill ${providerHealth.length === 0 ? 'gv-pill-ok' : 'gv-pill-warn'}`}>
            {providerHealth.length === 0 ? 'all healthy' : `${providerHealth.length} hold${providerHealth.length === 1 ? '' : 's'}`}
          </span>
        </div>
        {providerHealth.length === 0 ? (
          <div className="gv-muted" style={{ fontSize: 12 }}>
            No active provider rate-limit, auth, or transient outage holds.
          </div>
        ) : (
          <div className="gv-dest-stack" style={{ gap: 6, fontSize: 12 }}>
            {providerHealth.map((entry) => (
              <div key={entry.providerId} className="gv-row-between" style={{ gap: 8 }}>
                <div className="gv-dest-stack" style={{ gap: 2, minWidth: 0 }}>
                  <strong>{entry.providerId}</strong>
                  <span className="gv-muted gv-truncate">{entry.detail}</span>
                </div>
                <div className="gv-row" style={{ gap: 4, flexShrink: 0 }}>
                  <span className="gv-pill gv-pill-warn">{entry.status}</span>
                  {entry.until && <span className="gv-pill gv-mono">until {entry.until}</span>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      </>
      )}
    </div>
  );
}
