import { useEffect, useRef, useState } from 'react';
import {
  Cloud,
  Globe,
  KeyRound,
  Link2,
  Mic,
  Network,
  Server,
  Terminal,
  Trash2,
} from 'lucide-react';
import {
  inferRouteKindFromUrl,
  type ClientRuntimeState,
  type EnvironmentPoolRecord,
  type GoodVibesClient,
  type RouteKind,
} from '@goodvibes/client-runtime';
import { PERMISSION_MODES, type PermissionMode } from '@goodvibes/contracts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';

export interface ClusterNodeRouteEntry {
  readonly id: string;
  readonly nodeId: string;
  readonly label: string;
  readonly url: string;
  readonly kind: RouteKind;
  readonly online: boolean;
  readonly draining: boolean;
  readonly awake?: boolean | undefined;
  readonly powerState?: string | undefined;
  readonly loadScore?: number | undefined;
  readonly relayPayload?: string | undefined;
  readonly rendezvousId?: string | undefined;
  readonly daemonStaticPub?: string | undefined;
  readonly relayCode?: string | undefined;
}

export interface ClusterPowerSummary {
  readonly active?: boolean | undefined;
  readonly powerSource?: string | undefined;
  readonly lowPower?: boolean | undefined;
  readonly blockedByBattery?: boolean | undefined;
  readonly keepAwakeState?: string | undefined;
  readonly keepAwakeHeld?: boolean | undefined;
  readonly backend?: string | undefined;
  readonly label: string;
}

export interface ClusterRoutesFetchResult {
  readonly available: boolean;
  readonly source: 'cluster.routes' | 'cluster.listNodes' | 'disabled';
  readonly routes: readonly ClusterNodeRouteEntry[];
  readonly power?: ClusterPowerSummary | undefined;
}

function parseTopLevelPowerStatus(raw: unknown): ClusterPowerSummary | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return { powerSource: raw.trim().toLowerCase(), label: raw.trim() };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const active = typeof obj['active'] === 'boolean' ? obj['active'] : undefined;
  const powerSource = typeof obj['powerSource'] === 'string' && obj['powerSource'].trim()
    ? obj['powerSource'].trim().toLowerCase()
    : undefined;
  const blockedByBattery = obj['blockedByBattery'] === true;
  const lowPower = obj['lowPower'] === true || obj['lowPowerMode'] === true || blockedByBattery;
  const backend = typeof obj['backend'] === 'string' && obj['backend'].trim() ? obj['backend'].trim() : undefined;
  const keepAwakeRec = obj['keepAwake'] && typeof obj['keepAwake'] === 'object' && !Array.isArray(obj['keepAwake'])
    ? (obj['keepAwake'] as Record<string, unknown>)
    : undefined;
  const keepAwakeHeld = typeof keepAwakeRec?.['held'] === 'boolean'
    ? keepAwakeRec['held']
    : active;
  const keepAwakeState = typeof keepAwakeRec?.['state'] === 'string' && keepAwakeRec['state'].trim()
    ? keepAwakeRec['state'].trim().toLowerCase()
    : keepAwakeHeld === true
      ? 'held'
      : undefined;

  const parts: string[] = [];
  if (powerSource === 'ac') parts.push('AC');
  else if (powerSource === 'battery') parts.push('Battery');
  else if (powerSource === 'ups') parts.push('UPS');
  else if (powerSource) parts.push(powerSource);
  if (blockedByBattery) parts.push('paused on battery');
  else if (lowPower) parts.push('low-power');
  if (keepAwakeState && keepAwakeState !== 'off') parts.push(`keep-awake: ${keepAwakeState}`);
  else if (keepAwakeHeld === true) parts.push('awake');
  const label = parts.length > 0 ? parts.join(' · ') : (active ? 'awake' : 'normal');
  return {
    ...(active !== undefined ? { active } : {}),
    ...(powerSource ? { powerSource } : {}),
    ...(lowPower ? { lowPower } : {}),
    ...(blockedByBattery ? { blockedByBattery } : {}),
    ...(keepAwakeState ? { keepAwakeState } : {}),
    ...(keepAwakeHeld !== undefined ? { keepAwakeHeld } : {}),
    ...(backend ? { backend } : {}),
    label,
  };
}

