import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Clock, Globe, KeyRound, MessageSquare, Plug, Power, Radio, Server, ShieldAlert, Smartphone, Trash2, Upload } from 'lucide-react';
import {
  deletedKeyNote,
  isSigningIn,
  mcpServerAfterCallsLine,
  mcpServerNeedLabel,
  mcpServerSignInLine,
  splitCommandLine,
  variableChanges,
  type DeletedKey,
  type McpServerAfterCalls,
  type McpServerSignIn as McpServerSignInState,
  type McpServerVariable,
  type McpVariableDraft,
} from '@goodvibes/contracts';
import { SCHEDULES_AND_WATCHERS, scheduleTimeText, type ListedSchedule } from '@goodvibes/contracts/schedules';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import type { ClientRuntimeState, EnvironmentPoolRecord, GoodVibesClient, MessagingChannel } from '@goodvibes/client-runtime';
import { channelListener, missingSecretsText, relayBase64UrlDecode, relayBase64UrlEncode, typedAccountIds } from '@goodvibes/client-runtime';
import { localhostAddress } from '../lib/address-settings.ts';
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
import { ChannelAccountSetup } from './ChannelAccountSetup.tsx';
import { McpProjectSelect } from './McpProjectSelect.tsx';
import { McpKeyFields, McpServerKey, McpVariableFields } from './McpServerKey.tsx';
import { McpServerSignIn } from './McpServerSignIn.tsx';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';
import { PhoneNodeView } from './PhoneNodeView.tsx';
import { ProgramSwitches } from './ProgramSwitches.tsx';
import { ProjectTag } from './ProjectTag.tsx';

const DaemonOpsPanel = lazy(() =>
  import('./DaemonOpsPanel.tsx').then((m) => ({ default: m.DaemonOpsPanel })),
);
const EcosystemOpsPanel = lazy(() =>
  import('./EcosystemOpsPanel.tsx').then((m) => ({ default: m.EcosystemOpsPanel })),
);

const SCHEDULE_SWITCHES = [SCHEDULES_AND_WATCHERS];

export type PlacesTab ='mcp' | 'secrets' | 'schedules' | 'channels' | 'remote' | 'phone' | 'power' | 'infra';

export interface PasskeyCredentialView {
  readonly credentialId: string;
  readonly label: string;
  readonly algorithm?: string | undefined;
  readonly principalId?: string | undefined;
  readonly deviceId?: string | undefined;
  readonly createdAt?: number | undefined;
  readonly revokedAt?: number | undefined;
}

interface ChannelDlqItemView {
  readonly id: string;
  readonly channelId: string;
  readonly originalTarget: string;
  readonly text: string;
  readonly errorReason: string;
  readonly status: string;
  readonly attempts?: number | undefined;
  readonly createdAt: number;
}

interface ScheduleRunView {
  readonly id: string;
  readonly scheduleId: string;
  readonly ranAt: number;
  readonly status: string;
  readonly note?: string | undefined;
}

interface TelegramQuarantineReviewView {
  readonly id: string;
  readonly channelId: string;
  readonly sender: string;
  readonly content: string;
  readonly state: string;
  readonly createdAt: number;
}

interface CompanionTokenView {
  readonly id: string;
  readonly surface: string;
  readonly peerId?: string | undefined;
  readonly createdAt: number;
  readonly rotatedAt?: number | undefined;
  readonly revokedAt?: number | undefined;
}

interface ClusterStatusSnapshot {
  readonly group: {
    readonly inGroup: boolean;
    readonly nodeId: string;
    readonly label: string;
    readonly version: string;
    readonly groupId: string | null;
    readonly groupName: string | null;
    readonly keyGeneration: number;
    readonly synced: boolean;
    readonly members: readonly {
      readonly nodeId: string;
      readonly label: string;
      readonly version: string;
      readonly revoked: boolean;
    }[];
  };
  readonly mesh: {
    readonly listening: { readonly host: string; readonly port: number; readonly url: string } | null;
    readonly connectedPeers: readonly string[];
    readonly waitingPeers?: readonly string[] | undefined;
  };
  readonly workerCount: number;
}

/**
 * Execute the full WebAuthn passkey registration ceremony (`stepup.registration.begin` ->
 * `navigator.credentials.create({ publicKey })` -> `stepup.registration.complete`).
 */
