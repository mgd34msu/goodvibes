import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Globe, KeyRound, MessageSquare, Plug, Power, Radio, Server, ShieldAlert, Smartphone, Trash2, Upload } from 'lucide-react';
import type { ClientRuntimeState, EnvironmentPoolRecord, GoodVibesClient } from '@goodvibes/client-runtime';
import { assessPairingOrigin, getDefaultPairingOrigin, savePairingOrigin } from '../lib/pairing-origin.ts';
import type { PhoneNodeExecutor } from '../lib/phone-node.ts';
import { getSavedPushDeviceId, inspectBrowserPushState, sendTestPush, subscribeDevicePush, unsubscribeDevicePush } from '../lib/push-client.ts';
import { errMsg, isRpcForbidden, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { resolveTabDeepLink, type TabDeepLinkRequest } from '../lib/work-deeplink.ts';
import {
  fetchClusterNodeRoutes,
  type ClusterNodeRouteEntry,
  type ClusterPowerSummary,
} from '../lib/cluster-routes.ts';
import { ClusterRoutesCard, InfraView } from './InfraView.tsx';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';
import { PhoneNodeView } from './PhoneNodeView.tsx';

const DaemonOpsPanel = lazy(() =>
  import('./DaemonOpsPanel.tsx').then((m) => ({ default: m.DaemonOpsPanel })),
);
const EcosystemOpsPanel = lazy(() =>
  import('./EcosystemOpsPanel.tsx').then((m) => ({ default: m.EcosystemOpsPanel })),
);

export type PlacesTab = 'mcp' | 'secrets' | 'schedules' | 'channels' | 'remote' | 'phone' | 'power' | 'infra';

interface PowerStatusView {
  readonly active: boolean;
  readonly backend: string;
  readonly reason?: string | undefined;
  readonly powerSource?: 'ac' | 'battery' | 'ups' | 'unknown' | undefined;
  readonly blockedByBattery?: boolean | undefined;
  readonly leases?: ReadonlyArray<{
    readonly id: string;
    readonly reason: string;
    readonly source: string;
    readonly expiresAt: number;
  }> | undefined;
  readonly work?: {
    readonly held: boolean;
    readonly reasons?: readonly string[] | undefined;
  } | undefined;
  readonly keepAwake?: {
    readonly enabled: boolean;
    readonly held: boolean;
    readonly state: 'off' | 'held' | 'held-partial' | 'paused' | 'refused';
    readonly note: string | null;
  } | undefined;
}

export function PlacesView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeCwd?: string | undefined;
  readonly initialTab?: PlacesTab | TabDeepLinkRequest<PlacesTab> | undefined;
  readonly phoneExecutor?: PhoneNodeExecutor | undefined;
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
    activeCwd,
    initialTab,
    phoneExecutor,
    activeRouteUrl,
    poolEnvironments,
    activeEnvironmentId,
    onConnectClusterRoute,
    onClusterRoutesLoaded,
    onSelectEnvironment,
    onDisconnectEnvironment,
    onNotify,
  } = props;
  const { tab: requestedTab, seq: requestedSeq } = resolveTabDeepLink(initialTab);
  const [tab, setTab] = useState<PlacesTab>(requestedTab ?? 'mcp');
  const [disabledMod, setDisabledMod] = useState<string | null>(null);
  const [loadedTabKey, setLoadedTabKey] = useState('');
  const [remoteDevicesRestricted, setRemoteDevicesRestricted] = useState(false);
  const [remoteDevicesError, setRemoteDevicesError] = useState<string | null>(null);

  const [mcpServers, setMcpServers] = useState<Array<{ id: string; transport: string; toolCount: number; digest?: string }>>([]);
  const [mcpId, setMcpId] = useState('');
  const [mcpCmd, setMcpCmd] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');

  const [secretKeys, setSecretKeys] = useState<Array<{ key: string; scope: string; updatedAt: number }>>([]);
  const [secKey, setSecKey] = useState('');
  const [secVal, setSecVal] = useState('');

  const [schedules, setSchedules] = useState<Array<{ id: string; name: string; cron: string; prompt: string; enabled: boolean }>>([]);
  const [schName, setSchName] = useState('');
  const [schCron, setSchCron] = useState('0 9 * * *');
  const [schPrompt, setSchPrompt] = useState('');

  const [channels, setChannels] = useState<Array<{ id: string; kind: string; label: string; target: string; enabled: boolean }>>([]);
  const [chKind, setChKind] = useState<'webhook' | 'slack' | 'discord' | 'telegram' | 'whatsapp' | 'ntfy' | 'homeassistant' | 'matrix' | 'teams' | 'mattermost' | 'irc'>('webhook');
  const [chLabel, setChLabel] = useState('');
  const [chTarget, setChTarget] = useState('');

  const [pairingBaseOrigin, setPairingBaseOrigin] = useState<string>(() => getDefaultPairingOrigin(client));
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pairingQrSvg, setPairingQrSvg] = useState('');
  const [pairingUrl, setPairingUrl] = useState('');
  const [pairedDevices, setPairedDevices] = useState<Array<{ id: string; name: string; principalId: string; scopes: readonly string[]; revokedAt?: number }>>([]);
  const [relayStatus, setRelayStatus] = useState<{
    readonly enabled: boolean;
    readonly status: string;
    readonly relayUrl?: string | undefined;
    readonly rendezvousId?: string | null | undefined;
    readonly activePipes?: number | undefined;
    readonly words?: string | undefined;
  } | null>(null);
  const [relayCodes, setRelayCodes] = useState<Array<{ id: string; deviceId: string; name: string; revokedAt?: number }>>([]);
  const [relayDeviceId, setRelayDeviceId] = useState('');
  const [relayLabel, setRelayLabel] = useState('');
  const [relayUrlInput, setRelayUrlInput] = useState('');
  const [mintedRelayPayload, setMintedRelayPayload] = useState('');
  const [mintedRelayQrSvg, setMintedRelayQrSvg] = useState('');
  const [passkeyCount, setPasskeyCount] = useState<number | null>(null);
  const [clusterRoutes, setClusterRoutes] = useState<readonly ClusterNodeRouteEntry[]>([]);
  const [clusterRoutesAvailable, setClusterRoutesAvailable] = useState(false);
  const [clusterPower, setClusterPower] = useState<ClusterPowerSummary | undefined>(undefined);
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel } = useStepUpRpc(client);
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };
  const [pushDeviceId, setPushDeviceId] = useState(() => getSavedPushDeviceId(client));
  const [pushEndpoint, setPushEndpoint] = useState('');
  const [pushBusy, setPushBusy] = useState(false);
  const [mintingPairing, setMintingPairing] = useState(false);
  const [mintingRelay, setMintingRelay] = useState(false);
  const [powerStatus, setPowerStatus] = useState<PowerStatusView | null>(null);
  const [powerBusy, setPowerBusy] = useState(false);
  const [confirmAction, setConfirmAction] = useState<{
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
    readonly danger?: boolean | undefined;
    readonly run: () => Promise<void>;
  } | null>(null);
  const loadGenRef = useRef(0);
  const pushBusyRef = useRef(false);
  const mintingPairingRef = useRef(false);
  const mintingRelayRef = useRef(false);
  const pairingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const relayMintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeTabRef = useRef<PlacesTab>(tab);
  activeTabRef.current = tab;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const hostGenRef = useRef(0);
  const clientHostKeyRef = useRef<{ client: GoodVibesClient | null; key: number }>({ client, key: 0 });
  if (clientHostKeyRef.current.client !== client) {
    clientHostKeyRef.current = { client, key: clientHostKeyRef.current.key + 1 };
  }
  const clientHostKey = clientHostKeyRef.current.key;
  const hostChangedSinceEffect = prevClientRef.current !== client;
  const isCurrentHost = (reqClient: GoodVibesClient | null, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;

  const clearPairingSecret = (): void => {
    if (pairingTimerRef.current !== null) {
      clearTimeout(pairingTimerRef.current);
      pairingTimerRef.current = null;
    }
    setPairingCode(null);
    setPairingQrSvg('');
    setPairingUrl('');
  };

  const showPairingSecret = (code: string, url: string, svg: string, ttlMs = 300_000): void => {
    if (pairingTimerRef.current !== null) {
      clearTimeout(pairingTimerRef.current);
    }
    setPairingCode(code);
    setPairingUrl(url);
    setPairingQrSvg(svg);
    pairingTimerRef.current = setTimeout(() => {
      pairingTimerRef.current = null;
      if (mountedRef.current) {
        setPairingCode(null);
        setPairingUrl('');
        setPairingQrSvg('');
      }
    }, ttlMs);
  };

  const clearMintedRelaySecret = (): void => {
    if (relayMintTimerRef.current !== null) {
      clearTimeout(relayMintTimerRef.current);
      relayMintTimerRef.current = null;
    }
    setMintedRelayPayload('');
    setMintedRelayQrSvg('');
  };

  const showMintedRelaySecret = (payload: string, qrSvg: string, ttlMs = 300_000): void => {
    if (relayMintTimerRef.current !== null) {
      clearTimeout(relayMintTimerRef.current);
    }
    setMintedRelayPayload(payload);
    setMintedRelayQrSvg(qrSvg);
    relayMintTimerRef.current = setTimeout(() => {
      relayMintTimerRef.current = null;
      if (mountedRef.current) {
        setMintedRelayPayload('');
        setMintedRelayQrSvg('');
      }
    }, ttlMs);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostGenRef.current += 1;
      loadGenRef.current += 1;
      pushBusyRef.current = false;
      mintingPairingRef.current = false;
      mintingRelayRef.current = false;
      if (pairingTimerRef.current !== null) {
        clearTimeout(pairingTimerRef.current);
        pairingTimerRef.current = null;
      }
      if (relayMintTimerRef.current !== null) {
        clearTimeout(relayMintTimerRef.current);
        relayMintTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      hostGenRef.current += 1;
      loadGenRef.current += 1;
      pushBusyRef.current = false;
      mintingPairingRef.current = false;
      mintingRelayRef.current = false;
      setPushBusy(false);
      setMintingPairing(false);
      setMintingRelay(false);
      clearPairingSecret();
      clearMintedRelaySecret();
      setDisabledMod(null);
      setLoadedTabKey('');
      setConfirmAction(null);
      setRemoteDevicesRestricted(false);
      setRemoteDevicesError(null);
      setMcpServers([]);
      setSecretKeys([]);
      setSecKey('');
      setSecVal('');
      setSchedules([]);
      setChannels([]);
      setPairingBaseOrigin(getDefaultPairingOrigin(client));
      setPairedDevices([]);
      setRelayStatus(null);
      setRelayCodes([]);
      setRelayDeviceId('');
      setRelayLabel('');
      setRelayUrlInput('');
      setPasskeyCount(null);
      setClusterRoutes([]);
      setClusterRoutesAvailable(false);
      setClusterPower(undefined);
      setPushDeviceId(getSavedPushDeviceId(client));
      setPushEndpoint('');
      setPowerStatus(null);
      setPowerBusy(false);
    }
  }, [client]);

  const pairingAssessment = useMemo(() => assessPairingOrigin(pairingBaseOrigin), [pairingBaseOrigin]);

  const loadTab = async (expectedTab: PlacesTab = tab): Promise<void> => {
    const reqClient = client;
    if (!reqClient || activeClientRef.current !== reqClient) return;
    if (activeTabRef.current !== expectedTab) return;
    const reqHostGen = hostGenRef.current;
    const targetTab = expectedTab;
    const reqGen = ++loadGenRef.current;
    setDisabledMod(null);
    try {
      if (targetTab === 'mcp') {
        const res = await reqClient.call<{ servers: typeof mcpServers }>('mcp.servers.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setMcpServers(res.servers ?? []);
      } else if (targetTab === 'secrets') {
        const res = await reqClient.call<{ secrets: typeof secretKeys }>('secrets.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setSecretKeys(res.secrets ?? []);
      } else if (targetTab === 'schedules') {
        const res = await reqClient.call<{ schedules: typeof schedules }>('schedules.list', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setSchedules(res.schedules ?? []);
      } else if (targetTab === 'channels') {
        const res = await reqClient.call<{ profiles: typeof channels }>('channels.listProfiles', {});
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setChannels(res.profiles ?? []);
      } else if (targetTab === 'power') {
        setPowerBusy(true);
        try {
          const res = await reqClient.call<PowerStatusView>('power.status', {});
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          setPowerStatus(res);
        } finally {
          if (reqGen === loadGenRef.current && isCurrentHost(reqClient, reqHostGen) && activeTabRef.current === targetTab) {
            setPowerBusy(false);
          }
        }
      } else if (targetTab === 'remote' || targetTab === 'phone') {
        const savedPushId = getSavedPushDeviceId(reqClient);
        try {
          const res = await reqClient.call<{ devices: typeof pairedDevices }>('remote.listDevices', {});
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          const devs = res.devices ?? [];
          const activeDevs = devs.filter((d) => !d.revokedAt);
          setRemoteDevicesRestricted(false);
          setRemoteDevicesError(null);
          setPairedDevices(devs);
          setRelayDeviceId((prev) => (prev && activeDevs.some((d) => d.id === prev) ? prev : (activeDevs[0]?.id ?? '')));
          setPushDeviceId((prev) => {
            if (prev && activeDevs.some((d) => d.id === prev)) return prev;
            if (savedPushId && (activeDevs.length === 0 ? devs.length === 0 : activeDevs.some((d) => d.id === savedPushId))) {
              return savedPushId;
            }
            return activeDevs[0]?.id ?? '';
          });
        } catch (devErr) {
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          if (isRpcNotFound(devErr)) {
            setDisabledMod('mod-remote-access');
            return;
          }
          if (isRpcForbidden(devErr)) {
            setRemoteDevicesRestricted(true);
            setRemoteDevicesError(null);
            setPairedDevices([]);
            setPushDeviceId((prev) => prev || savedPushId);
          } else {
            setRemoteDevicesRestricted(false);
            setRemoteDevicesError(errMsg(devErr));
            setPushDeviceId((prev) => prev || savedPushId);
            notifyRpcErr(devErr);
          }
        }

        if (targetTab === 'remote') {
          const [relayRes, codesRes, credsRes, routesRes] = await Promise.all([
            reqClient.call<NonNullable<typeof relayStatus>>('relay.reachability.status', {}).catch(() => null),
            reqClient.call<{ codes?: typeof relayCodes }>('relay.codes.list', {}).catch(() => null),
            reqClient.call<{ credentials?: readonly unknown[] }>('stepup.credentials.list', {}).catch(() => null),
            fetchClusterNodeRoutes(reqClient).catch(() => ({ available: false, source: 'disabled' as const, routes: [] })),
          ]);
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          setRelayStatus(relayRes);
          if (relayRes?.relayUrl) {
            setRelayUrlInput(relayRes.relayUrl);
          }
          setRelayCodes(codesRes?.codes ?? []);
          setPasskeyCount(Array.isArray(credsRes?.credentials) ? credsRes.credentials.length : null);
          setClusterRoutes(routesRes.routes);
          setClusterRoutesAvailable(routesRes.available);
          setClusterPower('power' in routesRes ? routesRes.power : undefined);
          if (routesRes.available) {
            onClusterRoutesLoaded?.(routesRes.routes);
          }
        }
      }
    } catch (err) {
      if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
      const modMap: Partial<Record<PlacesTab, string>> = {
        schedules: 'mod-schedules',
        channels: 'mod-channels',
        remote: 'mod-remote-access',
        phone: 'mod-remote-access',
        power: 'mod-power',
      };
      if (isRpcNotFound(err) && modMap[targetTab]) setDisabledMod(modMap[targetTab]!);
      else notifyRpcErr(err);
    } finally {
      if (reqGen === loadGenRef.current && isCurrentHost(reqClient, reqHostGen) && activeTabRef.current === targetTab) {
        setLoadedTabKey(`${clientHostKey}:${targetTab}`);
      }
    }
  };

  useEffect(() => {
    if (requestedTab) setTab(requestedTab);
  }, [requestedTab, requestedSeq]);

  useEffect(() => {
    setConfirmAction(null);
    if (tab !== 'secrets') {
      setSecVal('');
    }
    if (tab !== 'remote') {
      clearPairingSecret();
      clearMintedRelaySecret();
    }
    if (state.connection === 'connected') void loadTab();
    return () => {
      loadGenRef.current += 1;
      setPowerBusy(false);
    };
  }, [tab, state.connection, client]);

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

  const runStepUpAwareRemoteRpc = async (
    method: string,
    params: Record<string, unknown>,
    successMessage: string,
  ): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      await callWithStepUp(method, params);
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      await loadTab();
      if (isCurrentHost(reqClient, reqHostGen)) onNotify(successMessage, 'info');
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  return (
    <div className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><Globe size={18} /> Places, Automation &amp; Infrastructure</h2>
          <div className="gv-muted">Out-of-process MCP servers, AES-256-GCM secrets, cron schedules, channels, remote pairing, and keep-awake.</div>
        </div>
        <div className="gv-row-wrap">
          {([
            ['mcp', 'MCP Plugins', Plug],
            ['secrets', 'Encrypted Secrets', KeyRound],
            ['schedules', 'Schedules', Clock],
            ['channels', 'Channels', MessageSquare],
            ['remote', 'Remote & Pairing', Radio],
            ['phone', 'Phone Node', Smartphone],
            ['power', 'Power Lock', Power],
            ['infra', 'Infra & Mesh', Server],
          ] as const).map(([id, label, Icon]) => (
            <button key={id} type="button" className={`gv-btn ${tab === id ? 'gv-btn-accent' : ''}`} onClick={() => setTab(id)}>
              <Icon size={13} /> {label}
            </button>
          ))}
        </div>
      </div>

      {disabledMod ? (
        <div className="gv-card">
          <strong>Module <code>{disabledMod}</code> is disabled.</strong>
          <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod(disabledMod)}>
            Enable {disabledMod}
          </button>
        </div>
      ) : Boolean(
        client
        && state.connection === 'connected'
        && (tab === 'schedules' || tab === 'channels' || tab === 'remote' || tab === 'phone' || tab === 'power')
        && loadedTabKey !== `${clientHostKey}:${tab}`
      ) ? (
        <div className="gv-card gv-muted" style={{ fontSize: 12 }}>
          Loading…
        </div>
      ) : (
        <>
          {tab === 'phone' && !hostChangedSinceEffect && (
            <PhoneNodeView
              key={activeEnvironmentId ?? clientHostKey}
              client={client}
              executor={phoneExecutor}
              initialDevices={pairedDevices}
              devicesRestricted={remoteDevicesRestricted}
              devicesError={remoteDevicesError}
              onRetryDevices={() => void loadTab('phone')}
              isPrimaryHost={activeEnvironmentId === undefined || activeEnvironmentId === 'default'}
              onNotify={onNotify}
            />
          )}

          {tab === 'mcp' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Connect Out-of-Process MCP Server</strong>
                <input className="gv-input" placeholder="Server ID (e.g. filesystem)" value={mcpId} onChange={(e) => setMcpId(e.target.value)} />
                <input className="gv-input" placeholder="Stdio command (e.g. npx -y @modelcontextprotocol/server-memory)" value={mcpCmd} onChange={(e) => setMcpCmd(e.target.value)} />
                <input className="gv-input" placeholder="OR HTTP URL (https://...)" value={mcpUrl} onChange={(e) => setMcpUrl(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!mcpId.trim() || (!mcpCmd.trim() && !mcpUrl.trim())}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient) return;
                    const reqHostGen = hostGenRef.current;
                    try {
                      await callWithStepUp('mcp.servers.add', {
                        id: mcpId.trim(),
                        ...(mcpUrl.trim()
                          ? { transport: 'http', url: mcpUrl.trim() }
                          : { transport: 'stdio', command: mcpCmd.trim().split(/\s+/) }),
                      });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setMcpId('');
                      setMcpCmd('');
                      setMcpUrl('');
                      await loadTab();
                      if (isCurrentHost(reqClient, reqHostGen)) onNotify('Connected MCP server & pinned tool digest', 'success');
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    }
                  }}
                >
                  Connect MCP Server
                </button>
                <button
                  type="button"
                  className="gv-btn"
                  onClick={() => {
                    const workspacePath = activeCwd || '.';
                    setConfirmAction({
                      title: 'Import Workspace .mcp.json?',
                      message: `Importing "${workspacePath}/.mcp.json" registers and may execute configured local stdio commands or remote MCP endpoints. Only import from repositories you trust.`,
                      confirmLabel: 'Import & Connect',
                      danger: true,
                      run: async () => {
                        const reqClient = client;
                        if (!reqClient) return;
                        const reqHostGen = hostGenRef.current;
                        try {
                          const res = await callWithStepUp<{ imported: string[]; warnings: string[] }>('mcp.servers.importProjectConfig', {
                            workspaceRoot: workspacePath,
                          });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          await loadTab();
                          if (isCurrentHost(reqClient, reqHostGen)) onNotify(`Imported ${res.imported.length} server(s) from .mcp.json`, 'success');
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                        }
                      },
                    });
                  }}
                >
                  <Upload size={13} /> Import Workspace .mcp.json
                </button>
              </div>
              <div className="gv-card">
                <strong>Connected MCP Servers ({mcpServers.length})</strong>
                {mcpServers.map((s) => (
                  <div key={s.id} className="gv-row-between">
                    <div>
                      <strong>{s.id}</strong> ({s.transport}) · {s.toolCount} tools
                      {s.digest && <div className="gv-muted" style={{ fontSize: 11 }}>SHA-256: {s.digest.slice(0, 16)}…</div>}
                    </div>
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      onClick={() => setConfirmAction({
                        title: 'Disconnect MCP Server?',
                        message: `Remove MCP server "${s.id}" (${s.transport}) and revoke its pinned tool digest?`,
                        confirmLabel: 'Disconnect',
                        danger: true,
                        run: async () => {
                          const reqClient = client;
                          if (!reqClient) return;
                          const reqHostGen = hostGenRef.current;
                          try {
                            await callWithStepUp('mcp.servers.remove', { id: s.id });
                            if (isCurrentHost(reqClient, reqHostGen)) await loadTab();
                          } catch (err) {
                            if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                          }
                        },
                      })}
                    >
                      Disconnect
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'secrets' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Store Encrypted Secret (AES-256-GCM)</strong>
                <input className="gv-input" placeholder="Key (e.g. OPENAI_API_KEY, GITHUB_TOKEN)" value={secKey} onChange={(e) => setSecKey(e.target.value)} />
                <input className="gv-input" type="password" placeholder="Secret value (never displayed again)" value={secVal} onChange={(e) => setSecVal(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!secKey.trim() || !secVal.trim()}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient) return;
                    const reqHostGen = hostGenRef.current;
                    try {
                      await callWithStepUp('secrets.set', { key: secKey.trim(), value: secVal.trim() });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setSecKey('');
                      setSecVal('');
                      await loadTab();
                      if (isCurrentHost(reqClient, reqHostGen)) onNotify('Encrypted and stored secret', 'success');
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    }
                  }}
                >
                  Save Secret
                </button>
              </div>
              <div className="gv-card">
                <strong>Stored Keys ({secretKeys.length})</strong>
                {secretKeys.map((k) => (
                  <div key={k.key} className="gv-row-between">
                    <span><code>{k.key}</code> <span className="gv-pill">{k.scope}</span></span>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      aria-label={`Delete secret ${k.key}`}
                      onClick={() => setConfirmAction({
                        title: 'Delete Encrypted Secret?',
                        message: `Permanently delete secret "${k.key}" (${k.scope}) from encrypted storage? This cannot be undone.`,
                        confirmLabel: 'Delete Secret',
                        danger: true,
                        run: async () => {
                          const reqClient = client;
                          if (!reqClient) return;
                          const reqHostGen = hostGenRef.current;
                          try {
                            await callWithStepUp('secrets.delete', { key: k.key });
                            if (isCurrentHost(reqClient, reqHostGen)) await loadTab();
                          } catch (err) {
                            if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                          }
                        },
                      })}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'schedules' && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Create Cron Schedule (UTC)</strong>
                <input className="gv-input" placeholder="Schedule name" value={schName} onChange={(e) => setSchName(e.target.value)} />
                <input className="gv-input gv-mono" placeholder="*/30 * * * *" value={schCron} onChange={(e) => setSchCron(e.target.value)} />
                <textarea className="gv-input" rows={2} placeholder="Prompt to run on schedule..." value={schPrompt} onChange={(e) => setSchPrompt(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!schName.trim() || !schPrompt.trim()}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient) return;
                    const reqHostGen = hostGenRef.current;
                    try {
                      await callWithStepUp('schedules.create', { name: schName.trim(), cron: schCron.trim(), prompt: schPrompt.trim() });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setSchName('');
                      setSchPrompt('');
                      await loadTab();
                      if (isCurrentHost(reqClient, reqHostGen)) onNotify('Scheduled cron job', 'success');
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    }
                  }}
                >
                  Create Schedule
                </button>
              </div>
              <div className="gv-card">
                <strong>Active Schedules ({schedules.length})</strong>
                {schedules.map((s) => (
                  <div key={s.id} className="gv-row-between">
                    <div>
                      <strong>{s.name}</strong> · <code>{s.cron}</code>
                      <div className="gv-muted" style={{ fontSize: 12 }}>{s.prompt}</div>
                    </div>
                    <input
                      type="checkbox"
                      aria-label={`Toggle schedule ${s.name}`}
                      checked={s.enabled}
                      onChange={async (e) => {
                        const reqClient = client;
                        if (!reqClient) return;
                        const reqHostGen = hostGenRef.current;
                        try {
                          await callWithStepUp('schedules.toggle', { id: s.id, enabled: e.target.checked });
                          if (isCurrentHost(reqClient, reqHostGen)) await loadTab();
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                        }
                      }}
                    />
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'channels' && (() => {
            const targetPlaceholders: Readonly<Record<typeof chKind, string>> = {
              webhook: 'https://hooks.example.com/goodvibes',
              slack: 'https://hooks.slack.com/services/...',
              discord: 'https://discord.com/api/webhooks/...',
              telegram: '<botToken>:<chatId>',
              whatsapp: '<phoneNumberId>:<accessToken>:<recipientPhone>',
              ntfy: 'https://ntfy.sh/<topic>',
              homeassistant: 'https://homeassistant.local:8123|<notify_service>',
              matrix: 'https://matrix.example.org|<roomId>',
              teams: 'https://outlook.office.com/webhook/...',
              mattermost: 'https://mattermost.example.org|<channelId>',
              irc: 'ircs://irc.libera.chat:6697/#channel',
            };
            return (
              <div className="gv-dest-stack">
              <div className="gv-dest-grid">
                <div className="gv-card">
                  <strong>Add Messaging Channel</strong>
                  <select aria-label="Channel kind" className="gv-select" value={chKind} onChange={(e) => setChKind(e.target.value as typeof chKind)}>
                    <option value="webhook">Webhook</option>
                    <option value="slack">Slack</option>
                    <option value="discord">Discord</option>
                    <option value="telegram">Telegram</option>
                    <option value="whatsapp">WhatsApp</option>
                    <option value="ntfy">ntfy</option>
                    <option value="homeassistant">Home Assistant</option>
                    <option value="matrix">Matrix</option>
                    <option value="teams">Microsoft Teams</option>
                    <option value="mattermost">Mattermost</option>
                    <option value="irc">IRC</option>
                  </select>
                  <input className="gv-input" placeholder="Channel label" value={chLabel} onChange={(e) => setChLabel(e.target.value)} />
                  <input className="gv-input" placeholder={targetPlaceholders[chKind]} value={chTarget} onChange={(e) => setChTarget(e.target.value)} />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={!chLabel.trim() || !chTarget.trim()}
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient) return;
                      const reqHostGen = hostGenRef.current;
                      try {
                        await callWithStepUp('channels.upsertProfile', { kind: chKind, label: chLabel.trim(), target: chTarget.trim(), enabled: true });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        setChLabel('');
                        setChTarget('');
                        await loadTab();
                        if (isCurrentHost(reqClient, reqHostGen)) onNotify('Saved channel profile', 'success');
                      } catch (err) {
                        if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                      }
                    }}
                  >
                    Save Channel
                  </button>
                </div>
                <div className="gv-card">
                  <strong>Configured Channels ({channels.length})</strong>
                  {channels.length === 0 ? (
                    <div className="gv-muted" style={{ fontSize: 12 }}>No channels configured yet.</div>
                  ) : channels.map((c) => (
                    <div key={c.id} className="gv-row-between" style={{ gap: 8 }}>
                      <div style={{ minWidth: 0 }}>
                        <strong>{c.label}</strong> ({c.kind})
                        <div className="gv-muted gv-truncate" style={{ fontSize: 11 }}>{c.target}</div>
                      </div>
                      <div className="gv-row" style={{ gap: 6, flexShrink: 0 }}>
                        <label className="gv-row" style={{ gap: 4, fontSize: 11, cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            aria-label={`Toggle channel ${c.label}`}
                            checked={c.enabled}
                            onChange={async (e) => {
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              const nextEnabled = e.target.checked;
                              try {
                                await callWithStepUp('channels.upsertProfile', {
                                  id: c.id,
                                  kind: c.kind,
                                  label: c.label,
                                  target: c.target,
                                  enabled: nextEnabled,
                                });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                await loadTab();
                                if (isCurrentHost(reqClient, reqHostGen)) onNotify(`${nextEnabled ? 'Enabled' : 'Disabled'} ${c.label}`, 'info');
                              } catch (err) {
                                if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                              }
                            }}
                          />
                          <span className="gv-pill">{c.enabled ? 'enabled' : 'disabled'}</span>
                        </label>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          aria-label={`Delete channel ${c.label}`}
                          title="Delete channel"
                          onClick={() => setConfirmAction({
                            title: 'Delete Messaging Channel?',
                            message: `Permanently delete channel "${c.label}" (${c.kind}) and its encrypted target secret?`,
                            confirmLabel: 'Delete Channel',
                            danger: true,
                            run: async () => {
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              try {
                                await callWithStepUp('channels.removeProfile', { id: c.id });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                await loadTab();
                                if (isCurrentHost(reqClient, reqHostGen)) onNotify(`Deleted channel ${c.label}`, 'info');
                              } catch (err) {
                                if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                              }
                            },
                          })}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <Suspense fallback={<div className="gv-card gv-muted">Loading Extended Channel Vault Config…</div>}>
                <EcosystemOpsPanel client={client} initialSection="channels" onNotify={onNotify} />
              </Suspense>
              </div>
            );
          })()}

          {tab === 'remote' && !hostChangedSinceEffect && (
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Remote Device Pairing</strong>
                <p className="gv-muted">Issue a short-lived, single-use pairing code to connect a remote mobile or companion client safely.</p>
                <label className="gv-muted" style={{ fontSize: 11 }}>
                  Reachable Daemon Origin (Tailscale HTTPS, Cloudflare Tunnel, or LAN URL)
                  <input
                    className="gv-input"
                    style={{ marginTop: 4 }}
                    aria-label="Remote pairing base origin URL"
                    placeholder="https://my-box.tailnet.ts.net"
                    value={pairingBaseOrigin}
                    onChange={(e) => setPairingBaseOrigin(e.target.value)}
                  />
                </label>
                {pairingAssessment.warning && (
                  <div className="gv-banner-warn" style={{ fontSize: 11 }}>
                    <ShieldAlert size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                    {pairingAssessment.warning}
                  </div>
                )}
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={mintingPairing || pairingAssessment.posture === 'invalid'}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient || mintingPairingRef.current) return;
                    const reqHostGen = hostGenRef.current;
                    const assessment = assessPairingOrigin(pairingBaseOrigin);
                    if (assessment.posture === 'invalid') {
                      onNotify(assessment.warning ?? 'Enter a valid http:// or https:// pairing origin', 'error');
                      return;
                    }
                    const effectiveOrigin = savePairingOrigin(assessment.origin, reqClient) ?? assessment.origin;
                    mintingPairingRef.current = true;
                    setMintingPairing(true);
                    try {
                      try {
                        const qr = await callWithStepUp<{ code: string; url: string; svg: string }>('remote.pairingQr', {
                          baseUrl: effectiveOrigin,
                          ttlMs: 300_000,
                        });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        if (activeTabRef.current === 'remote') {
                          showPairingSecret(qr.code, qr.url, qr.svg, 300_000);
                        }
                      } catch (qrErr) {
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        if (isStepUpCancelledError(qrErr)) throw qrErr;
                        const res = await callWithStepUp<{ code: string }>('remote.createPairingCode', { ttlMs: 300_000 });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        if (activeTabRef.current === 'remote') {
                          showPairingSecret(res.code, '', '', 300_000);
                        }
                      }
                      onNotify('Issued 5-minute single-use pairing code', 'success');
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen)) {
                        mintingPairingRef.current = false;
                        setMintingPairing(false);
                      }
                    }
                  }}
                >
                  {mintingPairing ? 'Generating…' : 'Generate Pairing Code & QR'}
                </button>
                {pairingCode && (
                  <div className="gv-dest-stack" style={{ alignItems: 'center' }}>
                    <div className="gv-row-between" style={{ width: '100%' }}>
                      <span className="gv-muted" style={{ fontSize: 11 }}>Expires in 5 min (auto-clears on tab switch)</span>
                      <button type="button" className="gv-btn" onClick={clearPairingSecret}>Dismiss</button>
                    </div>
                    <pre className="gv-code" style={{ fontSize: 18, letterSpacing: '0.15em', textAlign: 'center', width: '100%' }}>{pairingCode}</pre>
                    {pairingQrSvg && (
                      <img
                        src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairingQrSvg)}`}
                        alt="Pairing QR Code"
                        style={{ width: 180, height: 180, borderRadius: 8, background: '#fff', padding: 6 }}
                      />
                    )}
                    {pairingUrl && <div className="gv-muted gv-mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>{pairingUrl}</div>}
                  </div>
                )}

                <div className="gv-section-label">Register HTTPS / Browser Web Push</div>
                <input className="gv-input" placeholder="Device ID (from Paired Devices)" value={pushDeviceId} onChange={(e) => setPushDeviceId(e.target.value)} />
                <div className="gv-row-wrap">
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={pushBusy || !pushDeviceId.trim()}
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient || pushBusyRef.current) return;
                      const reqHostGen = hostGenRef.current;
                      const targetDeviceId = pushDeviceId.trim();
                      const runSubscribe = async (forceTakeover: boolean): Promise<void> => {
                        if (pushBusyRef.current) return;
                        pushBusyRef.current = true;
                        setPushBusy(true);
                        try {
                          const res = await subscribeDevicePush(reqClient, targetDeviceId, { forceTakeover });
                          if (!isCurrentHost(reqClient, reqHostGen)) return;
                          onNotify(
                            res.rotated
                              ? 'Rotated VAPID key and subscribed this browser to Web Push'
                              : 'Subscribed this browser to encrypted VAPID Web Push',
                            'success',
                          );
                        } catch (err) {
                          if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                        } finally {
                          if (isCurrentHost(reqClient, reqHostGen)) {
                            pushBusyRef.current = false;
                            setPushBusy(false);
                          }
                        }
                      };
                      pushBusyRef.current = true;
                      setPushBusy(true);
                      let inspected;
                      try {
                        inspected = await inspectBrowserPushState(reqClient);
                      } catch (err) {
                        if (isCurrentHost(reqClient, reqHostGen)) {
                          pushBusyRef.current = false;
                          setPushBusy(false);
                          notifyRpcErr(err);
                        }
                        return;
                      }
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      pushBusyRef.current = false;
                      setPushBusy(false);
                      if (inspected.ownedByOtherHost) {
                        setConfirmAction({
                          title: 'Switch Web Push to This Host?',
                          message: `Web Push is currently bound to another daemon host (${inspected.ownerScope ?? 'another host'}). Switching this browser's push subscription to the current host will stop push notifications from the previous host.`,
                          confirmLabel: 'Switch Push Host',
                          danger: true,
                          run: () => runSubscribe(true),
                        });
                        return;
                      }
                      await runSubscribe(false);
                    }}
                  >
                    {pushBusy ? 'Working…' : 'Subscribe This Browser (VAPID)'}
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={pushBusy || !pushDeviceId.trim()}
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient || pushBusyRef.current) return;
                      const reqHostGen = hostGenRef.current;
                      pushBusyRef.current = true;
                      setPushBusy(true);
                      try {
                        await sendTestPush(reqClient, pushDeviceId.trim());
                        if (isCurrentHost(reqClient, reqHostGen)) onNotify('Sent test Web Push notification', 'success');
                      } catch (err) {
                        if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                      } finally {
                        if (isCurrentHost(reqClient, reqHostGen)) {
                          pushBusyRef.current = false;
                          setPushBusy(false);
                        }
                      }
                    }}
                  >
                    Test Push
                  </button>
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    disabled={pushBusy}
                    onClick={() => {
                      const reqClient = client;
                      if (pushBusyRef.current) return;
                      const reqHostGen = hostGenRef.current;
                      const targetDeviceId = pushDeviceId.trim() || undefined;
                      setConfirmAction({
                        title: 'Unsubscribe from Web Push?',
                        message: 'Disable background Web Push approval and alert notifications for this browser?',
                        confirmLabel: 'Unsubscribe',
                        danger: true,
                        run: async () => {
                          if (pushBusyRef.current) return;
                          pushBusyRef.current = true;
                          setPushBusy(true);
                          try {
                            await unsubscribeDevicePush(reqClient, targetDeviceId);
                            if (isCurrentHost(reqClient, reqHostGen)) onNotify('Unsubscribed browser from Web Push', 'info');
                          } catch (err) {
                            if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                          } finally {
                            if (isCurrentHost(reqClient, reqHostGen)) {
                              pushBusyRef.current = false;
                              setPushBusy(false);
                            }
                          }
                        },
                      });
                    }}
                  >
                    Unsubscribe
                  </button>
                </div>
                <input className="gv-input" placeholder="OR manual HTTPS endpoint (https://push.example.com/hook)" value={pushEndpoint} onChange={(e) => setPushEndpoint(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!pushDeviceId.trim() || !pushEndpoint.trim()}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient) return;
                    const reqHostGen = hostGenRef.current;
                    try {
                      await callWithStepUp('remote.registerPush', { deviceId: pushDeviceId.trim(), endpoint: pushEndpoint.trim() });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setPushEndpoint('');
                      onNotify('Registered push notification endpoint', 'success');
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    }
                  }}
                >
                  Register Manual Endpoint
                </button>
              </div>

              <div className="gv-card">
                <div className="gv-row-between">
                  <strong>Paired Devices ({pairedDevices.length})</strong>
                  {passkeyCount !== null && (
                    <span className={`gv-pill ${passkeyCount > 0 ? 'gv-pill-ok' : ''}`}>
                      {passkeyCount} step-up passkey{passkeyCount === 1 ? '' : 's'}
                    </span>
                  )}
                </div>
                {remoteDevicesRestricted ? (
                  <div className="gv-muted" style={{ fontSize: 12 }}>
                    {pushDeviceId
                      ? <>Paired locally as device <code>{pushDeviceId}</code>. Listing or revoking all paired devices requires owner/admin permissions.</>
                      : 'Listing or revoking paired devices requires owner/admin permissions. Local Web Push registration remains available using your paired device ID.'}
                  </div>
                ) : remoteDevicesError ? (
                  <div className="gv-banner-warn gv-row-between" role="alert" style={{ fontSize: 12 }}>
                    <span>Could not load paired devices: {remoteDevicesError}</span>
                    <button type="button" className="gv-btn" onClick={() => void loadTab('remote')}>Retry</button>
                  </div>
                ) : pairedDevices.length === 0 ? (
                  <div className="gv-muted" style={{ fontSize: 12 }}>No paired remote devices yet.</div>
                ) : (
                  pairedDevices.map((d) => (
                    <div key={d.id} className="gv-row-between" style={{ fontSize: 12 }}>
                      <div>
                        <strong>{d.name}</strong> <code>({d.id})</code>
                        <div className="gv-muted" style={{ fontSize: 11 }}>Scopes: {d.scopes.join(', ')}</div>
                      </div>
                      {d.revokedAt ? (
                        <span className="gv-pill">revoked</span>
                      ) : (
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          onClick={() => setConfirmAction({
                            title: 'Revoke Paired Device?',
                            message: `Revoke access for paired device "${d.name}" (${d.id})? Any active sessions from this device will be disconnected.`,
                            confirmLabel: 'Revoke Device',
                            danger: true,
                            run: () => runStepUpAwareRemoteRpc('remote.revokeDevice', { deviceId: d.id }, `Revoked ${d.name}`),
                          })}
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>

              <div className="gv-card" data-relay-pairing-panel="true">
                <div className="gv-row-between">
                  <strong>E2EE Relay Connection &amp; Pairing</strong>
                  <span className={`gv-pill ${relayStatus?.status === 'registered' ? 'gv-pill-ok' : relayStatus?.enabled ? 'gv-pill-warn' : ''}`}>
                    {relayStatus?.status ?? 'unavailable'}
                  </span>
                </div>
                <div className="gv-muted" style={{ fontSize: 12 }}>
                  {relayStatus?.words ?? 'Mint a per-device gvrelay1.* payload to connect through a zero-knowledge E2EE relay when direct LAN/Tailnet access is unavailable.'}
                </div>
                {relayStatus?.rendezvousId && (
                  <div className="gv-row-wrap" style={{ fontSize: 11, gap: 6 }}>
                    <span className="gv-pill gv-mono">rid: {relayStatus.rendezvousId.slice(0, 18)}…</span>
                    <span className="gv-pill">pipes: {relayStatus.activePipes ?? 0}</span>
                  </div>
                )}
                <input
                  className="gv-input"
                  aria-label="Relay WebSocket URL"
                  placeholder="wss://relay.example.com/ws (configure remote.relayUrl)"
                  value={relayUrlInput}
                  onChange={(e) => setRelayUrlInput(e.target.value)}
                />
                {!relayUrlInput.trim() && (
                  <div className="gv-banner-warn" style={{ fontSize: 11 }}>
                    <ShieldAlert size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                    No relay URL configured. Set <code>remote.relayUrl</code> or enter your self-hosted E2EE relay WebSocket URL (<code>wss://...</code>) to mint a relay pairing payload.
                  </div>
                )}
                <div className="gv-row">
                  <input
                    className="gv-input"
                    style={{ flex: 1 }}
                    aria-label="Relay target device ID"
                    placeholder="Paired Device ID"
                    value={relayDeviceId}
                    onChange={(e) => setRelayDeviceId(e.target.value)}
                  />
                  <input
                    className="gv-input"
                    style={{ flex: 1 }}
                    aria-label="Relay pairing label"
                    placeholder="Label (optional)"
                    value={relayLabel}
                    onChange={(e) => setRelayLabel(e.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={mintingRelay || !relayDeviceId.trim() || !relayUrlInput.trim()}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient || mintingRelayRef.current) return;
                    const reqHostGen = hostGenRef.current;
                    const dev = pairedDevices.find((d) => d.id === relayDeviceId.trim());
                    mintingRelayRef.current = true;
                    setMintingRelay(true);
                    try {
                      const res = await callWithStepUp<{
                        payload: string;
                        qr?: { readonly svg?: string };
                      }>('relay.pairing.mint', {
                        deviceId: relayDeviceId.trim(),
                        name: dev?.name ?? 'Relay Client',
                        relayUrl: relayUrlInput.trim(),
                        ...(relayLabel.trim() ? { label: relayLabel.trim() } : {}),
                      });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      if (activeTabRef.current === 'remote') {
                        showMintedRelaySecret(res.payload, res.qr?.svg ?? '', 300_000);
                      }
                      await loadTab();
                      if (isCurrentHost(reqClient, reqHostGen)) onNotify('Minted E2EE relay pairing payload (auto-clears in 5 min)', 'success');
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen)) {
                        mintingRelayRef.current = false;
                        setMintingRelay(false);
                      }
                    }
                  }}
                >
                  {mintingRelay ? 'Minting…' : 'Mint Relay Pairing (gvrelay1)'}
                </button>
                {mintedRelayPayload && (
                  <div className="gv-dest-stack" style={{ alignItems: 'center' }}>
                    <div className="gv-row-between" style={{ width: '100%' }}>
                      <span className="gv-muted" style={{ fontSize: 11 }}>Sensitive E2EE relay credential (auto-clears on tab switch or after 5 min)</span>
                      <button type="button" className="gv-btn" onClick={clearMintedRelaySecret}>Dismiss</button>
                    </div>
                    <pre className="gv-code" style={{ width: '100%', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                      {mintedRelayPayload}
                    </pre>
                    {mintedRelayQrSvg && (
                      <img
                        src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(mintedRelayQrSvg)}`}
                        alt="Relay Pairing QR Code"
                        style={{ width: 160, height: 160, borderRadius: 8, background: '#fff', padding: 6 }}
                      />
                    )}
                  </div>
                )}
                {relayCodes.length > 0 && (
                  <>
                    <div className="gv-section-label">Active Relay Codes ({relayCodes.length})</div>
                    {relayCodes.map((c) => (
                      <div key={c.id} className="gv-row-between" style={{ fontSize: 12 }}>
                        <span><strong>{c.name}</strong> <code>({c.deviceId})</code></span>
                        {c.revokedAt ? (
                          <span className="gv-pill">revoked</span>
                        ) : (
                          <button
                            type="button"
                            className="gv-btn gv-btn-danger"
                            onClick={() => setConfirmAction({
                              title: 'Revoke Relay Code?',
                              message: `Revoke E2EE relay pairing code for "${c.name}" (${c.deviceId})?`,
                              confirmLabel: 'Revoke Code',
                              danger: true,
                              run: () => runStepUpAwareRemoteRpc('relay.codes.revoke', { id: c.id }, `Revoked relay code for ${c.name}`),
                            })}
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    ))}
                  </>
                )}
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

          {tab === 'infra' && (
            <InfraView
              key={activeEnvironmentId ?? clientHostKey}
              client={client}
              state={state}
              activeRouteUrl={activeRouteUrl}
              poolEnvironments={poolEnvironments}
              activeEnvironmentId={activeEnvironmentId}
              onConnectClusterRoute={onConnectClusterRoute}
              onClusterRoutesLoaded={onClusterRoutesLoaded}
              onSelectEnvironment={onSelectEnvironment}
              onDisconnectEnvironment={onDisconnectEnvironment}
              onNotify={onNotify}
            />
          )}

          {tab === 'power' && (() => {
            const activeLeases = powerStatus?.leases ?? [];
            const hasActiveLeases = activeLeases.length > 0;
            const keepAwakeState = powerStatus?.keepAwake?.state ?? (powerStatus?.active ? 'held' : 'off');
            const keepAwakeNote = powerStatus?.keepAwake?.note ?? null;
            const workHeld = powerStatus?.work?.held === true;
            const powerSource = powerStatus?.powerSource ?? 'unknown';
            const disconnected = !client || state.connection !== 'connected';
            return (
              <div className="gv-card" style={{ maxWidth: 560 }}>
                <strong>OS Keep-Awake Sleep Inhibitor</strong>
                <div className="gv-row-between">
                  <span>
                    Status: <strong>{powerStatus?.active ? 'Awake Lock Active' : 'Inactive'}</strong> ({powerStatus?.backend ?? 'none'})
                  </span>
                  <button
                    type="button"
                    className={`gv-btn ${hasActiveLeases ? 'gv-btn-danger' : 'gv-btn-accent'}`}
                    disabled={powerBusy || disconnected}
                    onClick={() => {
                      const reqClient = client;
                      if (!reqClient || powerBusy || state.connection !== 'connected') return;
                      const reqHostGen = hostGenRef.current;
                      const runPowerAction = async (releaseAll: boolean): Promise<void> => {
                        const opGen = ++loadGenRef.current;
                        setPowerBusy(true);
                        try {
                          const res = releaseAll
                            ? await callWithStepUp<{ released: number; status: PowerStatusView }>('power.keepAwake.release', { all: true })
                            : await callWithStepUp<{ status: PowerStatusView }>('power.keepAwake.acquire', { reason: 'GoodVibes WebUI keep-awake', source: 'webui' });
                          if (opGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== 'power') return;
                          setPowerStatus(res.status);
                        } catch (err) {
                          if (opGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== 'power') return;
                          notifyRpcErr(err);
                        } finally {
                          if (opGen === loadGenRef.current && isCurrentHost(reqClient, reqHostGen) && activeTabRef.current === 'power') {
                            setPowerBusy(false);
                          }
                        }
                      };
                      if (hasActiveLeases) {
                        setConfirmAction({
                          title: 'Release All Keep-Awake Leases?',
                          message: `Release all ${activeLeases.length} active daemon-wide keep-awake lease(s), including leases held by CLI jobs or scheduled runs? The machine may sleep once released.`,
                          confirmLabel: `Release All (${activeLeases.length})`,
                          danger: true,
                          run: () => runPowerAction(true),
                        });
                        return;
                      }
                      void runPowerAction(false);
                    }}
                  >
                    {hasActiveLeases ? `Release Lease (${activeLeases.length})` : 'Keep Machine Awake'}
                  </button>
                </div>
                <div className="gv-row-wrap" style={{ fontSize: 12, gap: 8 }}>
                  <span className="gv-pill">keep-awake: {keepAwakeState}</span>
                  <span className="gv-pill">leases: {activeLeases.length}</span>
                  <span className="gv-pill">work lock: {workHeld ? 'held' : 'idle'}</span>
                  <span className="gv-pill">power: {powerSource}</span>
                  {powerStatus?.blockedByBattery && (
                    <span className="gv-pill">paused on battery</span>
                  )}
                </div>
                {keepAwakeNote && (
                  <div className="gv-banner-warn" style={{ fontSize: 12 }}>
                    <ShieldAlert size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                    {keepAwakeNote}
                  </div>
                )}
                <Suspense fallback={<div className="gv-lazy-fallback">Loading Power Policy Controls…</div>}>
                  <DaemonOpsPanel client={client} connected={state.connection === 'connected'} focus="power" onNotify={onNotify} />
                </Suspense>
              </div>
            );
          })()}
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