function normalizeUrlForCompare(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  try {
    const u = new URL(trimmed);
    const proto = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
    const path = u.pathname === '/ws' || u.pathname === '/ws/' ? '' : u.pathname.replace(/\/+$/, '');
    return `${proto}//${u.host.toLowerCase()}${path}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

const KNOWN_ROUTE_KINDS = new Set<RouteKind>(['loopback', 'lan', 'tailnet', 'public', 'ssh', 'relay']);

function normalizeRouteKind(raw: unknown, url: string): RouteKind {
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase() as RouteKind;
    if (KNOWN_ROUTE_KINDS.has(lower)) return lower;
  }
  return inferRouteKindFromUrl(url);
}

function normalizePowerState(raw: Record<string, unknown>): {
  readonly awake?: boolean | undefined;
  readonly powerState?: string | undefined;
} {
  const rawPower = typeof raw['powerState'] === 'string'
    ? raw['powerState'].trim().toLowerCase()
    : typeof raw['power'] === 'string'
      ? raw['power'].trim().toLowerCase()
      : undefined;
  const keepAwake = raw['keepAwake'] === true;
  const awake = typeof raw['awake'] === 'boolean'
    ? raw['awake']
    : keepAwake
      ? true
      : rawPower === 'awake' || rawPower === 'online' || rawPower === 'held'
        ? true
        : rawPower === 'asleep' || rawPower === 'sleeping' || rawPower === 'offline'
          ? false
          : undefined;
  const powerState = rawPower ?? (keepAwake ? 'keep-awake' : awake === true ? 'awake' : awake === false ? 'asleep' : undefined);
  return {
    ...(awake !== undefined ? { awake } : {}),
    ...(powerState ? { powerState } : {}),
  };
}

/**
 * Query multi-host cluster routes via `cluster.routes`, gracefully falling back to
 * `cluster.listNodes` (or returning `available: false` when `mod-cluster` is disabled).
 */
export async function fetchClusterNodeRoutes(
  client: Pick<GoodVibesClient, 'call'>,
): Promise<ClusterRoutesFetchResult> {
  try {
    const res = await client.call<{
      readonly nodeId?: string | undefined;
      readonly routes?: readonly Record<string, unknown>[] | undefined;
      readonly nodes?: readonly Record<string, unknown>[] | undefined;
      readonly power?: unknown;
    }>('cluster.routes', {});

    const topPower = parseTopLevelPowerStatus(res.power);
    const localNodeId = typeof res.nodeId === 'string' && res.nodeId.trim() ? res.nodeId.trim() : undefined;
    const out: ClusterNodeRouteEntry[] = [];
    const seen = new Set<string>();

    const pushEntry = (raw: Record<string, unknown>, idx: number, parent?: Record<string, unknown>): void => {
      const url = typeof raw['url'] === 'string' && raw['url'].trim()
        ? raw['url'].trim()
        : typeof raw['endpoint'] === 'string' && raw['endpoint'].trim()
          ? raw['endpoint'].trim()
          : typeof parent?.['endpoint'] === 'string' && parent['endpoint'].trim()
            ? parent['endpoint'].trim()
            : '';
      if (!url) return;
      const nodeId = typeof raw['nodeId'] === 'string' && raw['nodeId'].trim()
        ? raw['nodeId'].trim()
        : typeof raw['id'] === 'string' && raw['id'].trim()
          ? raw['id'].trim()
          : typeof parent?.['id'] === 'string' && parent['id'].trim()
            ? parent['id'].trim()
            : `node_${idx}`;
      const label = typeof raw['label'] === 'string' && raw['label'].trim()
        ? raw['label'].trim()
        : typeof raw['name'] === 'string' && raw['name'].trim()
          ? raw['name'].trim()
          : typeof parent?.['label'] === 'string' && parent['label'].trim()
            ? parent['label'].trim()
            : nodeId;
      const kind = normalizeRouteKind(raw['kind'] ?? raw['routeKind'] ?? raw['transport'], url);
      const id = typeof raw['id'] === 'string' && raw['id'].trim() ? raw['id'].trim() : `${nodeId}:${kind}:${url}`;
      const dedupKey = `${nodeId}:${kind}:${url}`;
      if (seen.has(dedupKey)) return;
      seen.add(dedupKey);
      const isLocalEntry = (localNodeId !== undefined && nodeId === localNodeId) || kind === 'loopback';
      const entryPower = normalizePowerState({ ...(parent ?? {}), ...raw });
      const power = (!entryPower.powerState && entryPower.awake === undefined && isLocalEntry && topPower)
        ? {
            ...(topPower.keepAwakeHeld !== undefined ? { awake: topPower.keepAwakeHeld } : topPower.active !== undefined ? { awake: topPower.active } : {}),
            powerState: topPower.blockedByBattery
              ? 'paused'
              : topPower.keepAwakeState && topPower.keepAwakeState !== 'off'
                ? topPower.keepAwakeState
                : topPower.powerSource ?? (topPower.active ? 'awake' : 'online'),
          }
        : entryPower;
      const online = typeof raw['online'] === 'boolean'
        ? raw['online']
        : typeof parent?.['online'] === 'boolean'
          ? parent['online']
          : true;
      const draining = raw['draining'] === true || parent?.['draining'] === true;
      const loadScore = typeof raw['loadScore'] === 'number'
        ? raw['loadScore']
        : typeof parent?.['loadScore'] === 'number'
          ? parent['loadScore']
          : undefined;
      const relayObj = raw['relay'] && typeof raw['relay'] === 'object' && !Array.isArray(raw['relay'])
        ? (raw['relay'] as Record<string, unknown>)
        : parent?.['relay'] && typeof parent['relay'] === 'object' && !Array.isArray(parent['relay'])
          ? (parent['relay'] as Record<string, unknown>)
          : undefined;
      const readRelayStr = (k: string): string | undefined => {
        const direct = raw[k] ?? relayObj?.[k] ?? parent?.[k];
        return typeof direct === 'string' && direct.trim().length > 0 ? direct.trim() : undefined;
      };
      const relayPayload = readRelayStr('relayPayload');
      const rendezvousId = readRelayStr('rendezvousId');
      const daemonStaticPub = readRelayStr('daemonStaticPub');
      const relayCode = readRelayStr('relayCode');
      out.push({
        id,
        nodeId,
        label,
        url,
        kind,
        online,
        draining,
        ...power,
        ...(loadScore !== undefined ? { loadScore } : {}),
        ...(relayPayload ? { relayPayload } : {}),
        ...(rendezvousId ? { rendezvousId } : {}),
        ...(daemonStaticPub ? { daemonStaticPub } : {}),
        ...(relayCode ? { relayCode } : {}),
      });
    };

    if (Array.isArray(res?.routes)) {
      res.routes.forEach((entry, idx) => {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          pushEntry(entry, idx);
        }
      });
    }
    if (Array.isArray(res?.nodes)) {
      res.nodes.forEach((node, idx) => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return;
        const nestedRoutes = Array.isArray(node['routes'])
          ? (node['routes'] as readonly unknown[]).filter(
              (r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && !Array.isArray(r)),
            )
          : undefined;
        if (nestedRoutes && nestedRoutes.length > 0) {
          nestedRoutes.forEach((r, rIdx) => pushEntry(r, idx * 10 + rIdx, node));
        } else {
          pushEntry(node, idx);
        }
      });
    }

    return {
      available: true,
      source: 'cluster.routes',
      routes: out,
      ...(topPower ? { power: topPower } : {}),
    };
  } catch (err) {
    if (!isRpcNotFound(err)) {
      throw err;
    }
  }

  try {
    const [listRes, powerRes] = await Promise.all([
      client.call<{
        nodes?: readonly {
          readonly id: string;
          readonly label: string;
          readonly endpoint: string;
          readonly loadScore: number;
          readonly draining: boolean;
          readonly online: boolean;
        }[];
      }>('cluster.listNodes', {}),
      client
        .call<{ active?: boolean; powerSource?: string; keepAwake?: { state?: string; held?: boolean } }>('power.status', {})
        .catch(() => null),
    ]);
    const localAwake = powerRes ? Boolean(powerRes.active || powerRes.keepAwake?.held) : undefined;
    const localPowerLabel = powerRes?.keepAwake?.state && powerRes.keepAwake.state !== 'off'
      ? powerRes.keepAwake.state
      : powerRes?.active
        ? 'awake'
        : undefined;
    const rawNodes = Array.isArray(listRes?.nodes) ? listRes.nodes : [];
    const mapped: ClusterNodeRouteEntry[] = [];
    for (const n of rawNodes) {
      if (!n || typeof n !== 'object') continue;
      const endpoint = typeof n.endpoint === 'string' ? n.endpoint.trim() : '';
      const nodeId = typeof n.id === 'string' ? n.id.trim() : '';
      if (!endpoint || !nodeId) continue;
      const label = typeof n.label === 'string' && n.label.trim() ? n.label.trim() : nodeId;
      const online = Boolean(n.online);
      const draining = Boolean(n.draining);
      const loadScore = typeof n.loadScore === 'number' ? n.loadScore : 0;
      const kind = inferRouteKindFromUrl(endpoint);
      const isLocal = kind === 'loopback';
      mapped.push({
        id: `${nodeId}:${kind}`,
        nodeId,
        label,
        url: endpoint,
        kind,
        online,
        draining,
        loadScore,
        ...(isLocal && localAwake !== undefined ? { awake: localAwake } : online ? { awake: true } : {}),
        ...(isLocal && localPowerLabel ? { powerState: localPowerLabel } : online ? { powerState: 'awake' } : { powerState: 'stale' }),
      });
    }
    const fallbackPower = parseTopLevelPowerStatus(powerRes);
    return {
      available: true,
      source: 'cluster.listNodes',
      routes: mapped,
      ...(fallbackPower ? { power: fallbackPower } : {}),
    };
  } catch (err) {
    if (isRpcNotFound(err)) {
      return { available: false, source: 'disabled', routes: [] };
    }
    throw err;
  }
}

export function ClusterRoutesCard(props: {
  readonly routes: readonly ClusterNodeRouteEntry[];
  readonly available: boolean;
  readonly power?: ClusterPowerSummary | undefined;
  readonly activeRouteUrl?: string | undefined;
  readonly poolEnvironments?: readonly EnvironmentPoolRecord[] | undefined;
  readonly activeEnvironmentId?: string | undefined;
  readonly title?: string | undefined;
  readonly onRefresh?: (() => void) | undefined;
  readonly onConnectRoute?: ((route: ClusterNodeRouteEntry) => void) | undefined;
  readonly onSelectEnvironment?: ((environmentId: string) => void) | undefined;
  readonly onDisconnectEnvironment?: ((environmentId: string) => void) | undefined;
}) {
  const poolEnvs = props.poolEnvironments ?? [];
  const poolById = new Map(poolEnvs.map((env) => [env.environmentId, env]));
  const liveConnectedCount = poolEnvs.filter((env) => env.connected).length;
  const renderPoolSection = () => {
    if (poolEnvs.length === 0) return null;
    return (
      <div
        data-pool-environments={poolEnvs.length}
        style={{
          marginTop: 8,
          paddingTop: 8,
          borderTop: '1px solid var(--border-subtle, rgba(255,255,255,0.08))',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        <div className="gv-row-between" style={{ fontSize: 12 }}>
          <strong>Live Host Pool ({liveConnectedCount}/{poolEnvs.length} connected)</strong>
        </div>
        {poolEnvs.map((env) => {
          const isActiveEnv = props.activeEnvironmentId === env.environmentId;
          const connTone = env.connected
            ? 'gv-pill-ok'
            : env.connection === 'connecting' || env.connection === 'reconnecting'
              ? 'gv-pill-warn'
              : '';
          const routePreview = env.activeRoute?.url ?? env.routes[0]?.url ?? 'no route';
          const routeKind = env.activeRoute?.kind ?? env.routes[0]?.kind;
          const cannotSwitch = env.powerState === 'sleeping' || env.powerState === 'offline';
          return (
            <div
              key={env.environmentId}
              className="gv-row-between"
              data-pool-env-id={env.environmentId}
              data-pool-env-connection={env.connection}
              style={{ fontSize: 12, gap: 8 }}
            >
              <div style={{ minWidth: 0 }}>
                <div>
                  <strong>{env.label ?? env.environmentId}</strong>
                  {env.label && env.label !== env.environmentId && (
                    <span className="gv-muted"> · {env.environmentId}</span>
                  )}
                </div>
                <div className="gv-muted gv-mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>
                  {routePreview}
                  {env.activeTransport ? ` (${env.activeTransport})` : ''}
                </div>
                {env.lastError && !env.connected && (
                  <div className="gv-muted" style={{ fontSize: 11, color: 'var(--warn, #e5a93b)' }}>
                    {env.lastError}
                  </div>
                )}
              </div>
              <div className="gv-row-wrap" style={{ gap: 4, flexShrink: 0, alignItems: 'center' }}>
                {routeKind && <span className="gv-pill">{routeKind}</span>}
                <span className={`gv-pill ${connTone}`}>{env.connection}</span>
                {env.powerState !== 'online' && (
                  <span className="gv-pill gv-pill-warn">{env.powerState}</span>
                )}
                {isActiveEnv ? (
                  <span className="gv-pill gv-pill-ok">Active</span>
                ) : (
                  <>
                    {props.onSelectEnvironment && (
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={cannotSwitch}
                        title={cannotSwitch ? `Host is ${env.powerState}` : undefined}
                        onClick={() => props.onSelectEnvironment?.(env.environmentId)}
                      >
                        {env.connected ? 'Focus' : 'Switch'}
                      </button>
                    )}
                    {env.connected && props.onDisconnectEnvironment && (
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={() => props.onDisconnectEnvironment?.(env.environmentId)}
                      >
                        Disconnect
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  if (!props.available) {
    return (
      <div className="gv-card" data-cluster-routes="disabled">
        <strong>{props.title ?? 'Multi-Host Cluster Routes'}</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          Cluster routing unavailable (enable <code>mod-cluster</code> in Infra &amp; Mesh to discover multi-host routes).
        </div>
        {renderPoolSection()}
      </div>
    );
  }
  const normalizedActive = props.activeRouteUrl ? normalizeUrlForCompare(props.activeRouteUrl) : null;
  const powerToneHeader = props.power?.lowPower || props.power?.blockedByBattery || props.power?.powerSource === 'battery'
    ? 'gv-pill-warn'
    : props.power?.keepAwakeHeld || props.power?.powerSource === 'ac'
      ? 'gv-pill-ok'
      : '';
  return (
    <div className="gv-card" data-cluster-routes="available">
      <div className="gv-row-between">
        <div className="gv-row-wrap" style={{ gap: 6, alignItems: 'center' }}>
          <strong>{props.title ?? `Multi-Host Cluster Routes (${props.routes.length})`}</strong>
          {props.power && (
            <span className={`gv-pill ${powerToneHeader}`} data-cluster-power={props.power.powerSource ?? 'unknown'}>
              Power: {props.power.label}
            </span>
          )}
        </div>
        {props.onRefresh && (
          <button type="button" className="gv-btn" onClick={props.onRefresh}>
            Refresh Routes
          </button>
        )}
      </div>
      {props.routes.length === 0 ? (
        <div className="gv-muted" style={{ fontSize: 12 }}>No cluster node routes discovered yet.</div>
      ) : (
        props.routes.map((r) => {
          const kindTone = r.kind === 'loopback' || r.kind === 'lan' || r.kind === 'tailnet'
            ? 'gv-pill-ok'
            : r.kind === 'relay'
              ? 'gv-pill-warn'
              : '';
          const powerBadge = r.powerState ?? (r.awake === true ? 'awake' : r.awake === false ? 'asleep' : r.online ? 'online' : 'stale');
          const powerTone = powerBadge === 'awake' || powerBadge === 'keep-awake' || powerBadge === 'held' || powerBadge === 'online'
            ? 'gv-pill-ok'
            : powerBadge === 'asleep' || powerBadge === 'stale' || powerBadge === 'paused'
              ? 'gv-pill-warn'
              : '';
          const poolRecord = poolById.get(r.nodeId);
          const isActive =
            (props.activeEnvironmentId !== undefined && props.activeEnvironmentId === r.nodeId && (normalizedActive === null || normalizeUrlForCompare(r.url) === normalizedActive))
            || (normalizedActive !== null && normalizeUrlForCompare(r.url) === normalizedActive);
          const isPoolStandbyConnected = !isActive && Boolean(poolRecord?.connected);
          return (
            <div key={r.id} className="gv-row-between" data-cluster-route-kind={r.kind} style={{ fontSize: 12, gap: 8 }}>
              <div style={{ minWidth: 0 }}>
                <div>
                  <strong>{r.label}</strong>
                  {r.loadScore !== undefined && <span className="gv-muted"> · load {r.loadScore}</span>}
                </div>
                <div className="gv-muted gv-mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>{r.url}</div>
              </div>
              <div className="gv-row-wrap" style={{ gap: 4, flexShrink: 0, alignItems: 'center' }}>
                <span className={`gv-pill ${kindTone}`}>{r.kind}</span>
                <span className={`gv-pill ${powerTone}`}>{powerBadge}</span>
                {poolRecord && !isActive && poolRecord.connection !== 'disconnected' && (
                  <span className={`gv-pill ${poolRecord.connected ? 'gv-pill-ok' : 'gv-pill-warn'}`}>
                    pool: {poolRecord.connection}
                  </span>
                )}
                {r.draining && <span className="gv-pill gv-pill-warn">draining</span>}
                {(props.onConnectRoute || (isPoolStandbyConnected && props.onSelectEnvironment)) && (
                  isActive ? (
                    <span className="gv-pill gv-pill-ok">Connected</span>
                  ) : isPoolStandbyConnected && props.onSelectEnvironment ? (
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => props.onSelectEnvironment?.(r.nodeId)}
                    >
                      Focus
                    </button>
                  ) : props.onConnectRoute ? (() => {
                    const hasRelayCreds = r.kind !== 'relay' || Boolean(r.relayPayload || (r.rendezvousId && r.daemonStaticPub && r.relayCode));
                    const switchDisabled = r.kind === 'relay' ? !hasRelayCreds : !r.online;
                    return (
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={switchDisabled}
                        title={r.kind === 'relay' && !hasRelayCreds ? 'Relay route requires a gvrelay1.* pairing payload (use Relay mode to connect)' : undefined}
                        onClick={() => props.onConnectRoute?.(r)}
                      >
                        {isPoolStandbyConnected ? 'Focus' : 'Switch'}
                      </button>
                    );
                  })() : null
                )}
              </div>
            </div>
          );
        })
      )}
      {renderPoolSection()}
    </div>
  );
}

export type InfraSubTab =
  | 'browser'
  | 'voice'
  | 'tailscale'
  | 'cloudflare'
  | 'ssh'
  | 'peers'
  | 'cluster'
  | 'onepassword';

const INFRA_MOD: Record<InfraSubTab, string> = {
  browser: 'mod-browser',
  voice: 'mod-voice',
  tailscale: 'mod-tailscale',
  cloudflare: 'mod-cloudflare',
  ssh: 'mod-ssh',
  peers: 'mod-peer-links',
  cluster: 'mod-cluster',
  onepassword: 'secrets-1password',
};

export function InfraView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeRouteUrl?: string | undefined;
  readonly poolEnvironments?: readonly EnvironmentPoolRecord[] | undefined;
  readonly activeEnvironmentId?: string | undefined;
  readonly onConnectClusterRoute?: ((route: ClusterNodeRouteEntry) => void) | undefined;
  readonly onClusterRoutesLoaded?: ((routes: readonly ClusterNodeRouteEntry[]) => void) | undefined;
  readonly onSelectEnvironment?: ((environmentId: string) => void) | undefined;
  readonly onDisconnectEnvironment?: ((environmentId: string) => void) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const {
    client,
    state,
    activeRouteUrl,
    poolEnvironments,
    activeEnvironmentId,
    onConnectClusterRoute,
    onClusterRoutesLoaded,
    onSelectEnvironment,
    onDisconnectEnvironment,
    onNotify,
  } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };
  const [tab, setTab] = useState<InfraSubTab>('browser');
  const [disabledMod, setDisabledMod] = useState<string | null>(null);

  // Browser
  const [browserUrl, setBrowserUrl] = useState('');
  const [pages, setPages] = useState<Array<{ pageId: string; url: string; title: string; textExcerpt: string }>>([]);

  // Voice
  const [voiceProviders, setVoiceProviders] = useState<Array<{ id: string; supportsStt: boolean; supportsTts: boolean; available: boolean }>>([]);
  const [ttsText, setTtsText] = useState('');
  const [ttsProvider, setTtsProvider] = useState('');
  const [ttsVoice, setTtsVoice] = useState('alloy');

  // Tailscale
  const [tsStatus, setTsStatus] = useState<{
    backendState?: string;
    self?: { online?: boolean; dnsName?: string; tailscaleIps?: string[] };
  } | null>(null);
  const [tsPeers, setTsPeers] = useState<Array<{ hostName?: string; dnsName?: string; online?: boolean }>>([]);
  const [tsPort, setTsPort] = useState('4878');

  // Cloudflare
  const [cfAccountId, setCfAccountId] = useState('');
  const [cfTunnels, setCfTunnels] = useState<Array<{ id: string; name: string; status: string }>>([]);
  const [cfTunnelName, setCfTunnelName] = useState('');

  // SSH
  const [sshHosts, setSshHosts] = useState<Array<{ id: string; label: string; host: string; port: number; username: string }>>([]);
  const [sshLabel, setSshLabel] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshUser, setSshUser] = useState('');
  const [sshCmdHostId, setSshCmdHostId] = useState('');
  const [sshCmd, setSshCmd] = useState('');
  const [sshOut, setSshOut] = useState('');

  // Peer Links
  const [peers, setPeers] = useState<Array<{ id: string; label: string; url: string; modeCeiling: string; enabled: boolean }>>([]);
  const [peerLabel, setPeerLabel] = useState('');
  const [peerUrl, setPeerUrl] = useState('');
  const [peerOrigin, setPeerOrigin] = useState('');
  const [peerCeiling, setPeerCeiling] = useState<PermissionMode>('ask');
  const [issuedPeerToken, setIssuedPeerToken] = useState('');

  // Cluster
  const [nodes, setNodes] = useState<Array<{ id: string; label: string; endpoint: string; loadScore: number; draining: boolean; online: boolean }>>([]);
  const [clusterRoutes, setClusterRoutes] = useState<readonly ClusterNodeRouteEntry[]>([]);
  const [clusterRoutesAvailable, setClusterRoutesAvailable] = useState(true);
  const [clusterPower, setClusterPower] = useState<ClusterPowerSummary | undefined>(undefined);
  const [nodeLabel, setNodeLabel] = useState('');
  const [nodeEndpoint, setNodeEndpoint] = useState('');
  const [nodeCaps, setNodeCaps] = useState('gpu,linux');

  // 1Password
  const [opVault, setOpVault] = useState('');
  const [opItems, setOpItems] = useState<Array<{ id: string; title: string; category?: string }>>([]);
  const [opRef, setOpRef] = useState('');
  const [opRefStatus, setOpRefStatus] = useState('');
  const [sshRunning, setSshRunning] = useState(false);
  const [creatingPeerLink, setCreatingPeerLink] = useState(false);
  const [ttsBusy, setTtsBusy] = useState(false);
  const loadGenRef = useRef(0);
  const ttsGenRef = useRef(0);
  const cfListGenRef = useRef(0);
  const sshExecGenRef = useRef(0);
  const opListGenRef = useRef(0);
  const opVerifyGenRef = useRef(0);
  const sshRunningRef = useRef(false);
  const creatingPeerLinkRef = useRef(false);
  const peerTokenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeTabRef = useRef<InfraSubTab>(tab);
  activeTabRef.current = tab;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;

  const clearIssuedPeerToken = (): void => {
    if (peerTokenTimerRef.current !== null) {
      clearTimeout(peerTokenTimerRef.current);
      peerTokenTimerRef.current = null;
    }
    setIssuedPeerToken('');
  };

  const showIssuedPeerToken = (token: string): void => {
    if (peerTokenTimerRef.current !== null) {
      clearTimeout(peerTokenTimerRef.current);
    }
    setIssuedPeerToken(token);
    peerTokenTimerRef.current = setTimeout(() => {
      peerTokenTimerRef.current = null;
      if (mountedRef.current) setIssuedPeerToken('');
    }, 300_000);
  };

  const stopActiveAudio = (): void => {
    if (activeAudioRef.current) {
      try {
        activeAudioRef.current.pause();
        activeAudioRef.current.src = '';
      } catch {
        // ignore audio cleanup failures
      }
      activeAudioRef.current = null;
    }
  };

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      hostGenRef.current += 1;
      loadGenRef.current += 1;
      ttsGenRef.current += 1;
      cfListGenRef.current += 1;
      sshExecGenRef.current += 1;
      opListGenRef.current += 1;
      opVerifyGenRef.current += 1;
      sshRunningRef.current = false;
      creatingPeerLinkRef.current = false;
      setSshRunning(false);
      setCreatingPeerLink(false);
      setTtsBusy(false);
      stopActiveAudio();
      clearIssuedPeerToken();
      setDisabledMod(null);
      setBrowserUrl('');
      setPages([]);
      setVoiceProviders([]);
      setTtsProvider('');
      setTsStatus(null);
      setTsPeers([]);
      setCfAccountId('');
      setCfTunnels([]);
      setCfTunnelName('');
      setSshHosts([]);
      setSshCmdHostId('');
      setSshCmd('');
      setSshOut('');
      setPeers([]);
      setPeerLabel('');
      setPeerUrl('');
      setPeerOrigin('');
      setNodes([]);
      setClusterRoutes([]);
      setClusterRoutesAvailable(true);
      setClusterPower(undefined);
      setOpVault('');
      setOpItems([]);
      setOpRef('');
      setOpRefStatus('');
      setConfirmAction(null);
    }
  }, [client]);

  const [confirmAction, setConfirmAction] = useState<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly danger?: boolean | undefined;
    readonly run: () => Promise<void>;
  } | null>(null);

  const runGuardedStepUp = async (
    method: string,
    params: Record<string, unknown>,
    onSuccess?: () => void | Promise<void>,
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      await callWithStepUp(method, params);
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      if (onSuccess) await onSuccess();
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostGenRef.current += 1;
      loadGenRef.current += 1;
      ttsGenRef.current += 1;
      cfListGenRef.current += 1;
      sshExecGenRef.current += 1;
      opListGenRef.current += 1;
      opVerifyGenRef.current += 1;
      sshRunningRef.current = false;
      creatingPeerLinkRef.current = false;
      if (peerTokenTimerRef.current !== null) {
        clearTimeout(peerTokenTimerRef.current);
        peerTokenTimerRef.current = null;
      }
      stopActiveAudio();
    };
  }, []);

  const loadCloudflareTunnels = async (accountId = cfAccountId.trim()): Promise<void> => {
    const reqClient = client;
    if (!reqClient || !accountId) return;
    const reqHostGen = hostGenRef.current;
    const reqGen = ++cfListGenRef.current;
    try {
      const res = await reqClient.call<{ tunnels: typeof cfTunnels }>('cloudflare.tunnels.list', { accountId });
      if (reqGen === cfListGenRef.current && activeTabRef.current === 'cloudflare' && isCurrentHost(reqClient, reqHostGen)) {
        setCfTunnels(res.tunnels ?? []);
      }
    } catch (err) {
      if (reqGen === cfListGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  const loadTab = async (expectedTab: InfraSubTab = tab): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient) return;
    if (activeTabRef.current !== expectedTab) return;
    const reqHostGen = hostGenRef.current;
    const targetTab = expectedTab;
    const reqGen = ++loadGenRef.current;
    setDisabledMod(null);
    try {
      if (targetTab === 'browser') {
        const res = await reqClient.call<{ pages: typeof pages }>('browser.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setPages(res.pages ?? []);
      } else if (targetTab === 'voice') {
        const res = await reqClient.call<{ providers: typeof voiceProviders }>('voice.providers', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        const providers = res.providers ?? [];
        setVoiceProviders(providers);
        setTtsProvider((prev) => (prev && providers.some((v) => v.supportsTts && v.id === prev) ? prev : ''));
      } else if (targetTab === 'tailscale') {
        const st = await reqClient.call<NonNullable<typeof tsStatus>>('tailscale.status', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setTsStatus(st);
        const pr = await reqClient.call<{ peers: typeof tsPeers }>('tailscale.peers', {}).catch(() => ({ peers: [] }));
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setTsPeers(pr.peers ?? []);
      } else if (targetTab === 'cloudflare') {
        const mods = await reqClient.call<{ modules: Array<{ id: string; enabled: boolean }> }>('modules.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        if (!mods.modules.find((m) => m.id === 'mod-cloudflare')?.enabled) setDisabledMod('mod-cloudflare');
      } else if (targetTab === 'ssh') {
        const res = await reqClient.call<{ hosts: typeof sshHosts }>('ssh.hosts.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        const hosts = res.hosts ?? [];
        setSshHosts(hosts);
        setSshCmdHostId((prev) => (prev && hosts.some((h) => h.id === prev) ? prev : (hosts[0]?.id ?? '')));
      } else if (targetTab === 'peers') {
        const res = await reqClient.call<{ links: typeof peers }>('peers.listLinks', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setPeers(res.links ?? []);
      } else if (targetTab === 'cluster') {
        const [nodesRes, routesRes] = await Promise.all([
          reqClient.call<{ nodes: typeof nodes }>('cluster.listNodes', {}),
          fetchClusterNodeRoutes(reqClient).catch(() => ({ available: false, source: 'disabled' as const, routes: [] })),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setNodes(nodesRes.nodes ?? []);
        setClusterRoutes(routesRes.routes);
        setClusterRoutesAvailable(routesRes.available);
        setClusterPower('power' in routesRes ? routesRes.power : undefined);
        if (routesRes.available) {
          onClusterRoutesLoaded?.(routesRes.routes);
        }
      } else if (targetTab === 'onepassword') {
        const mods = await reqClient.call<{ modules: Array<{ id: string; enabled: boolean }> }>('modules.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        if (!mods.modules.find((m) => m.id === 'secrets-1password')?.enabled) setDisabledMod('secrets-1password');
      }
    } catch (err) {
      if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
      if (isRpcNotFound(err)) setDisabledMod(INFRA_MOD[targetTab]);
      else notifyRpcErr(err);
    }
  };

  useEffect(() => {
    setConfirmAction(null);
    ttsGenRef.current += 1;
    cfListGenRef.current += 1;
    sshExecGenRef.current += 1;
    opListGenRef.current += 1;
    opVerifyGenRef.current += 1;
    // Unconditionally clear in-flight TTS and SSH locks whenever their generation counters
    // advance on tab switch or reconnect so buttons never wedge permanently disabled (H7).
    sshRunningRef.current = false;
    setSshRunning(false);
    setTtsBusy(false);
    if (tab !== 'voice') {
      stopActiveAudio();
    }
    if (tab !== 'peers') {
      clearIssuedPeerToken();
    }
    if (state.connection === 'connected') void loadTab();
    return () => {
      loadGenRef.current += 1;
    };
  }, [tab, state.connection, client]);

  const parsedTsPort = tsPort.trim() ? Number(tsPort) : NaN;
  const tsPortValid = Number.isInteger(parsedTsPort) && parsedTsPort >= 1 && parsedTsPort <= 65535;

  const enableMod = async (modId: string): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      await callWithStepUp('modules.setEnabled', { moduleId: modId, enabled: true });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify(`Enabled ${modId}`, 'success');
      await loadTab();
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  return (
    <div className="gv-dest-stack">
      <div className="gv-row-wrap">
        {([
          ['browser', 'Browser', Globe],
          ['voice', 'Voice', Mic],
          ['tailscale', 'Tailscale', Network],
          ['cloudflare', 'Cloudflare', Cloud],
          ['ssh', 'SSH Hosts', Terminal],
          ['peers', 'Peer Links', Link2],
          ['cluster', 'Cluster', Server],
          ['onepassword', '1Password', KeyRound],
        ] as const).map(([id, label, Icon]) => (
          <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} onClick={() => setTab(id)}>
            <Icon size={13} /> {label}
          </button>
        ))}
      </div>

      {disabledMod ? (
        <div className="gv-card">
          <strong>Module <code>{disabledMod}</code> is disabled.</strong>
          <p className="gv-muted">Enable it live to activate its UI, RPCs, and agent tools.</p>
          <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod(disabledMod)}>
            Enable {disabledMod}
          </button>
        </div>
      ) : (
        <>
          {tab === 'browser' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>SSRF-Safe Browser Session</strong>
                <div className="gv-row">
                  <input className="gv-input" style={{ flex: 1 }} placeholder="https://example.com" value={browserUrl} onChange={(e) => setBrowserUrl(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={!browserUrl.trim()}
                    onClick={() => void runGuardedStepUp(
                      'browser.open',
                      { url: browserUrl.trim() },
                      async () => {
                        setBrowserUrl('');
                        await loadTab();
                        onNotify('Opened browser page', 'success');
                      },
                    )}
                  >
                    Open
                  </button>
                </div>
              </div>
              <div className="gv-card">
                <strong>Open Pages ({pages.length})</strong>
                {pages.map((p) => (
                  <div key={p.pageId} className="gv-card">
                    <div className="gv-row-between">
                      <strong>{p.title}</strong>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        aria-label={`Close browser page ${p.title || p.pageId}`}
                        title="Close browser page"
                        onClick={() => setConfirmAction({
                          title: 'Close Browser Page?',
                          message: `Close daemon browser page "${p.title || p.url || p.pageId}"? Unsaved page state will be discarded.`,
                          confirmLabel: 'Close Page',
                          danger: true,
                          run: () => runGuardedStepUp('browser.close', { pageId: p.pageId }, () => loadTab()),
                        })}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 11 }}>{p.url}</div>
                    <div style={{ fontSize: 12 }}>{p.textExcerpt.slice(0, 220)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'voice' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Voice Runtimes (STT / TTS)</strong>
                {voiceProviders.map((v) => (
                  <div key={v.id} className="gv-row-between">
                    <span><strong>{v.id}</strong> ({v.supportsStt ? 'STT' : ''}{v.supportsStt && v.supportsTts ? '/' : ''}{v.supportsTts ? 'TTS' : ''})</span>
                    <span className={`gv-pill ${v.available ? 'gv-pill-ok' : ''}`}>{v.available ? 'ready' : 'unconfigured'}</span>
                  </div>
                ))}
              </div>
              <div className="gv-card">
                <strong>Test Speech Synthesis (TTS)</strong>
                <div className="gv-row">
                  <select className="gv-select" value={ttsProvider} onChange={(e) => setTtsProvider(e.target.value)}>
                    <option value="">Auto provider</option>
                    {voiceProviders.filter((v) => v.supportsTts).map((v) => (
                      <option key={v.id} value={v.id}>{v.id}</option>
                    ))}
                  </select>
                  <input className="gv-input" style={{ width: 130 }} placeholder="Voice (alloy)" value={ttsVoice} onChange={(e) => setTtsVoice(e.target.value)} />
                </div>
                <input className="gv-input" placeholder="Text to synthesize..." value={ttsText} onChange={(e) => setTtsText(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={ttsBusy || !ttsText.trim()}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient) return;
                    const reqHostGen = hostGenRef.current;
                    const reqGen = ++ttsGenRef.current;
                    setTtsBusy(true);
                    try {
                      const res = await reqClient.call<{ mimeType: string; audioBase64: string }>('voice.synthesize', {
                        text: ttsText.trim(),
                        ...(ttsProvider ? { provider: ttsProvider } : {}),
                        ...(ttsVoice.trim() ? { voice: ttsVoice.trim() } : {}),
                      });
                      if (reqGen !== ttsGenRef.current || activeTabRef.current !== 'voice' || !isCurrentHost(reqClient, reqHostGen)) return;
                      stopActiveAudio();
                      const audio = new Audio(`data:${res.mimeType};base64,${res.audioBase64}`);
                      activeAudioRef.current = audio;
                      audio.onended = () => {
                        if (activeAudioRef.current === audio) activeAudioRef.current = null;
                      };
                      await audio.play();
                      if (reqGen === ttsGenRef.current && activeTabRef.current === 'voice' && isCurrentHost(reqClient, reqHostGen)) {
                        onNotify('Played synthesized speech', 'success');
                      }
                    } catch (err) {
                      if (reqGen === ttsGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    } finally {
                      if (reqGen === ttsGenRef.current && isCurrentHost(reqClient, reqHostGen)) {
                        setTtsBusy(false);
                      }
                    }
                  }}
                >
                  {ttsBusy ? 'Synthesizing…' : 'Synthesize & Play'}
                </button>
              </div>
            </div>
          )}

          {tab === 'tailscale' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Tailscale Status</strong>
                <div className="gv-muted" style={{ fontSize: 12 }}>
                  State: {tsStatus?.backendState ?? 'unknown'} · Online: {String(Boolean(tsStatus?.self?.online))} · DNS: {tsStatus?.self?.dnsName ?? '—'}
                </div>
                <div className="gv-row">
                  <input className="gv-input" type="number" min={1} max={65535} style={{ width: 90 }} value={tsPort} onChange={(e) => setTsPort(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={!tsPortValid}
                    onClick={() => {
                      if (!tsPortValid) {
                        onNotify('Enter a valid TCP port (1–65535)', 'error');
                        return;
                      }
                      const targetPort = parsedTsPort;
                      setConfirmAction({
                        title: 'Enable Tailscale Serve?',
                        message: `Expose local port ${targetPort} over Tailnet HTTPS via Tailscale Serve? Devices on your Tailnet will be able to reach this endpoint.`,
                        confirmLabel: 'Enable Serve',
                        danger: true,
                        run: () => runGuardedStepUp('tailscale.serveEnable', { port: targetPort }, () => onNotify(`Enabled Tailscale Serve on port ${targetPort}`, 'success')),
                      });
                    }}
                  >
                    Enable Serve
                  </button>
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    onClick={() => setConfirmAction({
                      title: 'Disable Tailscale Serve?',
                      message: 'Stop exposing this daemon via Tailscale Serve? Remote devices using the Tailnet HTTPS URL will lose connectivity.',
                      confirmLabel: 'Disable Serve',
                      danger: true,
                      run: () => runGuardedStepUp('tailscale.serveDisable', {}, () => onNotify('Disabled Tailscale Serve', 'info')),
                    })}
                  >
                    Disable Serve
                  </button>
                </div>
              </div>
              <div className="gv-card">
                <strong>Tailnet Peers ({tsPeers.length})</strong>
                {tsPeers.map((p, i) => (
                  <div key={i} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span>{p.hostName ?? p.dnsName ?? 'peer'}</span>
                    <span className="gv-pill">{p.online ? 'online' : 'offline'}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'cloudflare' && (
            <div className="gv-card">
              <strong>Cloudflare Tunnels</strong>
              <div className="gv-row">
                <input className="gv-input" style={{ flex: 1 }} placeholder="Account ID" value={cfAccountId} onChange={(e) => setCfAccountId(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!cfAccountId.trim()}
                  onClick={() => void loadCloudflareTunnels()}
                >
                  Load Tunnels
                </button>
              </div>
              <div className="gv-row">
                <input className="gv-input" style={{ flex: 1 }} placeholder="New tunnel name" value={cfTunnelName} onChange={(e) => setCfTunnelName(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!cfAccountId.trim() || !cfTunnelName.trim()}
                  onClick={() => void runGuardedStepUp(
                    'cloudflare.tunnels.create',
                    { accountId: cfAccountId.trim(), name: cfTunnelName.trim() },
                    async () => {
                      const createdAccountId = cfAccountId.trim();
                      setCfTunnelName('');
                      await loadCloudflareTunnels(createdAccountId);
                      onNotify('Created Cloudflare tunnel', 'success');
                    },
                  )}
                >
                  Create Tunnel
                </button>
              </div>
              {cfTunnels.map((t) => (
                <div key={t.id} className="gv-row-between" style={{ fontSize: 12 }}>
                  <span><strong>{t.name}</strong> ({t.id})</span>
                  <span className="gv-pill">{t.status}</span>
                </div>
              ))}
            </div>
          )}

          {tab === 'ssh' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Register SSH Host</strong>
                <input className="gv-input" placeholder="Label" value={sshLabel} onChange={(e) => setSshLabel(e.target.value)} />
                <input className="gv-input" placeholder="Host / IP" value={sshHost} onChange={(e) => setSshHost(e.target.value)} />
                <input className="gv-input" placeholder="Username" value={sshUser} onChange={(e) => setSshUser(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!sshLabel.trim() || !sshHost.trim() || !sshUser.trim()}
                  onClick={() => void runGuardedStepUp(
                    'ssh.hosts.upsert',
                    { label: sshLabel.trim(), host: sshHost.trim(), username: sshUser.trim() },
                    async () => {
                      setSshLabel(''); setSshHost(''); setSshUser('');
                      await loadTab();
                      onNotify('Saved SSH host', 'success');
                    },
                  )}
                >
                  Save Host
                </button>
              </div>
              <div className="gv-card">
                <strong>SSH Hosts ({sshHosts.length}) &amp; Remote Command</strong>
                {sshHosts.map((h) => (
                  <div key={h.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span><strong>{h.label}</strong> ({h.username}@{h.host}:{h.port})</span>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      aria-label={`Delete SSH host ${h.label}`}
                      onClick={() => setConfirmAction({
                        title: 'Delete SSH Host?',
                        message: `Remove SSH host "${h.label}" (${h.username}@${h.host}:${h.port}) from configuration?`,
                        confirmLabel: 'Delete Host',
                        danger: true,
                        run: () => runGuardedStepUp('ssh.hosts.delete', { id: h.id }, () => loadTab()),
                      })}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))}
                {sshHosts.length > 0 && (
                  <>
                    <div className="gv-row">
                      <select className="gv-select" value={sshCmdHostId} onChange={(e) => setSshCmdHostId(e.target.value)}>
                        {sshHosts.map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}
                      </select>
                      <input className="gv-input gv-mono" style={{ flex: 1 }} placeholder="uptime" value={sshCmd} onChange={(e) => setSshCmd(e.target.value)} />
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={sshRunning || !sshCmdHostId || !sshCmd.trim()}
                        onClick={async () => {
                          const reqClient = client;
                          if (!reqClient || sshRunningRef.current) return;
                          const reqHostGen = hostGenRef.current;
                          const reqGen = ++sshExecGenRef.current;
                          sshRunningRef.current = true;
                          setSshRunning(true);
                          try {
                            const res = await callWithStepUp<{ stdout: string; stderr: string; exitCode: number }>('ssh.exec', { hostId: sshCmdHostId, command: sshCmd.trim() });
                            if (reqGen !== sshExecGenRef.current || activeTabRef.current !== 'ssh' || !isCurrentHost(reqClient, reqHostGen)) return;
                            setSshOut(`[exit ${res.exitCode}]\n${res.stdout}${res.stderr ? `\n${res.stderr}` : ''}`);
                          } catch (err) {
                            if (reqGen === sshExecGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                          } finally {
                            if (reqGen === sshExecGenRef.current && isCurrentHost(reqClient, reqHostGen)) {
                              sshRunningRef.current = false;
                              setSshRunning(false);
                            }
                          }
                        }}
                      >
                        {sshRunning ? 'Running…' : 'Run'}
                      </button>
                    </div>
                    {sshOut && <pre className="gv-code">{sshOut}</pre>}
                  </>
                )}
              </div>
            </div>
          )}

          {tab === 'peers' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Create Peer Daemon Link</strong>
                <input className="gv-input" placeholder="Peer label" value={peerLabel} onChange={(e) => setPeerLabel(e.target.value)} />
                <input className="gv-input" placeholder="https://peer.tailnet.ts.net" value={peerUrl} onChange={(e) => setPeerUrl(e.target.value)} />
                <input className="gv-input" placeholder="Origin (e.g. home-desktop)" value={peerOrigin} onChange={(e) => setPeerOrigin(e.target.value)} />
                <select className="gv-select" value={peerCeiling} onChange={(e) => setPeerCeiling(e.target.value as PermissionMode)}>
                  {PERMISSION_MODES.map((m) => <option key={m} value={m}>Ceiling: {m}</option>)}
                </select>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={creatingPeerLink || !peerLabel.trim() || !peerUrl.trim() || !peerOrigin.trim()}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient || creatingPeerLinkRef.current) return;
                    const reqHostGen = hostGenRef.current;
                    creatingPeerLinkRef.current = true;
                    setCreatingPeerLink(true);
                    try {
                      const res = await callWithStepUp<{ bearerToken: string }>('peers.createLink', {
                        label: peerLabel.trim(),
                        url: peerUrl.trim(),
                        linkOrigin: peerOrigin.trim(),
                        requestedCeiling: peerCeiling,
                      });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      if (activeTabRef.current === 'peers') {
                        showIssuedPeerToken(res.bearerToken);
                      }
                      setPeerLabel(''); setPeerUrl(''); setPeerOrigin('');
                      await loadTab();
                      if (isCurrentHost(reqClient, reqHostGen)) onNotify('Created peer link (save token now — auto-clears in 5 min)', 'success');
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen)) {
                        creatingPeerLinkRef.current = false;
                        setCreatingPeerLink(false);
                      }
                    }
                  }}
                >
                  {creatingPeerLink ? 'Creating…' : 'Create Link'}
                </button>
                {issuedPeerToken && (
                  <div className="gv-dest-stack">
                    <div className="gv-row-between">
                      <span className="gv-muted" style={{ fontSize: 11 }}>One-time peer bearer token (auto-clears on tab switch or after 5 min)</span>
                      <button type="button" className="gv-btn" onClick={clearIssuedPeerToken}>Dismiss Token</button>
                    </div>
                    <pre className="gv-code">{issuedPeerToken}</pre>
                  </div>
                )}
              </div>
              <div className="gv-card">
                <strong>Peer Links ({peers.length})</strong>
                {peers.map((p) => (
                  <div key={p.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span><strong>{p.label}</strong> ({p.modeCeiling}) · {p.url}</span>
                    {p.enabled ? (
                      <button
                        type="button"
                        className="gv-btn gv-btn-danger"
                        onClick={() => setConfirmAction({
                          title: 'Revoke Peer Daemon Link?',
                          message: `Revoke peer link "${p.label}" (${p.url})? Delegated access from this peer will be immediately terminated.`,
                          confirmLabel: 'Revoke Link',
                          danger: true,
                          run: () => runGuardedStepUp('peers.revokeLink', { linkId: p.id }, () => loadTab()),
                        })}
                      >
                        Revoke
                      </button>
                    ) : <span className="gv-pill">revoked</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'cluster' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Register Cluster Worker Node</strong>
                <input className="gv-input" placeholder="Node label" value={nodeLabel} onChange={(e) => setNodeLabel(e.target.value)} />
                <input className="gv-input" placeholder="http://10.0.0.10:4878" value={nodeEndpoint} onChange={(e) => setNodeEndpoint(e.target.value)} />
                <input className="gv-input" placeholder="Capabilities (comma-separated)" value={nodeCaps} onChange={(e) => setNodeCaps(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!nodeLabel.trim() || !nodeEndpoint.trim()}
                  onClick={() => void runGuardedStepUp(
                    'cluster.registerNode',
                    {
                      label: nodeLabel.trim(),
                      endpoint: nodeEndpoint.trim(),
                      capabilities: nodeCaps.split(',').map((s) => s.trim()).filter(Boolean),
                    },
                    async () => {
                      setNodeLabel(''); setNodeEndpoint('');
                      await loadTab();
                      onNotify('Registered cluster node', 'success');
                    },
                  )}
                >
                  Register Node
                </button>
              </div>
              <div className="gv-card">
                <strong>Cluster Nodes ({nodes.length})</strong>
                {nodes.map((n) => (
                  <div key={n.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span><strong>{n.label}</strong> · load {n.loadScore} · {n.online ? 'online' : 'stale'}</span>
                    <div className="gv-row">
                      <button type="button" className="gv-btn" onClick={() => void runGuardedStepUp('cluster.setDraining', { id: n.id, draining: !n.draining }, () => loadTab())}>
                        {n.draining ? 'Resume' : 'Drain'}
                      </button>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        aria-label={`Remove cluster node ${n.label}`}
                        onClick={() => setConfirmAction({
                          title: 'Remove Cluster Worker Node?',
                          message: `Remove worker node "${n.label}" from the cluster registry?`,
                          confirmLabel: 'Remove Node',
                          danger: true,
                          run: () => runGuardedStepUp('cluster.removeNode', { id: n.id }, () => loadTab()),
                        })}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              <ClusterRoutesCard
                routes={clusterRoutes}
                available={clusterRoutesAvailable}
                power={clusterPower}
                activeRouteUrl={activeRouteUrl}
                poolEnvironments={poolEnvironments}
                activeEnvironmentId={activeEnvironmentId}
                onConnectRoute={onConnectClusterRoute}
                onSelectEnvironment={onSelectEnvironment}
                onDisconnectEnvironment={onDisconnectEnvironment}
                onRefresh={() => void loadTab()}
              />
            </div>
          )}

          {tab === 'onepassword' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>1Password Vault Metadata</strong>
                <div className="gv-row">
                  <input className="gv-input" placeholder="Vault name (optional)" value={opVault} onChange={(e) => setOpVault(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient) return;
                      const reqHostGen = hostGenRef.current;
                      const reqGen = ++opListGenRef.current;
                      try {
                        const res = await reqClient.call<{ items: typeof opItems }>('onepassword.listItems', opVault.trim() ? { vault: opVault.trim() } : {});
                        if (reqGen === opListGenRef.current && activeTabRef.current === 'onepassword' && isCurrentHost(reqClient, reqHostGen)) {
                          setOpItems(res.items ?? []);
                        }
                      } catch (err) {
                        if (reqGen === opListGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                      }
                    }}
                  >
                    List Items
                  </button>
                </div>
                <div className="gv-row">
                  <input className="gv-input gv-mono" style={{ flex: 1 }} placeholder="op://Vault/Item/field" value={opRef} onChange={(e) => setOpRef(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={!opRef.trim()}
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient) return;
                      const reqHostGen = hostGenRef.current;
                      const reqGen = ++opVerifyGenRef.current;
                      try {
                        const res = await reqClient.call<{ present: boolean; ref: string; fingerprint?: string }>('onepassword.verifyRef', { ref: opRef.trim() });
                        if (reqGen === opVerifyGenRef.current && activeTabRef.current === 'onepassword' && isCurrentHost(reqClient, reqHostGen)) {
                          setOpRefStatus(res.present ? `Verified: ${res.ref}${res.fingerprint ? ` (${res.fingerprint.slice(0, 12)})` : ''}` : `Not found: ${res.ref}`);
                        }
                      } catch (err) {
                        if (reqGen === opVerifyGenRef.current && isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                      }
                    }}
                  >
                    Verify Ref
                  </button>
                </div>
                {opRefStatus && <div className="gv-pill">{opRefStatus}</div>}
              </div>
              <div className="gv-card">
                <strong>Vault Items ({opItems.length})</strong>
                {opItems.map((it) => (
                  <div key={it.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span>{it.title}</span>
                    <span className="gv-pill">{it.category ?? 'item'}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmAction?.title ?? ''}
        message={confirmAction?.message ?? ''}
        confirmLabel={confirmAction?.confirmLabel ?? 'Confirm'}
        danger={confirmAction?.danger}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          const pending = confirmAction;
          setConfirmAction(null);
          if (pending) void pending.run();
        }}
      />
      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