export async function registerBrowserPasskey(input: {
  readonly callRpc: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
  readonly label: string;
  readonly principalId?: string | undefined;
  readonly credentialsCreate?: ((options: CredentialCreationOptions) => Promise<Credential | null>) | undefined;
  readonly origin?: string | undefined;
  readonly hostname?: string | undefined;
}): Promise<PasskeyCredentialView> {
  const credentialsCreate = input.credentialsCreate
    ?? (typeof navigator !== 'undefined' && navigator.credentials?.create
      ? (opts: CredentialCreationOptions) => navigator.credentials.create(opts)
      : undefined);
  if (!credentialsCreate) {
    throw new Error('WebAuthn passkey registration is unavailable in this browser.');
  }

  const label = input.label.trim() || 'Local Passkey';
  const principalId = input.principalId?.trim() || 'owner';
  const fallbackHost = input.hostname ?? (typeof window !== 'undefined' ? window.location.hostname : undefined) ?? 'localhost';
  const browserOrigin = input.origin ?? (typeof window !== 'undefined' ? window.location.origin : undefined);

  let beginRes: {
    readonly challenge: string;
    readonly principalId: string;
    readonly rpId: string;
    readonly label: string;
    readonly issuedAt: number;
    readonly expiresAt: number;
  };
  try {
    beginRes = await input.callRpc('stepup.registration.begin', { principalId, label });
  } catch (err) {
    if (err instanceof Error && /rpId is required/i.test(err.message)) {
      beginRes = await input.callRpc('stepup.registration.begin', { principalId, label, rpId: fallbackHost });
    } else {
      throw err;
    }
  }

  const challengeBytes = relayBase64UrlDecode(beginRes.challenge);
  const challengeBuf = new ArrayBuffer(challengeBytes.byteLength);
  new Uint8Array(challengeBuf).set(challengeBytes);

  const userIdBytes = new TextEncoder().encode(beginRes.principalId);
  const userIdBuf = new ArrayBuffer(userIdBytes.byteLength);
  new Uint8Array(userIdBuf).set(userIdBytes);

  const timeout = Math.max(15_000, Math.min(300_000, beginRes.expiresAt - beginRes.issuedAt));
  const created = await credentialsCreate({
    publicKey: {
      challenge: challengeBuf,
      rp: { id: beginRes.rpId, name: 'GoodVibes' },
      user: {
        id: userIdBuf,
        name: beginRes.principalId,
        displayName: beginRes.label,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -8 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        userVerification: 'required',
      },
      attestation: 'none',
      timeout,
    },
  });
  if (!created || created.type !== 'public-key') {
    throw new Error('Passkey registration was cancelled.');
  }

  const pk = created as PublicKeyCredential;
  const attResp = pk.response as AuthenticatorAttestationResponse;
  const clientDataJSONBase64Url = relayBase64UrlEncode(new Uint8Array(attResp.clientDataJSON));
  const attestationObjectBase64Url = attResp.attestationObject
    ? relayBase64UrlEncode(new Uint8Array(attResp.attestationObject))
    : undefined;
  const authDataBuf = !attestationObjectBase64Url && typeof attResp.getAuthenticatorData === 'function'
    ? attResp.getAuthenticatorData()
    : null;
  const authenticatorDataBase64Url = authDataBuf
    ? relayBase64UrlEncode(new Uint8Array(authDataBuf))
    : undefined;
  const validHttpOrigin = browserOrigin && /^https?:\/\//i.test(browserOrigin) ? browserOrigin : undefined;

  return input.callRpc<PasskeyCredentialView>('stepup.registration.complete', {
    challenge: beginRes.challenge,
    clientDataJSONBase64Url,
    ...(attestationObjectBase64Url ? { attestationObjectBase64Url } : {}),
    ...(authenticatorDataBase64Url ? { authenticatorDataBase64Url } : {}),
    ...(validHttpOrigin ? { expectedOrigin: validHttpOrigin } : {}),
    requireUserVerification: true,
  });
}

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
  readonly activeProjectId?: string | undefined;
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
    activeProjectId,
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

  const [mcpServers, setMcpServers] = useState<Array<{
    readonly id: string;
    readonly transport: string;
    readonly target?: string | undefined;
    readonly project?: string | undefined;
    readonly status?: 'connected' | 'reconnecting' | 'offline' | undefined;
    readonly lastError?: string | undefined;
    readonly lastAttemptAt?: number | undefined;
    readonly nextRetryAt?: number | undefined;
    readonly attemptCount?: number | undefined;
    readonly afterCalls?: McpServerAfterCalls | undefined;
    readonly changedTools?: readonly string[] | undefined;
    readonly variables?: readonly McpServerVariable[] | undefined;
    readonly toolCount: number;
    readonly digest?: string | undefined;
  } & McpServerSignInState>>([]);
  const [reconnectingMcpId, setReconnectingMcpId] = useState<string | null>(null);
  const [mcpId, setMcpId] = useState('');
  const [mcpCmd, setMcpCmd] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpProject, setMcpProject] = useState('');
  const [mcpKey, setMcpKey] = useState('');
  const [mcpKeyHeader, setMcpKeyHeader] = useState('');
  const [mcpVariables, setMcpVariables] = useState<readonly McpVariableDraft[]>([]);
  /** The server whose key or variables are being changed. */
  const [openMcpId, setOpenMcpId] = useState<string | null>(null);

  const [secretKeys, setSecretKeys] = useState<Array<{ key: string; scope: string; updatedAt: number }>>([]);
  const [secKey, setSecKey] = useState('');
  const [secVal, setSecVal] = useState('');

  const [schedules, setSchedules] = useState<Array<ListedSchedule & { id: string; name: string; projectId?: string; prompt: string; enabled: boolean }>>([]);
  const [defaultTimeZone, setDefaultTimeZone] = useState('');
  const [scheduleRuns, setScheduleRuns] = useState<ScheduleRunView[]>([]);
  const [schName, setSchName] = useState('');
  const [schCron, setSchCron] = useState('0 9 * * *');
  const [schPrompt, setSchPrompt] = useState('');

  const [channels, setChannels] = useState<MessagingChannel[]>([]);
  const channelsRef = useRef(channels);
  channelsRef.current = channels;
  const channelName = (id: string): string => channels.find((channel) => channel.id === id)?.label ?? id;
  const channelReadingRef = useRef({ last: 0, shown: 0 });
  /** Answers `false` when a later reading of the channels is shown already. */
  const showChannels = (profiles: MessagingChannel[], reading: number): boolean => {
    if (reading < channelReadingRef.current.shown) return false;
    channelReadingRef.current.shown = reading;
    setChannels(profiles);
    return true;
  };
  const [channelDlq, setChannelDlq] = useState<ChannelDlqItemView[]>([]);
  const [telegramReviews, setTelegramReviews] = useState<TelegramQuarantineReviewView[]>([]);
  const [tgQuarantineUnknown, setTgQuarantineUnknown] = useState(true);
  const [tgAllowedSenders, setTgAllowedSenders] = useState('');
  const [channelAllowedSendersById, setChannelAllowedSendersById] = useState<Record<string, string>>({});
  const accountDraftsRef = useRef(channelAllowedSendersById);
  accountDraftsRef.current = channelAllowedSendersById;
  const [channelListenerBusyId, setChannelListenerBusyId] = useState<string | null>(null);
  const [chKind, setChKind] = useState<'webhook' | 'slack' | 'discord' | 'telegram' | 'whatsapp' | 'ntfy' | 'homeassistant' | 'matrix' | 'teams' | 'mattermost' | 'irc'>('webhook');
  const [chLabel, setChLabel] = useState('');
  const [chTarget, setChTarget] = useState('');
  const [chProjectId, setChProjectId] = useState('');

  const [pairingBaseOrigin, setPairingBaseOrigin] = useState<string>(() => getDefaultPairingOrigin(client));
  const [pairingGrantAdmin, setPairingGrantAdmin] = useState(true);
  const [pairingCode, setPairingCode] = useState<string | null>(null);
  const [pairingQrSvg, setPairingQrSvg] = useState('');
  const [pairingUrl, setPairingUrl] = useState('');
  const [pairedDevices, setPairedDevices] = useState<Array<{ id: string; name: string; principalId: string; scopes: readonly string[]; revokedAt?: number }>>([]);
  const [renamingDeviceId, setRenamingDeviceId] = useState<string | null>(null);
  const [renameDeviceDraft, setRenameDeviceDraft] = useState('');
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
  const [passkeys, setPasskeys] = useState<PasskeyCredentialView[]>([]);
  const [passkeyCount, setPasskeyCount] = useState<number | null>(null);
  const [passkeyLabel, setPasskeyLabel] = useState('');
  const [registeringPasskey, setRegisteringPasskey] = useState(false);
  const passkeyAddress = localhostAddress();
  const [stepUpScope, setStepUpScope] = useState<'off' | 'relay' | 'all-remote'>('off');
  const [stepUpScopeBusy, setStepUpScopeBusy] = useState(false);
  const [companionTokens, setCompanionTokens] = useState<CompanionTokenView[]>([]);
  const [companionSurface, setCompanionSurface] = useState('cli');
  const [companionPeerId, setCompanionPeerId] = useState('');
  const [mintedCompanionToken, setMintedCompanionToken] = useState('');
  const [apnsTeamId, setApnsTeamId] = useState('');
  const [apnsKeyId, setApnsKeyId] = useState('');
  const [apnsBundleId, setApnsBundleId] = useState('');
  const [apnsSandbox, setApnsSandbox] = useState(false);
  const [apnsPrivateKeyPem, setApnsPrivateKeyPem] = useState('');
  const [fcmServiceAccountJson, setFcmServiceAccountJson] = useState('');

  // Cluster Mesh Group state (rendered in Infra & Mesh tab)
  const [clusterStatus, setClusterStatus] = useState<ClusterStatusSnapshot | null>(null);
  const [clusterDisabled, setClusterDisabled] = useState(false);
  const [meshGroupName, setMeshGroupName] = useState('');
  const [meshGroupJoinKey, setMeshGroupJoinKey] = useState('');
  const [createdGroupJoinKey, setCreatedGroupJoinKey] = useState('');
  const [admitNodeId, setAdmitNodeId] = useState('');
  const [admitLabel, setAdmitLabel] = useState('');
  const [admitVersion, setAdmitVersion] = useState(GOODVIBES_VERSION);
  const [admitPubKeysJson, setAdmitPubKeysJson] = useState('');
  const [admitJoinKey, setAdmitJoinKey] = useState('');
  const [admittedBundleJson, setAdmittedBundleJson] = useState('');
  const [joinNodeKeysJson, setJoinNodeKeysJson] = useState('');
  const [joinBundleJson, setJoinBundleJson] = useState('');
  const [meshListenHost, setMeshListenHost] = useState('127.0.0.1');
  const [meshListenPort, setMeshListenPort] = useState('4890');
  const [meshConnectPeerId, setMeshConnectPeerId] = useState('');
  const [meshConnectPeerUrl, setMeshConnectPeerUrl] = useState('');
  const [meshWorkerNodeId, setMeshWorkerNodeId] = useState('');
  const [meshWorkerLabel, setMeshWorkerLabel] = useState('');
  const [meshWorkerEndpoint, setMeshWorkerEndpoint] = useState('');
  const [meshWorkerCaps, setMeshWorkerCaps] = useState('linux');
  const [forgetTargetNodeId, setForgetTargetNodeId] = useState('');
  const [forgetReason, setForgetReason] = useState('');
  const [rotateJoinKey, setRotateJoinKey] = useState(false);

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
      setReconnectingMcpId(null);
      setSecretKeys([]);
      setSecKey('');
      setSecVal('');
      setSchedules([]);
      setScheduleRuns([]);
      setChannels([]);
      setChannelDlq([]);
      setTelegramReviews([]);
      setChannelAllowedSendersById({});
      setChannelListenerBusyId(null);
      setChProjectId('');
      setPairingBaseOrigin(getDefaultPairingOrigin(client));
      setPairedDevices([]);
      setRenamingDeviceId(null);
      setRenameDeviceDraft('');
      setRelayStatus(null);
      setRelayCodes([]);
      setRelayDeviceId('');
      setRelayLabel('');
      setRelayUrlInput('');
      setPasskeys([]);
      setPasskeyCount(null);
      setPasskeyLabel('');
      setRegisteringPasskey(false);
      setStepUpScope('off');
      setStepUpScopeBusy(false);
      setCompanionTokens([]);
      setMintedCompanionToken('');
      setApnsPrivateKeyPem('');
      setFcmServiceAccountJson('');
      setClusterStatus(null);
      setClusterDisabled(false);
      setMeshGroupJoinKey('');
      setCreatedGroupJoinKey('');
      setAdmitJoinKey('');
      setAdmittedBundleJson('');
      setJoinNodeKeysJson('');
      setJoinBundleJson('');
      setForgetTargetNodeId('');
      setForgetReason('');
      setRotateJoinKey(false);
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
        const [res, runsRes] = await Promise.all([
          reqClient.call<{ schedules: typeof schedules; defaultTimeZone?: string }>('schedules.list', {}),
          reqClient.call<{ runs?: ScheduleRunView[] }>('schedules.runs', { limit: 50 }).catch(() => ({ runs: [] })),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        setSchedules(res.schedules ?? []);
        setDefaultTimeZone(res.defaultTimeZone ?? '');
        setScheduleRuns(Array.isArray(runsRes?.runs) ? runsRes.runs : []);
      } else if (targetTab === 'channels') {
        const reading = ++channelReadingRef.current.last;
        const [res, dlqRes, reviewsRes] = await Promise.all([
          reqClient.call<{ profiles: typeof channels }>('channels.listProfiles', {}),
          reqClient.call<{ items?: ChannelDlqItemView[] }>('channels.dlq.list', { status: 'queued' }).catch(() => ({ items: [] })),
          reqClient.call<{ reviews?: TelegramQuarantineReviewView[] }>('channels.delegated.list', { state: 'pending' }).catch(() => ({ reviews: [] })),
        ]);
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
        const profiles = res.profiles ?? [];
        showChannels(profiles, reading);
        const nextAllowedById: Record<string, string> = {};
        let firstTelegram: (typeof profiles)[number] | undefined;
        for (const p of profiles) {
          // Where an account is required the field shows what is saved, and holds a draft only while it is edited.
          if (!p.accountRequired && Array.isArray(p.allowedSenderIds) && p.allowedSenderIds.length > 0) {
            nextAllowedById[p.id] = p.allowedSenderIds.join(', ');
          }
          if (!firstTelegram && p.kind === 'telegram') {
            firstTelegram = p;
          }
        }
        setChannelAllowedSendersById(nextAllowedById);
        if (firstTelegram) {
          if (typeof firstTelegram.quarantineNonOwner === 'boolean') {
            setTgQuarantineUnknown(firstTelegram.quarantineNonOwner);
          }
          if (Array.isArray(firstTelegram.allowedSenderIds)) {
            setTgAllowedSenders(firstTelegram.allowedSenderIds.join(', '));
          }
        }
        setChannelDlq(Array.isArray(dlqRes?.items) ? dlqRes.items : []);
        setTelegramReviews(Array.isArray(reviewsRes?.reviews) ? reviewsRes.reviews : []);
      } else if (targetTab === 'infra') {
        try {
          const st = await reqClient.call<ClusterStatusSnapshot>('cluster.status', {});
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          setClusterDisabled(false);
          setClusterStatus(st);
        } catch (clusterErr) {
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          if (isRpcNotFound(clusterErr)) {
            setClusterDisabled(true);
            setClusterStatus(null);
          }
        }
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
          const [relayRes, codesRes, credsRes, routesRes, companionRes, scopeRes, legacyStepUpRes] = await Promise.all([
            reqClient.call<NonNullable<typeof relayStatus>>('relay.reachability.status', {}).catch(() => null),
            reqClient.call<{ codes?: typeof relayCodes }>('relay.codes.list', {}).catch(() => null),
            reqClient.call<{ credentials?: readonly PasskeyCredentialView[] }>('stepup.credentials.list', {}).catch(() => null),
            fetchClusterNodeRoutes(reqClient).catch(() => ({ available: false, source: 'disabled' as const, routes: [] })),
            reqClient.call<{ tokens?: readonly CompanionTokenView[] }>('pairing.companion.list', {}).catch(() => null),
            reqClient.call<{ value?: unknown }>('settings.get', { key: 'remote.stepUpScope' }).catch(() => ({ value: undefined })),
            reqClient.call<{ value?: unknown }>('settings.get', { key: 'remote.requireStepUpForMutations' }).catch(() => ({ value: undefined })),
          ]);
          if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== targetTab) return;
          setRelayStatus(relayRes);
          if (relayRes?.relayUrl) {
            setRelayUrlInput(relayRes.relayUrl);
          }
          setRelayCodes(codesRes?.codes ?? []);
          const nextCreds = Array.isArray(credsRes?.credentials) ? [...credsRes.credentials] : [];
          setPasskeys(nextCreds);
          setPasskeyCount(Array.isArray(credsRes?.credentials) ? nextCreds.length : null);
          const rawScope = scopeRes?.value;
          if (rawScope === 'off' || rawScope === 'relay' || rawScope === 'all-remote') {
            setStepUpScope(rawScope);
          } else if (legacyStepUpRes?.value === true) {
            setStepUpScope('relay');
          } else {
            setStepUpScope('off');
          }
          setCompanionTokens(Array.isArray(companionRes?.tokens) ? [...companionRes.tokens] : []);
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
      setMintedCompanionToken('');
      setApnsPrivateKeyPem('');
      setFcmServiceAccountJson('');
    }
    if (tab !== 'infra') {
      setMeshGroupJoinKey('');
      setCreatedGroupJoinKey('');
      setAdmitJoinKey('');
      setAdmittedBundleJson('');
      setJoinNodeKeysJson('');
      setForgetTargetNodeId('');
      setForgetReason('');
      setRotateJoinKey(false);
    }
    if (state.connection === 'connected') void loadTab();
    return () => {
      loadGenRef.current += 1;
      setPowerBusy(false);
    };
  }, [tab, state.connection, client]);

  /** Show the saved accounts again in the field of this channel. */
  const dropAccountDraft = (channelId: string): void => {
    setChannelAllowedSendersById((prev) => {
      const { [channelId]: _draft, ...rest } = prev;
      return rest;
    });
  };

  // A channel begins to listen or stops, gets an account through its one-time code, or is changed elsewhere. What is being typed stays.
  useEffect(() => {
    const reqClient = client;
    if (!reqClient || tab !== 'channels' || state.channelChanges === undefined) return;
    const reqHostGen = hostGenRef.current;
    const reading = ++channelReadingRef.current.last;
    void reqClient.call<{ profiles?: typeof channels }>('channels.listProfiles', {}).then((res) => {
      if (!isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== 'channels') return;
      const profiles = res.profiles ?? [];
      const before = channelsRef.current;
      if (!showChannels(profiles, reading)) return;
      for (const now of profiles) {
        const { accountCode, allowedSenderIds = [] } = before.find(({ id }) => id === now.id) ?? {};
        const ids = now.allowedSenderIds ?? [];
        if (!accountCode || now.accountCode || ids.length <= allowedSenderIds.length) continue;
        const typed = accountDraftsRef.current[now.id];
        if (typed !== undefined && typedAccountIds(now.kind, typed).join(',') === ids.join(',')) continue;
        dropAccountDraft(now.id);
        onNotify(`Your account was added to ${now.label}`, 'success');
      }
    }).catch(() => {});
  }, [state.channelChanges]);

  const giveMcpServerToProject = async (id: string, project: string): Promise<void> => {
    const reqClient = client;
    if (!reqClient) return;
    const reqHostGen = hostGenRef.current;
    try {
      await callWithStepUp('mcp.servers.add', { id, replace: true, project });
      if (isCurrentHost(reqClient, reqHostGen)) await loadTab('mcp');
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    }
  };

  /** Gives a server another key or other variables. Returns whether that is saved; the row says when the server refuses them. */
  const changeMcpServer = async (id: string, change: Readonly<Record<string, unknown>>): Promise<boolean> => {
    const reqClient = client;
    if (!reqClient) return false;
    const reqHostGen = hostGenRef.current;
    try {
      await callWithStepUp('mcp.servers.add', { id, replace: true, ...change });
      if (isCurrentHost(reqClient, reqHostGen)) await loadTab('mcp');
      return true;
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
      return false;
    }
  };

  // A server can end or come back at any time.
  const showsMcpServers = tab === 'mcp' && state.connection === 'connected';
  useEffect(() => {
    if (!showsMcpServers || !client) return undefined;
    const reqClient = client;
    const reqHostGen = hostGenRef.current;
    const timer = setInterval(() => {
      const reqGen = loadGenRef.current;
      void reqClient.call<{ servers?: typeof mcpServers }>('mcp.servers.list', {}).then((res) => {
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== 'mcp') return;
        setMcpServers(res.servers ?? []);
      }).catch(() => {});
    }, 5_000);
    return () => clearInterval(timer);
  }, [showsMcpServers, client]);

  // The links to the other machines come and go by themselves.
  const showsMeshLinks = tab === 'infra' && state.connection === 'connected' && clusterStatus?.group.inGroup === true;
  useEffect(() => {
    if (!showsMeshLinks || !client) return undefined;
    const reqClient = client;
    const reqHostGen = hostGenRef.current;
    const timer = setInterval(() => {
      const reqGen = loadGenRef.current;
      void reqClient.call<ClusterStatusSnapshot>('cluster.status', {}).then((st) => {
        if (reqGen !== loadGenRef.current || !isCurrentHost(reqClient, reqHostGen) || activeTabRef.current !== 'infra') return;
        setClusterStatus(st);
      }).catch(() => {});
    }, 5_000);
    return () => clearInterval(timer);
  }, [showsMeshLinks, client]);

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
                {mcpUrl.trim() ? (
                  <McpKeyFields
                    value={mcpKey}
                    header={mcpKeyHeader}
                    placeholder="Key, if the server wants one, or where it is kept: op://…"
                    onValue={setMcpKey}
                    onHeader={setMcpKeyHeader}
                  />
                ) : mcpCmd.trim() ? (
                  <McpVariableFields drafts={mcpVariables} onChange={setMcpVariables} />
                ) : null}
                <McpProjectSelect label="Projects that get its tools" projects={state.projects} value={mcpProject} onChange={setMcpProject} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!mcpId.trim() || (!mcpCmd.trim() && !mcpUrl.trim())}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient) return;
                    const reqHostGen = hostGenRef.current;
                    const variables = variableChanges(mcpVariables);
                    if (!mcpUrl.trim() && 'problem' in variables) {
                      onNotify(variables.problem, 'error');
                      return;
                    }
                    if (mcpUrl.trim() && mcpKeyHeader.trim() && !mcpKey.trim()) {
                      onNotify('The header is there, but no key.', 'error');
                      return;
                    }
                    try {
                      const added = await callWithStepUp<{ id: string } & McpServerSignInState>('mcp.servers.add', {
                        id: mcpId.trim(),
                        project: mcpProject,
                        ...(mcpUrl.trim()
                          ? {
                              transport: 'http',
                              url: mcpUrl.trim(),
                              ...(mcpKey.trim() ? { key: { value: mcpKey.trim(), ...(mcpKeyHeader.trim() ? { header: mcpKeyHeader.trim() } : {}) } } : {}),
                            }
                          : {
                              transport: 'stdio',
                              command: splitCommandLine(mcpCmd),
                              // The program of one project runs in its folder, as one added in the terminal does.
                              ...(mcpProject ? { cwd: mcpProject } : {}),
                              ...('changes' in variables ? { variables: variables.changes } : {}),
                            }),
                      });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setMcpId('');
                      setMcpCmd('');
                      setMcpUrl('');
                      setMcpKey('');
                      setMcpKeyHeader('');
                      setMcpVariables([]);
                      await loadTab();
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      const need = mcpServerSignInLine(added);
                      if (need) onNotify(`The MCP server "${added.id}" is saved. ${need}`, 'info');
                      else onNotify('Connected MCP server & pinned tool digest', 'success');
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
                  disabled={!activeCwd || activeCwd === '.'}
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
                          if (isCurrentHost(reqClient, reqHostGen)) {
                            onNotify([`Imported ${res.imported.length} server(s) from .mcp.json`, ...res.warnings].join('. '), 'success');
                          }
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
                <strong>MCP Servers ({mcpServers.length})</strong>
                {mcpServers.map((s) => {
                  const status = s.status ?? 'connected';
                  const pillClass =
                    status === 'connected'
                      ? 'gv-pill gv-pill-ok'
                      : status === 'reconnecting'
                        ? 'gv-pill gv-pill-warn'
                        : 'gv-pill gv-pill-danger';
                  const isReconnectingThis = reconnectingMcpId === s.id;
                  const need = mcpServerNeedLabel(s);
                  const isProgram = s.transport === 'stdio';
                  /** The field is there by itself when the server wants a key, and otherwise on demand. */
                  const showsKey = s.needsKey !== undefined && !isSigningIn(s);
                  const takesKey = !isSigningIn(s) && !s.signedIn;
                  return (
                    <div key={s.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div className="gv-row-between" style={{ gap: 8, alignItems: 'flex-start' }}>
                        <div style={{ minWidth: 0 }}>
                          <strong>{s.id}</strong> ({s.transport}){' '}
                          <span className={need ? 'gv-pill gv-pill-warn' : pillClass}>{need ?? status}</span> · {s.toolCount} tools
                          {s.digest && <div className="gv-muted" style={{ fontSize: 11 }}>SHA-256: {s.digest.slice(0, 16)}…</div>}
                          {s.lastError && !isSigningIn(s) && (
                            <div className="gv-muted" style={{ fontSize: 11, color: 'var(--gv-danger, #f87171)', overflowWrap: 'anywhere' }}>
                              {s.lastError}
                            </div>
                          )}
                          {s.afterCalls && (
                            <div className="gv-muted" role="status" style={{ fontSize: 11 }}>
                              {mcpServerAfterCallsLine(s.afterCalls)}
                            </div>
                          )}
                          {s.changedTools && (
                            <div className="gv-muted" style={{ fontSize: 11 }}>
                              {s.changedTools.length > 0
                                ? `New or changed tools, not used yet: ${s.changedTools.join(', ')}`
                                : 'Its tools changed.'}
                            </div>
                          )}
                        </div>
                        <div className="gv-row-wrap" style={{ justifyContent: 'flex-end' }}>
                          <McpProjectSelect
                            label={`Projects that get the tools of ${s.id}`}
                            projects={state.projects}
                            value={s.project ?? ''}
                            onChange={(project) => void giveMcpServerToProject(s.id, project)}
                          />
                          {s.changedTools && (
                            <button
                              type="button"
                              className="gv-btn"
                              onClick={async () => {
                                const reqClient = client;
                                if (!reqClient) return;
                                const reqHostGen = hostGenRef.current;
                                try {
                                  const res = await callWithStepUp<{ afterCalls?: boolean }>('mcp.repin', { id: s.id });
                                  if (!isCurrentHost(reqClient, reqHostGen)) return;
                                  await loadTab('mcp');
                                  if (!isCurrentHost(reqClient, reqHostGen)) return;
                                  if (res.afterCalls) onNotify(`"${s.id}": ${mcpServerAfterCallsLine('change')}`, 'info');
                                  else onNotify(`All tools of "${s.id}" are used now`, 'success');
                                } catch (err) {
                                  if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                                }
                              }}
                            >
                              Use these tools
                            </button>
                          )}
                          {!showsKey && takesKey && (
                            <button type="button" className="gv-btn" aria-expanded={openMcpId === s.id} onClick={() => setOpenMcpId((cur) => (cur === s.id ? null : s.id))}>
                              {isProgram ? 'Variables' : 'Key'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="gv-btn"
                            disabled={isReconnectingThis}
                            onClick={async () => {
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              setReconnectingMcpId(s.id);
                              try {
                                const res = await callWithStepUp<{ id: string; toolNames?: readonly string[]; afterCalls?: boolean }>(
                                  'mcp.servers.reconnect',
                                  { id: s.id },
                                );
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                await loadTab('mcp');
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                if (res.afterCalls) {
                                  onNotify(`"${s.id}": ${mcpServerAfterCallsLine('reconnect')}`, 'info');
                                } else {
                                  const count = Array.isArray(res?.toolNames) ? res.toolNames.length : 0;
                                  onNotify(`Reconnected MCP server "${s.id}" (${count} tools)`, 'success');
                                }
                              } catch (err) {
                                if (isCurrentHost(reqClient, reqHostGen)) {
                                  notifyRpcErr(err);
                                  void loadTab('mcp');
                                }
                              } finally {
                                if (isCurrentHost(reqClient, reqHostGen)) {
                                  setReconnectingMcpId((cur) => (cur === s.id ? null : cur));
                                }
                              }
                            }}
                          >
                            {isReconnectingThis ? 'Reconnecting…' : 'Reconnect'}
                          </button>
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
                      </div>
                      {showsKey && (
                        <span role="status" style={{ fontSize: 12, color: 'var(--warn)' }}>
                          {mcpServerSignInLine({ needsKey: s.needsKey, needsSignIn: s.needsSignIn })}
                        </span>
                      )}
                      {client && <McpServerSignIn client={client} server={s} onChanged={() => void loadTab('mcp')} onNotify={onNotify} />}
                      {(showsKey || (openMcpId === s.id && takesKey)) && (
                        <McpServerKey
                          server={s}
                          save={(change) => changeMcpServer(s.id, change)}
                          onProblem={(problem) => onNotify(problem, 'error')}
                          {...(showsKey ? {} : { onClose: () => setOpenMcpId((cur) => (cur === s.id ? null : cur)) })}
                        />
                      )}
                    </div>
                  );
                })}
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
                            const note = deletedKeyNote(k.key, await callWithStepUp<DeletedKey>('secrets.delete', { key: k.key }));
                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                            if (note) onNotify(note, 'info');
                            await loadTab();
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
            <div className="gv-dest-stack">
            <ProgramSwitches
              title="Schedules and Watchers"
              switches={SCHEDULE_SWITCHES}
              client={client}
              isConnected={state.connection === 'connected'}
              onSet={async (key, value) => {
                await callWithStepUp('settings.set', { key, value });
                await loadTab();
              }}
              onError={notifyRpcErr}
            />
            <div className="gv-dest-grid">
              <div className="gv-card">
                <strong>Create Cron Schedule{defaultTimeZone && ` (${defaultTimeZone})`}</strong>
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
                      await callWithStepUp('schedules.create', {
                        name: schName.trim(),
                        ...(activeProjectId ? { from: { projectId: activeProjectId } } : {}),
                        cron: schCron.trim(),
                        prompt: schPrompt.trim(),
                      });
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
                      <strong>{s.name}</strong> · {scheduleTimeText(s, defaultTimeZone)}
                      <ProjectTag projects={state.projects} projectId={s.projectId} otherwise="runs in the project used last" />
                      <div className="gv-muted" style={{ fontSize: 12 }}>{s.prompt}</div>
                    </div>
                    <input
                      type="checkbox"
                      aria-label={`Toggle schedule ${s.name}`}
                      checked={s.enabled}
                      disabled={s.kind === 'at' && s.lastRunAt !== undefined && !s.enabled}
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
            <div className="gv-card" data-testid="schedule-runs-panel">
              <div className="gv-row-between">
                <strong>Schedule Run History ({scheduleRuns.length})</strong>
                <button type="button" className="gv-btn" onClick={() => void loadTab('schedules')}>Refresh</button>
              </div>
              {scheduleRuns.length === 0 ? (
                <div className="gv-muted" style={{ fontSize: 12 }}>No schedule runs recorded yet.</div>
              ) : (
                scheduleRuns.slice(0, 20).map((run) => {
                  const schedName = schedules.find((s) => s.id === run.scheduleId)?.name ?? run.scheduleId;
                  return (
                    <div key={run.id} className="gv-row-between" style={{ fontSize: 12, gap: 8 }}>
                      <div style={{ minWidth: 0 }}>
                        <strong>{schedName}</strong> · <span className="gv-muted">{new Date(run.ranAt).toLocaleString()}</span>
                        {run.note && <div className="gv-muted gv-truncate" style={{ fontSize: 11 }}>{run.note}</div>}
                      </div>
                      <span className={`gv-pill ${run.status === 'failed' ? 'gv-pill-warn' : ''}`}>{run.status}</span>
                    </div>
                  );
                })
              )}
            </div>
            </div>
          )}

          {tab === 'channels' && (() => {
            const targetPlaceholders: Readonly<Record<typeof chKind, string>> = {
              webhook: 'https://hooks.example.com/goodvibes',
              slack: 'C0123456789 (inbound + replies) or https://hooks.slack.com/services/... (outbound only)',
              discord: '<channel-id> (channel ID) or https://discord.com/api/webhooks/... (outbound only)',
              telegram: '<chatId> or <chatId>:<allowedSenderId1,id2>',
              whatsapp: '<phoneNumberId>:<recipientPhone or *>',
              ntfy: 'https://ntfy.sh/<topic>',
              homeassistant: 'persistent_notification or notify.mobile_app_phone',
              matrix: 'https://matrix.example.org|!roomId:matrix.example.org',
              teams: 'https://outlook.office.com/webhook/...',
              mattermost: 'https://mattermost.example.org|<channelId> or webhook URL',
              irc: 'ircs://irc.libera.chat:6697/#channel',
            };
            const targetHelpers: Readonly<Record<typeof chKind, string>> = {
              webhook: 'HTTPS webhook endpoint for outbound notifications.',
              slack: 'Use a Slack channel ID (e.g. C0123456789) with SLACK_BOT_TOKEN / SLACK_APP_TOKEN / SLACK_SIGNING_SECRET in Encrypted Secrets for inbound messages & replies, or a webhook URL for outbound-only.',
              discord: 'Use a numeric Discord channel ID with DISCORD_BOT_TOKEN in Encrypted Secrets for Gateway listening & replies, or a webhook URL for outbound-only.',
              telegram: 'Enter the numeric Telegram chat ID (optionally :<allowedSenderIds>). Store TELEGRAM_BOT_TOKEN in Encrypted Secrets.',
              whatsapp: 'Format: <phoneNumberId>:<your phone number>, or "*" to receive from any number; then your own number is added by its number or a code. Store WHATSAPP_ACCESS_TOKEN, WHATSAPP_APP_SECRET & WHATSAPP_VERIFY_TOKEN in Encrypted Secrets.',
              ntfy: 'Public ntfy topic URL. For private topics, also store NTFY_ACCESS_TOKEN and NTFY_SERVER_URL in Encrypted Secrets.',
              homeassistant: 'Notify service slug (not a URL), e.g. persistent_notification or notify.mobile_app_phone.',
              matrix: 'Format: <homeserverUrl>|!<roomId>:<server>. Store MATRIX_ACCESS_TOKEN in Encrypted Secrets.',
              teams: 'HTTPS Incoming Webhook URL for Microsoft Teams.',
              mattermost: 'Format: <serverUrl>|<channelId> (with MATTERMOST_TOKEN in Secrets) or an HTTPS webhook URL.',
              irc: 'TLS-only ircs://<host>[:6697]/#<channel>.',
            };
            // The user's account IDs are saved on the channel itself and count from that moment.
            const saveAccountIds = async (c: (typeof channels)[number]): Promise<void> => {
              const draft = channelAllowedSendersById[c.id];
              if (draft === undefined) return;
              const ids = typedAccountIds(c.kind, draft);
              if (ids.join(',') === (c.allowedSenderIds ?? []).join(',')) {
                dropAccountDraft(c.id);
                return;
              }
              // `enabled` is sent because leaving it out would switch a disabled channel on.
              await runStepUpAwareRemoteRpc(
                'channels.upsertProfile',
                { id: c.id, kind: c.kind, label: c.label, enabled: c.enabled, allowedSenderIds: ids.length > 0 ? ids : null },
                `Saved your account for ${c.label}`,
              );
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
                  <div className="gv-muted" style={{ fontSize: 11 }}>{targetHelpers[chKind]}</div>
                  {(chKind === 'slack' || chKind === 'discord') && (
                    <div className="gv-muted" style={{ fontSize: 11 }}>
                      Only your own account can write to GoodVibes from a channel ID. After saving you get a code to send once from that account.
                    </div>
                  )}
                  <select
                    aria-label="Channel target project"
                    className="gv-select"
                    value={chProjectId}
                    onChange={(e) => setChProjectId(e.target.value)}
                  >
                    <option value="">Target project: Auto (active project)</option>
                    {state.projects.map((p) => (
                      <option key={p.id} value={p.id}>{p.name} ({p.id})</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={!chLabel.trim() || !chTarget.trim()}
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient) return;
                      const reqHostGen = hostGenRef.current;
                      try {
                        await callWithStepUp('channels.upsertProfile', {
                          kind: chKind,
                          label: chLabel.trim(),
                          target: chTarget.trim(),
                          enabled: true,
                          ...(chProjectId.trim() ? { projectId: chProjectId.trim() } : {}),
                        });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        setChLabel('');
                        setChTarget('');
                        setChProjectId('');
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
                  ) : channels.map((c) => {
                    const listenerMethods = channelListener(c);
                    const missing = missingSecretsText(c);
                    const isTelegramListener = Boolean(listenerMethods) && c.kind === 'telegram';
                    const channelAllowedDraft = channelAllowedSendersById[c.id] ?? (c.allowedSenderIds ?? []).join(', ');
                    const senderIdsInput = (
                      <input
                        className="gv-input gv-mono"
                        style={{ marginTop: 4, fontSize: 11, width: '100%' }}
                        aria-label={`${c.accountRequired ? 'Your account IDs' : 'Allowed sender IDs'} for ${c.label}`}
                        data-testid={`channel-allowed-senders-${c.id}`}
                        placeholder={c.accountRequired
                          ? (c.kind === 'whatsapp' ? 'Your phone number (several: comma-separated)' : 'Your account ID (several: comma-separated)')
                          : 'Allowed sender IDs (comma-separated, persisted across restarts)'}
                        value={channelAllowedDraft}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setChannelAllowedSendersById((prev) => ({ ...prev, [c.id]: nextVal }));
                          if (c.kind === 'telegram') setTgAllowedSenders(nextVal);
                        }}
                        {...(c.accountRequired
                          ? {
                              onBlur: () => void saveAccountIds(c),
                              onKeyDown: (e: { readonly key: string }) => {
                                if (e.key === 'Enter') void saveAccountIds(c);
                              },
                            }
                          : {})}
                      />
                    );
                    return (
                    <div key={c.id} className="gv-row-between" style={{ gap: 8, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <strong>{c.label}</strong> ({c.kind})
                        {c.enabled && listenerMethods && !missing && (
                          <span className={`gv-pill ${c.listenerActive ? 'gv-pill-ok' : ''}`} style={{ marginLeft: 6 }}>{c.listenerActive ? 'listening' : 'not listening'}</span>
                        )}
                        {c.kind === 'telegram' && c.quarantineNonOwner && (
                          <span className="gv-pill gv-pill-warn" style={{ marginLeft: 6 }}>review for accounts you have not added</span>
                        )}
                        <div className="gv-muted gv-truncate" style={{ fontSize: 11 }}>{c.target}</div>
                      </div>
                      <div className="gv-row" style={{ gap: 6, flexShrink: 0 }}>
                        {listenerMethods && c.enabled && (
                          <button
                            type="button"
                            className="gv-btn"
                            disabled={channelListenerBusyId !== null}
                            onClick={async () => {
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              const stopping = c.listenerActive === true;
                              setChannelListenerBusyId(c.id);
                              try {
                                // A channel starts with its own list, never with the one of another channel.
                                const parsedAllowed = (channelAllowedSendersById[c.id] ?? (c.allowedSenderIds ?? []).join(', '))
                                  .split(/[,\s]+/)
                                  .map((s) => s.trim())
                                  .filter((s) => s.length > 0);
                                const startParams: Record<string, unknown> = {
                                  channelId: c.id,
                                  ...(!stopping && c.kind === 'telegram'
                                    ? {
                                        quarantineNonOwner: tgQuarantineUnknown,
                                        allowedSenderIds: parsedAllowed,
                                      }
                                    : {}),
                                };
                                await callWithStepUp(
                                  stopping ? listenerMethods.stop : listenerMethods.start,
                                  stopping ? { channelId: c.id } : startParams,
                                );
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                await loadTab('channels');
                                if (isCurrentHost(reqClient, reqHostGen)) {
                                  onNotify(`${stopping ? 'Stopped' : 'Started'} ${c.label} ${listenerMethods.label} listener`, 'success');
                                }
                              } catch (err) {
                                if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                              } finally {
                                if (isCurrentHost(reqClient, reqHostGen)) setChannelListenerBusyId(null);
                              }
                            }}
                          >
                            {c.listenerActive ? `Stop ${listenerMethods.label}` : `Start ${listenerMethods.label}`}
                          </button>
                        )}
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
                      {missing && <div style={{ flexBasis: '100%' }}><span className="gv-pill gv-pill-warn" style={{ whiteSpace: 'normal' }}>{missing}</span></div>}
                      <div style={{ flexBasis: '100%' }}>
                        <select
                          aria-label={`Target project of ${c.label}`}
                          className="gv-select"
                          style={{ fontSize: 11, width: '100%' }}
                          value={c.projectId ?? ''}
                          onChange={(e) => void runStepUpAwareRemoteRpc(
                            'channels.upsertProfile',
                            { id: c.id, kind: c.kind, label: c.label, enabled: c.enabled, projectId: e.target.value || null },
                            `Saved the project of ${c.label}`,
                          )}
                        >
                          <option value="">Target project: Auto (active project)</option>
                          {c.projectId && !state.projects.some((p) => p.id === c.projectId) && (
                            <option value={c.projectId}>Project is no longer in GoodVibes</option>
                          )}
                          {state.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                        </select>
                        {(isTelegramListener || c.accountRequired) && senderIdsInput}
                        {c.accountRequired && c.enabled && (
                          <ChannelAccountSetup
                            kind={c.kind}
                            label={c.label}
                            hasAccount={(c.allowedSenderIds?.length ?? 0) > 0}
                            code={c.accountCode}
                            startLabel={listenerMethods && !c.listenerActive ? `Start ${listenerMethods.label}` : undefined}
                            onCreateCode={() => void runStepUpAwareRemoteRpc(
                              'channels.createAccountCode',
                              { channelId: c.id },
                              `Created a code for ${c.label}`,
                            )}
                          />
                        )}
                      </div>
                    </div>
                    );
                  })}
                </div>
              </div>
              <div className="gv-card" data-testid="telegram-quarantine-panel">
                <div className="gv-row-between">
                  <strong>Telegram Unknown-Sender Quarantine ({telegramReviews.length} pending)</strong>
                  <button type="button" className="gv-btn" onClick={() => void loadTab('channels')}>Refresh</button>
                </div>
                <div className="gv-row-wrap" style={{ gap: 8, alignItems: 'center', fontSize: 12 }}>
                  <label className="gv-row" style={{ gap: 4, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      aria-label="Quarantine unknown Telegram senders when starting polling"
                      checked={tgQuarantineUnknown}
                      onChange={(e) => setTgQuarantineUnknown(e.target.checked)}
                    />
                    Quarantine unknown senders on Telegram Start Polling
                  </label>
                  <input
                    className="gv-input gv-mono"
                    style={{ flex: 1, minWidth: 180 }}
                    aria-label="Allowed Telegram sender IDs"
                    placeholder="Optional allowed Telegram sender IDs (comma-separated)"
                    value={tgAllowedSenders}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setTgAllowedSenders(nextVal);
                      setChannelAllowedSendersById((prev) => {
                        const updated = { ...prev };
                        for (const ch of channels) {
                          if (ch.kind === 'telegram') updated[ch.id] = nextVal;
                        }
                        return updated;
                      });
                    }}
                  />
                </div>
                {telegramReviews.length === 0 ? (
                  <div className="gv-muted" style={{ fontSize: 12 }}>No quarantined Telegram messages awaiting review.</div>
                ) : (
                  telegramReviews.slice(0, 15).map((rev) => (
                    <div key={rev.id} className="gv-row-between" style={{ gap: 8, fontSize: 12 }}>
                      <div style={{ minWidth: 0 }}>
                        <strong>{rev.sender}</strong> · {channelName(rev.channelId)}
                        <div className="gv-muted gv-truncate" style={{ fontSize: 11 }}>{rev.content.slice(0, 160)}</div>
                      </div>
                      <div className="gv-row" style={{ gap: 4, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="gv-btn gv-btn-accent"
                          onClick={() => void runStepUpAwareRemoteRpc(
                            'channels.delegated.resolve',
                            { id: rev.id, decision: 'approved' },
                            `Approved Telegram message from ${rev.sender}`,
                          )}
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          onClick={() => void runStepUpAwareRemoteRpc(
                            'channels.delegated.resolve',
                            { id: rev.id, decision: 'denied' },
                            `Denied Telegram message from ${rev.sender}`,
                          )}
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
              <div className="gv-card" data-testid="channel-dlq-panel">
                <div className="gv-row-between">
                  <strong>Messages That Did Not Arrive ({channelDlq.length})</strong>
                  <button type="button" className="gv-btn" onClick={() => void loadTab('channels')}>Refresh</button>
                </div>
                {channelDlq.length === 0 ? (
                  <div className="gv-muted" style={{ fontSize: 12 }}>Every message arrived.</div>
                ) : (
                  channelDlq.slice(0, 10).map((item) => (
                    <div key={item.id} className="gv-row-between" style={{ gap: 8, fontSize: 12 }}>
                      <div style={{ minWidth: 0 }}>
                        <strong>{channelName(item.channelId)}</strong> · <span className="gv-muted">{item.originalTarget}</span>
                        <div style={{ fontSize: 11, overflowWrap: 'anywhere' }}>{item.errorReason}</div>
                        <div className="gv-muted gv-truncate" style={{ fontSize: 11 }}>{item.text.slice(0, 120)}</div>
                      </div>
                      <button
                        type="button"
                        className="gv-btn gv-btn-accent"
                        onClick={async () => {
                          const reqClient = client;
                          if (!reqClient) return;
                          const reqHostGen = hostGenRef.current;
                          const sendAgain = async (params: Readonly<Record<string, unknown>>): Promise<void> => {
                            const { delivered, error } = await callWithStepUp<{ readonly delivered: boolean; readonly error?: string }>('channels.dlq.replay', { id: item.id, ...params });
                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                            await loadTab('channels');
                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                            if (delivered) onNotify(`Sent to ${channelName(item.channelId)}`, 'success');
                            else onNotify(error ?? `${channelName(item.channelId)} did not take the message.`, 'error');
                          };
                          try {
                            await sendAgain({});
                          } catch (err) {
                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                            if (err instanceof Error && /toCurrent:\s*true/i.test(err.message)) {
                              setConfirmAction({
                                title: 'Send to the New Address',
                                message: `The channel "${channelName(item.channelId)}" has another address since this message was written.`,
                                confirmLabel: 'Send There',
                                danger: true,
                                run: async () => {
                                  try {
                                    await sendAgain({ toCurrent: true });
                                  } catch (replayErr) {
                                    if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(replayErr);
                                  }
                                },
                              });
                            } else {
                              notifyRpcErr(err);
                            }
                          }
                        }}
                      >
                        Send Again
                      </button>
                    </div>
                  ))
                )}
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
                {!remoteDevicesRestricted && (
                  <label className="gv-row" style={{ gap: 6, fontSize: 12, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      aria-label="Grant approvals and admin scope to paired device"
                      checked={pairingGrantAdmin}
                      onChange={(e) => setPairingGrantAdmin(e.target.checked)}
                    />
                    Allow approvals &amp; admin actions (required for approval push notifications)
                  </label>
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
                    const requestedScopes = (!remoteDevicesRestricted && pairingGrantAdmin)
                      ? ['session:read', 'session:write', 'admin']
                      : ['session:read', 'session:write'];
                    mintingPairingRef.current = true;
                    setMintingPairing(true);
                    try {
                      try {
                        const qr = await callWithStepUp<{ code: string; url: string; svg: string }>('remote.pairingQr', {
                          baseUrl: effectiveOrigin,
                          ttlMs: 300_000,
                          scopes: requestedScopes,
                        });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        if (activeTabRef.current === 'remote') {
                          showPairingSecret(qr.code, qr.url, qr.svg, 300_000);
                        }
                      } catch (qrErr) {
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        if (isStepUpCancelledError(qrErr)) throw qrErr;
                        const res = await callWithStepUp<{ code: string }>('remote.createPairingCode', {
                          ttlMs: 300_000,
                          scopes: requestedScopes,
                        });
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
                    <div key={d.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        {renamingDeviceId === d.id ? (
                          <div className="gv-row" style={{ gap: 4 }}>
                            <input
                              className="gv-input"
                              aria-label={`New name for ${d.name}`}
                              value={renameDeviceDraft}
                              onChange={(e) => setRenameDeviceDraft(e.target.value)}
                            />
                            <button
                              type="button"
                              className="gv-btn gv-btn-accent"
                              disabled={!renameDeviceDraft.trim()}
                              onClick={async () => {
                                const nextName = renameDeviceDraft.trim();
                                if (!nextName) return;
                                setRenamingDeviceId(null);
                                await runStepUpAwareRemoteRpc('remote.renameDevice', { deviceId: d.id, name: nextName }, `Renamed device to ${nextName}`);
                              }}
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              className="gv-btn"
                              onClick={() => {
                                setRenamingDeviceId(null);
                                setRenameDeviceDraft('');
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <>
                            <strong>{d.name}</strong> <code>({d.id})</code>
                            <div className="gv-muted" style={{ fontSize: 11 }}>Scopes: {d.scopes.join(', ')}</div>
                          </>
                        )}
                      </div>
                      {d.revokedAt ? (
                        <span className="gv-pill">revoked</span>
                      ) : (
                        <div className="gv-row" style={{ gap: 4, flexShrink: 0 }}>
                          {renamingDeviceId !== d.id && (
                            <button
                              type="button"
                              className="gv-btn"
                              onClick={() => {
                                setRenamingDeviceId(d.id);
                                setRenameDeviceDraft(d.name);
                              }}
                            >
                              Rename
                            </button>
                          )}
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
                        </div>
                      )}
                    </div>
                  ))
                )}

                <div className="gv-section-label">Step-Up Passkeys (WebAuthn)</div>
                <div className="gv-muted" style={{ fontSize: 11 }}>
                  Register a local passkey before enabling passkey step-up (<code>remote.stepUpScope</code> / <code>remote.requireStepUpForMutations</code>).
                </div>
                <label className="gv-row-between" style={{ gap: 8, fontSize: 12 }}>
                  <span>Passkey Step-Up Scope</span>
                  <select
                    aria-label="Passkey step-up scope"
                    data-testid="stepup-scope-select"
                    className="gv-select"
                    disabled={!client || stepUpScopeBusy}
                    value={stepUpScope}
                    onChange={async (e) => {
                      const nextScope = e.target.value as 'off' | 'relay' | 'all-remote';
                      const reqClient = client;
                      if (!reqClient || stepUpScopeBusy) return;
                      const reqHostGen = hostGenRef.current;
                      setStepUpScopeBusy(true);
                      try {
                        if (nextScope === 'off') {
                          await callWithStepUp('settings.set', { key: 'remote.stepUpScope', value: 'off' });
                          await callWithStepUp('settings.set', { key: 'remote.requireStepUpForMutations', value: false });
                        } else {
                          // Enforce daemon lockout guard (requires at least 1 active passkey) BEFORE writing scope
                          await callWithStepUp('settings.set', { key: 'remote.requireStepUpForMutations', value: true });
                          await callWithStepUp('settings.set', { key: 'remote.stepUpScope', value: nextScope });
                        }
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        setStepUpScope(nextScope);
                        onNotify(`Passkey step-up scope set to "${nextScope}"`, 'success');
                      } catch (err) {
                        if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                      } finally {
                        if (isCurrentHost(reqClient, reqHostGen)) setStepUpScopeBusy(false);
                      }
                    }}
                  >
                    <option value="off">Off (no passkey required)</option>
                    <option value="relay">Relay only</option>
                    <option value="all-remote">All remote transports</option>
                  </select>
                </label>
                {passkeyAddress && (
                  <div className="gv-banner-warn" style={{ fontSize: 12 }}>
                    <span>Browsers have no passkeys at {window.location.hostname}. Open GoodVibes at <a href={passkeyAddress}>localhost</a> for this.</span>
                  </div>
                )}
                <div className="gv-row" style={{ gap: 6 }}>
                  <input
                    className="gv-input"
                    style={{ flex: 1 }}
                    aria-label="Passkey label"
                    placeholder="Passkey label (e.g. Laptop Touch ID)"
                    value={passkeyLabel}
                    onChange={(e) => setPasskeyLabel(e.target.value)}
                  />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={registeringPasskey || !client || passkeyAddress !== undefined}
                    onClick={async () => {
                      const reqClient = client;
                      if (!reqClient || registeringPasskey) return;
                      const reqHostGen = hostGenRef.current;
                      setRegisteringPasskey(true);
                      try {
                        const created = await registerBrowserPasskey({
                          callRpc: (method, params) => callWithStepUp(method, params),
                          label: passkeyLabel.trim() || 'Local Passkey',
                        });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        setPasskeyLabel('');
                        await loadTab('remote');
                        if (isCurrentHost(reqClient, reqHostGen)) {
                          onNotify(`Registered passkey "${created.label}"`, 'success');
                        }
                      } catch (err) {
                        if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                      } finally {
                        if (isCurrentHost(reqClient, reqHostGen)) setRegisteringPasskey(false);
                      }
                    }}
                  >
                    {registeringPasskey ? 'Registering…' : 'Register Passkey'}
                  </button>
                </div>
                {passkeys.map((pk) => (
                  <div key={pk.credentialId} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span>
                      <strong>{pk.label}</strong>
                      {pk.algorithm && <span className="gv-pill" style={{ marginLeft: 6 }}>{pk.algorithm}</span>}
                      <span className="gv-muted" style={{ marginLeft: 6 }}><code>{pk.credentialId.slice(0, 12)}…</code></span>
                    </span>
                    {pk.revokedAt ? (
                      <span className="gv-pill">revoked</span>
                    ) : (
                      <button
                        type="button"
                        className="gv-btn gv-btn-danger"
                        onClick={() => setConfirmAction({
                          title: 'Remove Passkey?',
                          message: `Revoke passkey "${pk.label}" (${pk.credentialId.slice(0, 12)}…)?`,
                          confirmLabel: 'Remove Passkey',
                          danger: true,
                          run: () => runStepUpAwareRemoteRpc('stepup.credentials.remove', { credentialId: pk.credentialId }, `Removed passkey ${pk.label}`),
                        })}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                ))}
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

              <div className="gv-card" data-testid="companion-tokens-panel">
                <div className="gv-row-between">
                  <strong>Companion Operator Tokens ({companionTokens.filter((t) => !t.revokedAt).length})</strong>
                  <button type="button" className="gv-btn" onClick={() => void loadTab('remote')}>Refresh</button>
                </div>
                <div className="gv-muted" style={{ fontSize: 11 }}>
                  Mint scoped companion tokens for CLI, desktop, or peer companion surfaces. Tokens are shown once.
                </div>
                <div className="gv-row">
                  <input
                    className="gv-input"
                    style={{ flex: 1 }}
                    aria-label="Companion token surface"
                    placeholder="Surface (e.g. cli, desktop, mobile)"
                    value={companionSurface}
                    onChange={(e) => setCompanionSurface(e.target.value)}
                  />
                  <input
                    className="gv-input"
                    style={{ flex: 1 }}
                    aria-label="Companion token peer ID"
                    placeholder="Peer ID (optional)"
                    value={companionPeerId}
                    onChange={(e) => setCompanionPeerId(e.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!companionSurface.trim()}
                  onClick={async () => {
                    const reqClient = client;
                    if (!reqClient) return;
                    const reqHostGen = hostGenRef.current;
                    try {
                      const res = await callWithStepUp<{ token: string; record: CompanionTokenView }>('pairing.companion.mint', {
                        surface: companionSurface.trim(),
                        ...(companionPeerId.trim() ? { peerId: companionPeerId.trim() } : {}),
                      });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      if (activeTabRef.current === 'remote') {
                        setMintedCompanionToken(res.token);
                      }
                      setCompanionPeerId('');
                      await loadTab('remote');
                      if (isCurrentHost(reqClient, reqHostGen)) onNotify('Minted companion operator token', 'success');
                    } catch (err) {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                    }
                  }}
                >
                  Mint Companion Token
                </button>
                {mintedCompanionToken && (
                  <div className="gv-dest-stack">
                    <div className="gv-row-between">
                      <span className="gv-muted" style={{ fontSize: 11 }}>One-time companion token (clears on tab switch)</span>
                      <button type="button" className="gv-btn" onClick={() => setMintedCompanionToken('')}>Dismiss</button>
                    </div>
                    <pre className="gv-code" style={{ fontSize: 11, wordBreak: 'break-all', whiteSpace: 'pre-wrap' }}>{mintedCompanionToken}</pre>
                  </div>
                )}
                {companionTokens.map((ct) => (
                  <div key={ct.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                    <span>
                      <strong>{ct.surface}</strong>{ct.peerId ? <> · <code>{ct.peerId}</code></> : null} <span className="gv-muted">({ct.id.slice(0, 10)})</span>
                    </span>
                    {ct.revokedAt ? (
                      <span className="gv-pill">revoked</span>
                    ) : (
                      <div className="gv-row" style={{ gap: 4 }}>
                        <button
                          type="button"
                          className="gv-btn"
                          onClick={async () => {
                            const reqClient = client;
                            if (!reqClient) return;
                            const reqHostGen = hostGenRef.current;
                            try {
                              const res = await callWithStepUp<{ token: string }>('pairing.companion.rotate', { id: ct.id });
                              if (!isCurrentHost(reqClient, reqHostGen)) return;
                              if (activeTabRef.current === 'remote') setMintedCompanionToken(res.token);
                              await loadTab('remote');
                              if (isCurrentHost(reqClient, reqHostGen)) onNotify(`Rotated companion token for ${ct.surface}`, 'success');
                            } catch (err) {
                              if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                            }
                          }}
                        >
                          Rotate
                        </button>
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          onClick={() => setConfirmAction({
                            title: 'Revoke Companion Token?',
                            message: `Revoke companion token "${ct.surface}" (${ct.id.slice(0, 10)})?`,
                            confirmLabel: 'Revoke Token',
                            danger: true,
                            run: () => runStepUpAwareRemoteRpc('pairing.companion.revoke', { id: ct.id }, `Revoked companion token ${ct.surface}`),
                          })}
                        >
                          Revoke
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>

              <div className="gv-card" data-testid="native-push-credentials-panel">
                <strong>Native Mobile Push Credentials (APNs / FCM)</strong>
                <div className="gv-muted" style={{ fontSize: 11 }}>
                  Store Apple APNs (P-256) or Firebase FCM v1 service account credentials in encrypted daemon vault storage. Secret inputs clear immediately on save.
                </div>
                <div className="gv-section-label">Apple APNs</div>
                <div className="gv-row">
                  <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="APNs Team ID" placeholder="Team ID (10 chars)" maxLength={10} value={apnsTeamId} onChange={(e) => setApnsTeamId(e.target.value)} />
                  <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="APNs Key ID" placeholder="Key ID (10 chars)" maxLength={10} value={apnsKeyId} onChange={(e) => setApnsKeyId(e.target.value)} />
                </div>
                <div className="gv-row">
                  <input className="gv-input" style={{ flex: 1 }} aria-label="APNs Bundle ID" placeholder="Bundle ID (e.g. com.example.goodvibes, optional)" value={apnsBundleId} onChange={(e) => setApnsBundleId(e.target.value)} />
                  <label className="gv-row" style={{ gap: 4, fontSize: 12 }}>
                    <input type="checkbox" checked={apnsSandbox} onChange={(e) => setApnsSandbox(e.target.checked)} />
                    Sandbox
                  </label>
                </div>
                <textarea
                  className="gv-input gv-mono"
                  rows={2}
                  aria-label="APNs Private Key PEM"
                  placeholder="APNs P-256 Private Key PEM"
                  value={apnsPrivateKeyPem}
                  onChange={(e) => setApnsPrivateKeyPem(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={apnsTeamId.trim().length !== 10 || apnsKeyId.trim().length !== 10 || !apnsPrivateKeyPem.trim()}
                  onClick={async () => {
                    const pem = apnsPrivateKeyPem.trim();
                    setApnsPrivateKeyPem('');
                    await runStepUpAwareRemoteRpc(
                      'remote.push.configureApns',
                      {
                        teamId: apnsTeamId.trim(),
                        keyId: apnsKeyId.trim(),
                        privateKeyPem: pem,
                        ...(apnsBundleId.trim() ? { bundleId: apnsBundleId.trim() } : {}),
                        sandbox: apnsSandbox,
                      },
                      'Saved encrypted APNs push credentials',
                    );
                  }}
                >
                  Save APNs Credentials
                </button>
                <div className="gv-section-label">Firebase FCM v1</div>
                <textarea
                  className="gv-input gv-mono"
                  rows={2}
                  aria-label="FCM Service Account JSON"
                  placeholder='{"project_id":"...","client_email":"...","private_key":"..."}'
                  value={fcmServiceAccountJson}
                  onChange={(e) => setFcmServiceAccountJson(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!fcmServiceAccountJson.trim()}
                  onClick={async () => {
                    const saJson = fcmServiceAccountJson.trim();
                    setFcmServiceAccountJson('');
                    await runStepUpAwareRemoteRpc(
                      'remote.push.configureFcm',
                      { serviceAccountJson: saJson },
                      'Saved encrypted FCM push credentials',
                    );
                  }}
                >
                  Save FCM Credentials
                </button>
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
            <div className="gv-dest-stack">
              <div className="gv-card" data-testid="cluster-mesh-group-card">
                <div className="gv-row-between">
                  <strong>Cluster Mesh Group &amp; Multi-Machine Pairing</strong>
                  <div className="gv-row" style={{ gap: 6 }}>
                    {clusterStatus && (
                      <span className={`gv-pill ${clusterStatus.group.inGroup ? 'gv-pill-ok' : ''}`}>
                        {clusterStatus.group.inGroup
                          ? `Group: ${clusterStatus.group.groupName ?? clusterStatus.group.groupId} (gen ${clusterStatus.group.keyGeneration})`
                          : 'Not in a mesh group'}
                      </span>
                    )}
                    <button type="button" className="gv-btn" onClick={() => void loadTab('infra')}>Refresh Mesh</button>
                  </div>
                </div>
                {clusterDisabled ? (
                  <div className="gv-row-between" style={{ fontSize: 12 }}>
                    <span className="gv-muted">Module <code>mod-cluster</code> is disabled. Enable it to create or join an encrypted multi-machine cluster mesh.</span>
                    <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod('mod-cluster')}>
                      Enable mod-cluster
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="gv-row-wrap" style={{ fontSize: 12, gap: 8, alignItems: 'center' }}>
                      <span>
                        Local Mesh Node ID:{' '}
                        <code data-testid="local-mesh-node-id">{clusterStatus?.group.nodeId ?? 'connecting…'}</code>
                      </span>
                      {clusterStatus?.mesh.listening && (
                        <span className="gv-pill gv-pill-ok gv-mono">Listening: {clusterStatus.mesh.listening.url}</span>
                      )}
                      <span className="gv-pill">Peers connected: {clusterStatus?.mesh.connectedPeers.length ?? 0}</span>
                      <span className="gv-pill">Members: {clusterStatus?.group.members.filter((m) => !m.revoked).length ?? 0}</span>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 11 }}>
                      Use the exact Local Mesh Node ID above when registering this machine as a cluster worker on peer hosts so delegated jobs match this node&apos;s mesh identity.
                    </div>
                    <div className="gv-dest-grid">
                      <div className="gv-card">
                        <strong>1. Create or Leave Cluster Group</strong>
                        <input
                          className="gv-input"
                          aria-label="Cluster group name"
                          placeholder="Group name (e.g. home-lab)"
                          value={meshGroupName}
                          onChange={(e) => setMeshGroupName(e.target.value)}
                        />
                        <input
                          className="gv-input"
                          type="password"
                          aria-label="Optional cluster group join key"
                          placeholder="Custom join key (optional; auto-generated if blank)"
                          value={meshGroupJoinKey}
                          onChange={(e) => setMeshGroupJoinKey(e.target.value)}
                        />
                        <div className="gv-row-wrap" style={{ gap: 6 }}>
                          <button
                            type="button"
                            className="gv-btn gv-btn-accent"
                            disabled={!meshGroupName.trim()}
                            onClick={async () => {
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              const customKey = meshGroupJoinKey.trim();
                              setMeshGroupJoinKey('');
                              try {
                                const res = await callWithStepUp<{ groupId: string; name: string; joinKey: string }>('cluster.group.create', {
                                  name: meshGroupName.trim(),
                                  ...(customKey ? { joinKey: customKey } : {}),
                                });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                setMeshGroupName('');
                                if (activeTabRef.current === 'infra') setCreatedGroupJoinKey(res.joinKey);
                                await loadTab('infra');
                                if (isCurrentHost(reqClient, reqHostGen)) onNotify(`Created cluster group "${res.name}"`, 'success');
                              } catch (err) {
                                if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                              }
                            }}
                          >
                            Create Mesh Group
                          </button>
                          {clusterStatus?.group.inGroup && (
                            <>
                              <button
                                type="button"
                                className="gv-btn"
                                onClick={async () => {
                                  const reqClient = client;
                                  if (!reqClient) return;
                                  const reqHostGen = hostGenRef.current;
                                  const shouldRotateJoin = rotateJoinKey;
                                  try {
                                    const res = await callWithStepUp<{ keyGeneration?: number; newJoinKey?: string }>(
                                      'cluster.group.rotateKeys',
                                      { rotateJoinKey: shouldRotateJoin },
                                    );
                                    if (!isCurrentHost(reqClient, reqHostGen)) return;
                                    if (res.newJoinKey && activeTabRef.current === 'infra') {
                                      setCreatedGroupJoinKey(res.newJoinKey);
                                    }
                                    await loadTab('infra');
                                    if (isCurrentHost(reqClient, reqHostGen)) {
                                      onNotify(
                                        `Rotated cluster group keys${res.keyGeneration !== undefined ? ` (gen ${res.keyGeneration})` : ''}`,
                                        'success',
                                      );
                                    }
                                  } catch (err) {
                                    if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                                  }
                                }}
                              >
                                Rotate Keys
                              </button>
                              <button
                                type="button"
                                className="gv-btn gv-btn-danger"
                                onClick={() => setConfirmAction({
                                  title: 'Leave Cluster Mesh Group?',
                                  message: `Leave cluster group "${clusterStatus.group.groupName ?? clusterStatus.group.groupId}" and clear local group keys?`,
                                  confirmLabel: 'Leave Group',
                                  danger: true,
                                  run: () => runStepUpAwareRemoteRpc('cluster.group.leave', {}, 'Left cluster mesh group'),
                                })}
                              >
                                Leave Group
                              </button>
                            </>
                          )}
                        </div>
                        {clusterStatus?.group.inGroup && (
                          <label className="gv-row" style={{ gap: 6, fontSize: 12 }}>
                            <input
                              type="checkbox"
                              aria-label="Rotate join key"
                              checked={rotateJoinKey}
                              onChange={(e) => setRotateJoinKey(e.target.checked)}
                            />
                            Also rotate join key on key rotation
                          </label>
                        )}
                        {createdGroupJoinKey && (
                          <div className="gv-dest-stack">
                            <div className="gv-row-between">
                              <span className="gv-muted" style={{ fontSize: 11 }}>Group Join Key (save securely; clears on tab switch)</span>
                              <button type="button" className="gv-btn" onClick={() => setCreatedGroupJoinKey('')}>Dismiss</button>
                            </div>
                            <pre className="gv-code" style={{ fontSize: 11, wordBreak: 'break-all' }}>{createdGroupJoinKey}</pre>
                          </div>
                        )}
                        {clusterStatus?.group.inGroup && (
                          <div className="gv-dest-stack" style={{ gap: 6 }} data-testid="cluster-group-members-panel">
                            <div className="gv-section-label">Group Members ({clusterStatus.group.members.length})</div>
                            {clusterStatus.group.members.map((m) => {
                              const isLocal = m.nodeId === clusterStatus.group.nodeId;
                              return (
                                <div key={m.nodeId} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                                  <span>
                                    <strong>{m.label}</strong> <code className="gv-mono">{m.nodeId}</code>{' '}
                                    <span className="gv-muted">v{m.version}</span>
                                  </span>
                                  <div className="gv-row" style={{ gap: 4 }}>
                                    {isLocal && <span className="gv-pill">local</span>}
                                    {m.revoked ? (
                                      <span className="gv-pill gv-pill-danger">revoked</span>
                                    ) : !isLocal ? (
                                      <button
                                        type="button"
                                        className="gv-btn gv-btn-danger"
                                        aria-label={`Forget cluster member ${m.nodeId}`}
                                        onClick={() => setConfirmAction({
                                          title: 'Forget Cluster Member?',
                                          message: `Evict "${m.label}" (${m.nodeId}) from the cluster group and rotate group epoch keys?`,
                                          confirmLabel: 'Forget Member',
                                          danger: true,
                                          run: async () => {
                                            const reqClient = client;
                                            if (!reqClient) return;
                                            const reqHostGen = hostGenRef.current;
                                            const reason = forgetReason.trim();
                                            try {
                                              const res = await callWithStepUp<{ ok?: boolean; keyGeneration?: number; reason?: string }>(
                                                'cluster.group.forget',
                                                {
                                                  targetNodeId: m.nodeId,
                                                  ...(reason ? { reason } : {}),
                                                },
                                              );
                                              if (!isCurrentHost(reqClient, reqHostGen)) return;
                                              if (res.ok === false) {
                                                onNotify(res.reason ?? `Failed to forget member ${m.nodeId}`, 'error');
                                                return;
                                              }
                                              setForgetReason('');
                                              await loadTab('infra');
                                              if (isCurrentHost(reqClient, reqHostGen)) {
                                                onNotify(
                                                  `Forgot cluster member ${m.nodeId}${res.keyGeneration !== undefined ? ` (gen ${res.keyGeneration})` : ''}`,
                                                  'info',
                                                );
                                              }
                                            } catch (err) {
                                              if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                                            }
                                          },
                                        })}
                                      >
                                        Forget Member
                                      </button>
                                    ) : null}
                                  </div>
                                </div>
                              );
                            })}
                            <div className="gv-row" style={{ gap: 6 }}>
                              <input
                                className="gv-input gv-mono"
                                style={{ flex: 1 }}
                                aria-label="Target member node ID to forget"
                                placeholder="Target nodeId to forget"
                                value={forgetTargetNodeId}
                                onChange={(e) => setForgetTargetNodeId(e.target.value)}
                              />
                              <input
                                className="gv-input"
                                style={{ flex: 1 }}
                                aria-label="Reason for forgetting member"
                                placeholder="Reason (optional)"
                                maxLength={200}
                                value={forgetReason}
                                onChange={(e) => setForgetReason(e.target.value)}
                              />
                              <button
                                type="button"
                                className="gv-btn gv-btn-danger"
                                disabled={!forgetTargetNodeId.trim()}
                                onClick={() => {
                                  const targetNodeId = forgetTargetNodeId.trim();
                                  const reason = forgetReason.trim();
                                  setConfirmAction({
                                    title: 'Forget Cluster Member?',
                                    message: `Evict member "${targetNodeId}" from the cluster group and rotate group epoch keys?`,
                                    confirmLabel: 'Forget Member',
                                    danger: true,
                                    run: async () => {
                                      const reqClient = client;
                                      if (!reqClient) return;
                                      const reqHostGen = hostGenRef.current;
                                      try {
                                        const res = await callWithStepUp<{ ok?: boolean; keyGeneration?: number; reason?: string }>(
                                          'cluster.group.forget',
                                          {
                                            targetNodeId,
                                            ...(reason ? { reason } : {}),
                                          },
                                        );
                                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                                        if (res.ok === false) {
                                          onNotify(res.reason ?? `Failed to forget member ${targetNodeId}`, 'error');
                                          return;
                                        }
                                        setForgetTargetNodeId('');
                                        setForgetReason('');
                                        await loadTab('infra');
                                        if (isCurrentHost(reqClient, reqHostGen)) {
                                          onNotify(
                                            `Forgot cluster member ${targetNodeId}${res.keyGeneration !== undefined ? ` (gen ${res.keyGeneration})` : ''}`,
                                            'info',
                                          );
                                        }
                                      } catch (err) {
                                        if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                                      }
                                    },
                                  });
                                }}
                              >
                                Forget
                              </button>
                            </div>
                          </div>
                        )}

                        <div className="gv-section-label">Mesh Listener &amp; Peer Connections</div>
                        <div className="gv-row">
                          <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="Mesh listen host" placeholder="127.0.0.1 or 0.0.0.0" value={meshListenHost} onChange={(e) => setMeshListenHost(e.target.value)} />
                          <input className="gv-input gv-mono" style={{ width: 90 }} aria-label="Mesh listen port" placeholder="4890" value={meshListenPort} onChange={(e) => setMeshListenPort(e.target.value)} />
                          <button
                            type="button"
                            className="gv-btn"
                            onClick={() => {
                              const parsedPort = Number.parseInt(meshListenPort.trim(), 10);
                              void runStepUpAwareRemoteRpc(
                                'cluster.mesh.listen',
                                {
                                  ...(meshListenHost.trim() ? { host: meshListenHost.trim() } : {}),
                                  ...(Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? { port: parsedPort } : {}),
                                },
                                'Started cluster mesh listener',
                              );
                            }}
                          >
                            Listen
                          </button>
                          {clusterStatus?.mesh.listening && (
                            <button
                              type="button"
                              className="gv-btn gv-btn-danger"
                              onClick={() => void runStepUpAwareRemoteRpc('cluster.mesh.stop', {}, 'Stopped cluster mesh listener')}
                            >
                              Stop Mesh
                            </button>
                          )}
                        </div>
                        <div className="gv-row">
                          <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="Mesh peer ID to connect" placeholder="Peer mesh nodeId" value={meshConnectPeerId} onChange={(e) => setMeshConnectPeerId(e.target.value)} />
                          <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="Mesh peer WebSocket URL" placeholder="ws://peer-host:4890" value={meshConnectPeerUrl} onChange={(e) => setMeshConnectPeerUrl(e.target.value)} />
                          <button
                            type="button"
                            className="gv-btn gv-btn-accent"
                            disabled={!meshConnectPeerId.trim() || !meshConnectPeerUrl.trim()}
                            onClick={async () => {
                              const peerId = meshConnectPeerId.trim();
                              const url = meshConnectPeerUrl.trim();
                              await runStepUpAwareRemoteRpc(
                                'cluster.mesh.connectPeer',
                                { peerId, url },
                                `Connected mesh peer ${peerId}`,
                              );
                              setMeshConnectPeerId('');
                              setMeshConnectPeerUrl('');
                            }}
                          >
                            Connect Peer
                          </button>
                        </div>
                        {clusterStatus && clusterStatus.mesh.connectedPeers.length + (clusterStatus.mesh.waitingPeers?.length ?? 0) > 0 && (
                          <div className="gv-row-wrap" style={{ gap: 6, fontSize: 11 }}>
                            {[...clusterStatus.mesh.connectedPeers, ...(clusterStatus.mesh.waitingPeers ?? [])].map((pid) => (
                              <span key={pid} className="gv-row-wrap" style={{ gap: 4 }}>
                                {clusterStatus.mesh.connectedPeers.includes(pid) ? (
                                  <code className="gv-pill gv-pill-ok">{pid}</code>
                                ) : (
                                  <span className="gv-pill gv-pill-warn"><code>{pid}</code> can&apos;t be reached right now. Trying again.</span>
                                )}
                                <button
                                  type="button"
                                  className="gv-btn"
                                  onClick={() => void runStepUpAwareRemoteRpc('cluster.mesh.disconnectPeer', { peerId: pid }, `Disconnected mesh peer ${pid}`)}
                                >
                                  Disconnect
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="gv-card">
                        <strong>2. Admit Peer or Join Group</strong>
                        <div className="gv-row">
                          <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="Candidate mesh node ID" placeholder="Candidate nodeId" value={admitNodeId} onChange={(e) => setAdmitNodeId(e.target.value)} />
                          <input className="gv-input" style={{ flex: 1 }} aria-label="Candidate label" placeholder="Label (e.g. gpu-box)" value={admitLabel} onChange={(e) => setAdmitLabel(e.target.value)} />
                          <input className="gv-input gv-mono" style={{ width: 76 }} aria-label="Candidate version" placeholder={GOODVIBES_VERSION} value={admitVersion} onChange={(e) => setAdmitVersion(e.target.value)} />
                        </div>
                        <textarea
                          className="gv-input gv-mono"
                          rows={2}
                          aria-label="Candidate public keys JSON"
                          placeholder='{"identityPublicPem":"...","agreementPublicPem":"..."}'
                          value={admitPubKeysJson}
                          onChange={(e) => setAdmitPubKeysJson(e.target.value)}
                        />
                        <div className="gv-row">
                          <input
                            className="gv-input"
                            type="password"
                            style={{ flex: 1 }}
                            aria-label="Group join key for admission"
                            placeholder="Group join key"
                            value={admitJoinKey}
                            onChange={(e) => setAdmitJoinKey(e.target.value)}
                          />
                          <button
                            type="button"
                            className="gv-btn gv-btn-accent"
                            disabled={!admitNodeId.trim() || !admitLabel.trim() || !admitPubKeysJson.trim() || !admitJoinKey.trim()}
                            onClick={async () => {
                              const reqClient = client;
                              if (!reqClient) return;
                              const reqHostGen = hostGenRef.current;
                              let pubKeys: unknown;
                              try {
                                pubKeys = JSON.parse(admitPubKeysJson.trim());
                              } catch {
                                onNotify('Candidate public keys must be valid JSON', 'error');
                                return;
                              }
                              const jk = admitJoinKey.trim();
                              setAdmitJoinKey('');
                              try {
                                const res = await callWithStepUp<{ ok: boolean; bundle?: unknown; reason?: string }>('cluster.group.admit', {
                                  candidateNodeId: admitNodeId.trim(),
                                  candidateLabel: admitLabel.trim(),
                                  candidateVersion: admitVersion.trim() || GOODVIBES_VERSION,
                                  candidatePublicKeys: pubKeys,
                                  joinKey: jk,
                                });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                if (!res.ok) {
                                  onNotify(res.reason ?? 'Peer admission rejected', 'error');
                                  return;
                                }
                                if (activeTabRef.current === 'infra') {
                                  setAdmittedBundleJson(JSON.stringify(res.bundle, null, 2));
                                }
                                setAdmitNodeId('');
                                setAdmitLabel('');
                                setAdmitPubKeysJson('');
                                await loadTab('infra');
                                if (isCurrentHost(reqClient, reqHostGen)) onNotify('Admitted peer & generated admission bundle', 'success');
                              } catch (err) {
                                if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                              }
                            }}
                          >
                            Admit Peer
                          </button>
                        </div>
                        {admittedBundleJson && (
                          <div className="gv-dest-stack">
                            <div className="gv-row-between">
                              <span className="gv-muted" style={{ fontSize: 11 }}>Admission Bundle JSON (paste on joining node)</span>
                              <button type="button" className="gv-btn" onClick={() => setAdmittedBundleJson('')}>Dismiss</button>
                            </div>
                            <pre className="gv-code" style={{ maxHeight: 110, overflow: 'auto', fontSize: 10 }}>{admittedBundleJson}</pre>
                          </div>
                        )}

                        <div className="gv-section-label">Join Existing Group (from Admission Bundle)</div>
                        <textarea
                          className="gv-input gv-mono"
                          rows={2}
                          aria-label="Joining node key bundle JSON"
                          placeholder='NodeKeyBundle JSON ({"identityPublicPem":...,"identityPrivatePem":...,"agreementPublicPem":...,"agreementPrivatePem":...})'
                          value={joinNodeKeysJson}
                          onChange={(e) => setJoinNodeKeysJson(e.target.value)}
                        />
                        <textarea
                          className="gv-input gv-mono"
                          rows={2}
                          aria-label="Admission bundle JSON"
                          placeholder="Admission Bundle JSON from peer"
                          value={joinBundleJson}
                          onChange={(e) => setJoinBundleJson(e.target.value)}
                        />
                        <button
                          type="button"
                          className="gv-btn gv-btn-accent"
                          disabled={!joinNodeKeysJson.trim() || !joinBundleJson.trim()}
                          onClick={async () => {
                            let parsedKeys: unknown;
                            let parsedBundle: unknown;
                            try {
                              parsedKeys = JSON.parse(joinNodeKeysJson.trim());
                              parsedBundle = JSON.parse(joinBundleJson.trim());
                            } catch {
                              onNotify('Node keys and admission bundle must be valid JSON', 'error');
                              return;
                            }
                            setJoinNodeKeysJson('');
                            setJoinBundleJson('');
                            await runStepUpAwareRemoteRpc(
                              'cluster.group.join',
                              { nodeKeys: parsedKeys, bundle: parsedBundle },
                              'Joined cluster mesh group',
                            );
                          }}
                        >
                          Join Mesh Group
                        </button>

                        <div className="gv-section-label">Register Worker with Exact Mesh Node ID</div>
                        <div className="gv-row">
                          <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="Worker mesh node ID" placeholder="Exact peer mesh nodeId" value={meshWorkerNodeId} onChange={(e) => setMeshWorkerNodeId(e.target.value)} />
                          <input className="gv-input" style={{ flex: 1 }} aria-label="Worker label" placeholder="Worker label" value={meshWorkerLabel} onChange={(e) => setMeshWorkerLabel(e.target.value)} />
                        </div>
                        <div className="gv-row">
                          <input className="gv-input gv-mono" style={{ flex: 1 }} aria-label="Worker endpoint URL" placeholder="https://worker.lan:4878" value={meshWorkerEndpoint} onChange={(e) => setMeshWorkerEndpoint(e.target.value)} />
                          <input className="gv-input" style={{ width: 130 }} aria-label="Worker capabilities" placeholder="gpu,linux" value={meshWorkerCaps} onChange={(e) => setMeshWorkerCaps(e.target.value)} />
                          <button
                            type="button"
                            className="gv-btn"
                            disabled={!meshWorkerNodeId.trim() || !meshWorkerLabel.trim() || !meshWorkerEndpoint.trim()}
                            onClick={async () => {
                              const caps = meshWorkerCaps.split(',').map((s) => s.trim()).filter(Boolean);
                              await runStepUpAwareRemoteRpc(
                                'cluster.registerNode',
                                {
                                  id: meshWorkerNodeId.trim(),
                                  label: meshWorkerLabel.trim(),
                                  endpoint: meshWorkerEndpoint.trim(),
                                  capabilities: caps,
                                },
                                `Registered worker ${meshWorkerNodeId.trim()}`,
                              );
                              setMeshWorkerNodeId('');
                              setMeshWorkerLabel('');
                              setMeshWorkerEndpoint('');
                            }}
                          >
                            Register Worker
                          </button>
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>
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
            </div>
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
