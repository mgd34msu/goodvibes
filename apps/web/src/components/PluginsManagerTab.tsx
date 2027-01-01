import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, RefreshCw, ScrollText, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { PluginRows, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  NEWER_ONE_DOWN,
  newerOnesDownLine,
  pluginLoadAction,
  pluginRowIn,
  pluginStateLabel,
  pluginStateSentence,
  withPluginRow,
} from '@goodvibes/contracts/plugin-states';
import { pluginSourceKind, type PluginSourceKind } from '@goodvibes/contracts/plugin-source';
import { askedCapabilities, asksForTrust, PLUGINS_INTRODUCTION, runsOnce, trustMeans } from '@goodvibes/contracts/plugin-trust';
import { usePlaceState } from '../lib/page-state.ts';
import { isRead, isUpToDate, useReadings } from '../lib/use-readings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useWhyFailed } from '../lib/use-client-calls.ts';
import { useIsThere, useOnChange } from '../lib/use-on-change.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { LoadMore } from './LoadMore.tsx';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';
import { PluginLogView } from './PluginLogView.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

export type PluginTrustTierValue = 'untrusted' | 'limited' | 'trusted';
export type BundleKindValue = 'plugin' | 'skill' | 'hook-pack' | 'policy-pack';

const VALID_BUNDLE_KINDS: ReadonlySet<string> = new Set<BundleKindValue>([
  'plugin',
  'skill',
  'hook-pack',
  'policy-pack',
]);

const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

const TRUST_NAMES: Readonly<Record<string, string>> = { untrusted: 'Not trusted', limited: 'Limited', trusted: 'Trusted' };
const KIND_NAMES: Readonly<Record<string, string>> = { plugin: 'plugin', skill: 'skill', 'hook-pack': 'hooks', 'policy-pack': 'rules' };
const UNAPPLIED: Readonly<Record<string, string>> = {
  'files-changed': 'its files have changed since',
  moved: 'its folder has moved since',
  unbound: 'set without a record of its files',
};

/** A check without the publisher's public key says nothing about the signature. */
const passedLine = (name: string, hasKey: boolean): string => hasKey
  ? `"${name}" is as its publisher signed it.`
  : `The files that describe "${name}" are right. Its signature is not checked; paste the public key of its publisher under "Trust" for that.`;

export interface PluginRuntimeStatusEntry {
  readonly id: string;
  readonly name?: string | undefined;
  readonly displayName?: string | undefined;
  readonly kind?: string | undefined;
  readonly version?: string | undefined;
  readonly trustTier?: string | undefined;
  readonly state?: string | undefined;
  readonly reason?: string | undefined;
  readonly olderRuns?: boolean | undefined;
  readonly tools?: readonly string[] | undefined;
  readonly commands?: readonly string[] | undefined;
  readonly panels?: readonly string[] | undefined;
  readonly hooks?: readonly string[] | undefined;
}

/** A plugin and a skill may have the same id. */
const pluginKeyOf = ({ kind = 'plugin', id }: Pick<PluginRuntimeStatusEntry, 'id' | 'kind'>): string => `${kind}:${id}`;

export interface PluginStatusResponse {
  readonly allowThirdPartyPlugins?: boolean | undefined;
  readonly activeVmCount?: number | undefined;
  readonly plugins?: readonly PluginRuntimeStatusEntry[] | undefined;
}

export interface InstalledBundleEntry {
  readonly id: string;
  readonly kind: string;
  readonly name?: string | undefined;
  readonly version: string;
  readonly sha256: string;
  readonly trustTier?: string | undefined;
  readonly effectiveTrustTier?: string | undefined;
  readonly unappliedTier?: string | undefined;
  readonly runtimeState?: string | undefined;
  readonly grantedCapabilities?: { readonly runtime?: readonly string[] | undefined } | undefined;
  readonly revokedCapabilities?: readonly string[] | undefined;
  readonly installDir?: string | undefined;
  readonly installedAt?: string | undefined;
}

export interface PluginTrustRecordEntry {
  readonly pluginName: string;
  readonly kind?: string | undefined;
  readonly tier: PluginTrustTierValue;
  readonly effectiveTier?: PluginTrustTierValue | undefined;
  readonly unappliedTier?: string | undefined;
  readonly contentDigest?: string | undefined;
  readonly grantedBy?: string | undefined;
  readonly codeVerified?: boolean | undefined;
  readonly signatureFingerprint?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface CatalogBundleEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly kind: string;
  readonly description: string;
  readonly allowedByPolicy?: boolean | undefined;
  readonly manifestPubkeyFingerprint?: string | undefined;
  readonly source: {
    readonly kind?: string | undefined;
    readonly location: string;
    readonly sha256: string;
    readonly ref?: string | undefined;
  };
  readonly capabilities?: {
    readonly runtime?: readonly string[] | undefined;
    readonly highRisk?: boolean | undefined;
  } | undefined;
}

export interface PluginVerifyResult {
  readonly id: string;
  readonly valid: boolean;
  readonly reason?: string | undefined;
  readonly signatureFingerprint?: string | undefined;
  readonly aggregateDigest?: string | undefined;
  readonly codeVerified?: boolean | undefined;
  readonly effectiveTier?: string | undefined;
  readonly manifestErrors?: readonly string[] | undefined;
  readonly fileCount?: number | undefined;
}

export function inferBundleSourceKind(
  location: string,
  explicitSourceKind?: string,
  ref?: string,
): PluginSourceKind {
  const normalized = (explicitSourceKind ?? '').trim().toLowerCase();
  if (normalized === 'file' || normalized === 'local-path') return 'file';
  if (normalized === 'url' || normalized === 'https-archive') return 'url';
  if (normalized === 'git' || normalized === 'git-repo') return 'git';
  return pluginSourceKind(location, ref);
}

export function buildBundleInstallPayload(params: {
  readonly location: string;
  readonly sha256: string;
  readonly sourceKind?: string | undefined;
  readonly ref?: string | undefined;
  readonly bundleId?: string | undefined;
  readonly manifestPubkeyFingerprint?: string | undefined;
  readonly publicKeyPem?: string | undefined;
  readonly requireManifestSignature?: boolean | undefined;
}): Record<string, unknown> {
  const location = params.location.trim();
  const sha256 = params.sha256.trim().toLowerCase();
  const ref = params.ref?.trim();
  const sourceKind = inferBundleSourceKind(location, params.sourceKind, ref);
  const bundleId = params.bundleId?.trim();
  const publicKeyPem = params.publicKeyPem?.trim();

  return {
    source: {
      kind: sourceKind,
      location,
      sha256,
      ...(ref ? { ref } : {}),
    },
    ...(bundleId ? { bundleId } : {}),
    ...(params.manifestPubkeyFingerprint ? { manifestPubkeyFingerprint: params.manifestPubkeyFingerprint } : {}),
    ...(publicKeyPem ? { publicKeyPem } : {}),
    ...(params.requireManifestSignature ? { requireManifestSignature: true } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toTrustTier(value: unknown): PluginTrustTierValue | undefined {
  return value === 'untrusted' || value === 'limited' || value === 'trusted' ? value : undefined;
}

export function normalizePluginTrustRecord(raw: unknown): PluginTrustRecordEntry | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const rawName = typeof rec['pluginName'] === 'string' && rec['pluginName'].trim().length > 0
    ? rec['pluginName'].trim()
    : typeof rec['id'] === 'string' && rec['id'].trim().length > 0
      ? rec['id'].trim()
      : '';
  if (!rawName) return null;
  const tier = toTrustTier(rec['tier']) ?? 'untrusted';
  const effectiveTier = toTrustTier(rec['effectiveTier']);
  return {
    pluginName: rawName,
    ...(typeof rec['kind'] === 'string' && rec['kind'].trim() ? { kind: rec['kind'].trim() } : {}),
    tier,
    ...(effectiveTier ? { effectiveTier } : {}),
    ...(typeof rec['unappliedTier'] === 'string' && rec['unappliedTier'].trim()
      ? { unappliedTier: rec['unappliedTier'].trim() }
      : {}),
    ...(typeof rec['contentDigest'] === 'string' && rec['contentDigest'].trim()
      ? { contentDigest: rec['contentDigest'].trim() }
      : {}),
    ...(typeof rec['grantedBy'] === 'string' && rec['grantedBy'].trim()
      ? { grantedBy: rec['grantedBy'].trim() }
      : {}),
    ...(typeof rec['codeVerified'] === 'boolean' ? { codeVerified: rec['codeVerified'] } : {}),
    ...(typeof rec['signatureFingerprint'] === 'string' && rec['signatureFingerprint'].trim()
      ? { signatureFingerprint: rec['signatureFingerprint'].trim() }
      : {}),
    ...(typeof rec['updatedAt'] === 'string' && rec['updatedAt'].trim()
      ? { updatedAt: rec['updatedAt'].trim() }
      : {}),
  };
}

export function normalizePluginVerifyResult(id: string, raw: unknown): PluginVerifyResult {
  const rec = asRecord(raw);
  const sig = asRecord(rec?.['signature']);
  const digest = asRecord(rec?.['digest']);
  const trust = asRecord(rec?.['trust']);
  const rawManifestErrors = Array.isArray(rec?.['manifestErrors'])
    ? rec['manifestErrors'].filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];

  const valid = typeof rec?.['valid'] === 'boolean'
    ? rec['valid']
    : typeof sig?.['valid'] === 'boolean'
      ? sig['valid']
      : Boolean(rec?.['ok']);

  const reason =
    (typeof sig?.['reason'] === 'string' && sig['reason'].trim() ? sig['reason'].trim() : undefined)
    ?? (rawManifestErrors.length > 0 ? rawManifestErrors.join('; ') : undefined)
    ?? (typeof rec?.['reason'] === 'string' && rec['reason'].trim() ? rec['reason'].trim() : undefined);

  const signatureFingerprint =
    (typeof sig?.['signatureFingerprint'] === 'string' && sig['signatureFingerprint'].trim()
      ? sig['signatureFingerprint'].trim()
      : undefined)
    ?? (typeof trust?.['signatureFingerprint'] === 'string' && trust['signatureFingerprint'].trim()
      ? trust['signatureFingerprint'].trim()
      : undefined)
    ?? (typeof rec?.['publicKeyFingerprint'] === 'string' && rec['publicKeyFingerprint'].trim()
      ? rec['publicKeyFingerprint'].trim()
      : undefined)
    ?? (typeof rec?.['signatureFingerprint'] === 'string' && rec['signatureFingerprint'].trim()
      ? rec['signatureFingerprint'].trim()
      : undefined);

  const aggregateDigest =
    (typeof sig?.['aggregateDigest'] === 'string' && sig['aggregateDigest'].trim()
      ? sig['aggregateDigest'].trim()
      : undefined)
    ?? (typeof digest?.['aggregateDigest'] === 'string' && digest['aggregateDigest'].trim()
      ? digest['aggregateDigest'].trim()
      : undefined)
    ?? (typeof rec?.['aggregateDigest'] === 'string' && rec['aggregateDigest'].trim()
      ? rec['aggregateDigest'].trim()
      : undefined);

  const codeVerified =
    typeof sig?.['codeVerified'] === 'boolean'
      ? sig['codeVerified']
      : typeof trust?.['codeVerified'] === 'boolean'
        ? trust['codeVerified']
        : typeof rec?.['codeVerified'] === 'boolean'
          ? rec['codeVerified']
          : undefined;

  const effectiveTier = typeof trust?.['effectiveTier'] === 'string' && trust['effectiveTier'].trim()
    ? trust['effectiveTier'].trim()
    : undefined;

  const fileCount = typeof digest?.['fileCount'] === 'number' && Number.isFinite(digest['fileCount'])
    ? digest['fileCount']
    : undefined;

  return {
    id,
    valid,
    ...(reason ? { reason } : {}),
    ...(signatureFingerprint ? { signatureFingerprint } : {}),
    ...(aggregateDigest ? { aggregateDigest } : {}),
    ...(codeVerified !== undefined ? { codeVerified } : {}),
    ...(effectiveTier ? { effectiveTier } : {}),
    ...(rawManifestErrors.length > 0 ? { manifestErrors: rawManifestErrors } : {}),
    ...(fileCount !== undefined ? { fileCount } : {}),
  };
}

export interface PluginsManagerTabProps {
  readonly client: GoodVibesClient | null;
  readonly connected: boolean;
  readonly callWithStepUp?: (<TResult = unknown>(method: string, params?: Record<string, unknown>) => Promise<TResult>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

interface PendingConfirmAction {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly run: () => Promise<void>;
}

export function PluginsManagerTab(props: PluginsManagerTabProps) {
  const { client, connected, callWithStepUp: externalCallWithStepUp, onNotify } = props;
  const internalStepUp = useStepUpRpc(client);
  const invokeAdminRpc = externalCallWithStepUp ?? internalStepUp.callWithStepUp;

  const { readings, read, load } = useReadings(client);
  const [statusData, setStatusData] = useState<PluginStatusResponse | null>(null);
  const [bundles, setBundles] = useState<readonly InstalledBundleEntry[]>([]);
  const [trustRecords, setTrustRecords] = useState<readonly PluginTrustRecordEntry[]>([]);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Install bundle form
  const [installSourceKind, setInstallSourceKind] = usePlaceState<'auto' | PluginSourceKind>('typed.plugins.from', 'auto');
  const [installSource, setInstallSource] = useState('');
  const [installSha256, setInstallSha256] = useState('');
  const [installRef, setInstallRef] = useState('');

  // Signed catalog browse form
  const [catalogUrl, setCatalogUrl] = useState('');
  const [catalogRequireSigned, setCatalogRequireSigned] = usePlaceState('typed.plugins.onlySigned', true);
  const [catalogFingerprints, setCatalogFingerprints] = useState('');
  const [catalogBundles, setCatalogBundles] = useState<readonly CatalogBundleEntry[]>([]);
  const [catalogDrawn, setCatalogDrawn] = useState(LIST_PAGE_ROWS);
  const [catalogMeta, setCatalogMeta] = useState<string | null>(null);
  const [browsingCatalog, setBrowsingCatalog] = useState(false);
  const catalogAsked = useRef(0);
  /** With another address or another check, what the one before gave is no longer shown. */
  const forgetCatalog = (): void => {
    catalogAsked.current += 1;
    setCatalogBundles([]);
    setCatalogMeta(null);
    setBrowsingCatalog(false);
  };

  // Verify plugin form & results
  const [verifyPubkeyPem, setVerifyPubkeyPem] = useState('');
  const [verifyResults, setVerifyResults] = useState<Readonly<Record<string, PluginVerifyResult>>>({});
  const typedPem = useRef(verifyPubkeyPem);
  typedPem.current = verifyPubkeyPem;

  // The rows whose log is open
  const [openLogs, setOpenLogs] = useState<ReadonlySet<string>>(new Set());

  // Confirmations (trusted elevation, uninstall, revoke, unload all)
  const [confirmAction, setConfirmAction] = useState<PendingConfirmAction | null>(null);

  const hostGenRef = useRef(0);
  const mountedRef = useIsThere(() => { hostGenRef.current += 1; });
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;

  const isCurrentHost = (reqClient: GoodVibesClient, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;

  useOnChange([client], () => {
    hostGenRef.current += 1;
    setStatusData(null);
    setBundles([]);
    setTrustRecords([]);
    forgetCatalog();
    setVerifyResults({});
    setVerifyPubkeyPem('');
    setConfirmAction(null);
    setError(null);
    setBusyKey(null);
  });

  const notifyRpcErr = useCallback((err: unknown): void => {
    if (!isStepUpCancelledError(err)) {
      const msg = errMsg(err);
      setError(msg);
      onNotify(msg, 'error');
    }
  }, [onNotify]);
  const whyFailed = useWhyFailed();
  const tellFailed = (err: unknown, reqClient: GoodVibesClient): void => {
    const why = whyFailed(err);
    if (why !== undefined && activeClientRef.current === reqClient) notifyRpcErr(why);
  };

  // Each of the three is read by itself; away from home each has its own press for the passkey.
  type Why = { readonly isByPerson?: boolean; readonly isChanged?: boolean };
  const rows = useRef(new PluginRows<PluginRuntimeStatusEntry>()).current;
  const readStatus = (why?: Why): Promise<void> => load('status', async (from, isNewest) => {
    let answer: PluginStatusResponse = {};
    const plugins = await rows.read(async () => {
      answer = await from.call<PluginStatusResponse>('plugins.status', {});
      return answer.plugins ?? [];
    });
    if (!isNewest()) return false;
    setStatusData({ ...answer, plugins });
    return true;
  }, why);
  const readBundles = (why?: Why): Promise<void> => read<{ readonly bundles?: readonly InstalledBundleEntry[] | undefined }>(
    'bundles', 'plugins.bundles.list', {}, (answer) => setBundles(answer.bundles ?? []), why,
  );
  const readTrust = (why?: Why): Promise<void> => read<{ readonly records?: readonly PluginTrustRecordEntry[] | undefined }>(
    'trust', 'plugins.trust.list', {},
    ({ records = [] }) => setTrustRecords(records.map(normalizePluginTrustRecord).filter((record) => record !== null)),
    why,
  );
  const refreshAll = async (why?: Why): Promise<void> => {
    if (!connected) return;
    await Promise.all([readStatus(why), readBundles(why), readTrust(why)]);
  };

  useEffect(() => {
    if (!client || !connected) return undefined;
    void refreshAll();
    return client.subscribeEvents?.(({ event }) => {
      const told = pluginRowIn<PluginRuntimeStatusEntry>(event);
      if (told === 'read') void refreshAll({ isChanged: true });
      if (told === 'read' || !told) return;
      rows.tell(told);
      setStatusData((before) => before && { ...before, plugins: withPluginRow(before.plugins ?? [], told) });
    });
  }, [client, connected]);

  const runMutating = async (
    key: string,
    fn: (reqClient: GoodVibesClient, reqHostGen: number) => Promise<void>,
  ): Promise<void> => {
    const reqClient = activeClientRef.current;
    const reqHostGen = hostGenRef.current;
    if (!reqClient || !connected || busyKey !== null) return;
    setBusyKey(key);
    setError(null);
    try {
      await fn(reqClient, reqHostGen);
      if (isCurrentHost(reqClient, reqHostGen)) {
        await refreshAll({ isChanged: true });
      }
    } catch (err) {
      tellFailed(err, reqClient);
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setBusyKey(null);
      }
    }
  };

  const handleReload = (): void => {
    void runMutating('reload', async (reqClient, reqHostGen) => {
      const res = await invokeAdminRpc<PluginStatusResponse | undefined>('plugins.reload', {});
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      const all = res?.plugins ?? [];
      const running = all.filter(({ state }) => state === 'active').length;
      const others = all.length - running;
      onNotify([
        `${running === 1 ? '1 plugin runs' : `${running} plugins run`} again.`,
        newerOnesDownLine(all),
        others > 0 ? `${others} not; the list says why.` : undefined,
      ].filter(Boolean).join(' '), 'success');
    });
  };

  const handleLoad = (plugin: PluginRuntimeStatusEntry): void => {
    const key = pluginKeyOf(plugin);
    void runMutating(`load:${key}`, async (reqClient, reqHostGen) => {
      const res = await invokeAdminRpc<PluginStatusResponse>('plugins.reload', { id: key });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      const { state = 'error', reason } = res.plugins?.find((entry) => pluginKeyOf(entry) === key) ?? {};
      onNotify(pluginStateSentence(plugin.id, state, reason), state === 'active' && !reason ? 'success' : 'error');
    });
  };

  const handleUnload = (plugin?: PluginRuntimeStatusEntry): void => {
    setConfirmAction({
      title: plugin ? 'Stop This Plugin?' : 'Stop All Plugins?',
      message: plugin
        ? `The tools, commands and pages of "${plugin.id}" are gone at once. "Load" brings them back.`
        : 'The tools, commands and pages of all plugins are gone at once. "Load All Again" brings them back.',
      confirmLabel: plugin ? 'Stop Plugin' : 'Stop All',
      run: async () => {
        const key = plugin ? pluginKeyOf(plugin) : 'all';
        await runMutating(`unload:${key}`, async (reqClient, reqHostGen) => {
          await invokeAdminRpc('plugins.unload', plugin ? { id: key } : {});
          if (!isCurrentHost(reqClient, reqHostGen)) return;
          onNotify(plugin ? `"${plugin.id}" is stopped.` : 'All plugins are stopped.', 'info');
        });
      },
    });
  };

  const handleInstallBundle = async (params: {
    readonly location: string;
    readonly sha256: string;
    readonly sourceKind?: string | undefined;
    readonly ref?: string | undefined;
    readonly bundleId?: string | undefined;
    readonly manifestPubkeyFingerprint?: string | undefined;
  }): Promise<void> => {
    const location = params.location.trim();
    const sha = params.sha256.trim().toLowerCase();
    if (!location || !sha) {
      onNotify('Enter where the plugin is and its SHA-256 sum.', 'error');
      return;
    }
    if (!SHA256_HEX_RE.test(sha)) {
      onNotify('A SHA-256 sum is 64 characters long, digits and the letters a to f.', 'error');
      return;
    }
    const emptied = emptiedSince();
    await runMutating(`install:${location}`, async (reqClient, reqHostGen) => {
      const trimmedPem = verifyPubkeyPem.trim();
      const payload = buildBundleInstallPayload({
        location,
        sha256: sha,
        sourceKind: params.sourceKind,
        ref: params.ref,
        bundleId: params.bundleId,
        manifestPubkeyFingerprint: params.manifestPubkeyFingerprint,
        ...(trimmedPem ? { publicKeyPem: trimmedPem } : {}),
      });
      const { receipt, plugins } = await invokeAdminRpc<PluginStatusResponse & { readonly receipt: InstalledBundleEntry }>('plugins.bundles.install', payload);
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      // One of the catalog leaves the form as it is.
      if (params.location === installSource) {
        setInstallSource(emptied(installSource));
        setInstallSha256(emptied(installSha256));
        setInstallRef(emptied(installRef));
      }
      const row = plugins?.find((entry) => pluginKeyOf(entry) === pluginKeyOf(receipt));
      onNotify(`Installed. ${row?.reason ?? runsOnce(askedCapabilities(receipt))}`, 'success');
    });
  };

  const handleUninstallBundle = (bundle: InstalledBundleEntry): void => {
    setConfirmAction({
      title: 'Uninstall It?',
      message: `"${bundle.name || bundle.id}" is stopped and removed from this computer, and so is the trust you gave it.`,
      confirmLabel: 'Uninstall',
      run: async () => {
        await runMutating(`uninstall:${bundle.kind}:${bundle.id}`, async (reqClient, reqHostGen) => {
          await invokeAdminRpc('plugins.bundles.uninstall', { id: bundle.id, kind: bundle.kind });
          if (!isCurrentHost(reqClient, reqHostGen)) return;
          onNotify(`"${bundle.name || bundle.id}" is uninstalled.`, 'info');
        });
      },
    });
  };

  const executeSetTrust = async (
    id: string,
    tier: PluginTrustTierValue,
    kind?: string,
  ): Promise<void> => {
    const cleanId = id.trim();
    if (!cleanId) return;
    const validKind = kind && VALID_BUNDLE_KINDS.has(kind) ? kind : undefined;
    await runMutating(`trust:${pluginKeyOf({ id: cleanId, kind: validKind })}:${tier}`, async (reqClient, reqHostGen) => {
      const trimmedPem = verifyPubkeyPem.trim();
      const res = await invokeAdminRpc<PluginStatusResponse | undefined>('plugins.trust.set', {
        id: cleanId,
        tier,
        ...(validKind ? { kind: validKind } : {}),
        ...(tier === 'trusted' ? { confirmed: true } : {}),
        ...(trimmedPem ? { publicKeyPem: trimmedPem } : {}),
      });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      const updated = res?.plugins?.find((entry) => entry.id === cleanId && (!validKind || pluginKeyOf(entry) === `${validKind}:${cleanId}`));
      if (tier !== 'untrusted' && (updated?.state === 'quarantined' || updated?.state === 'error')) {
        onNotify(
          `Saved, but "${cleanId}" still doesn't run${updated.reason ? `: ${updated.reason}` : '.'}`,
          'error',
        );
        return;
      }
      if (updated?.state === 'active' && updated.reason) {
        onNotify(pluginStateSentence(cleanId, 'active', updated.reason), 'error');
        return;
      }
      const bundle = bundles.find((b) => b.id === cleanId && (!validKind || b.kind === validKind));
      onNotify(`"${cleanId}": ${trustMeans(tier, bundle && askedCapabilities(bundle))}`, 'success');
    });
  };

  const requestSetTrust = (id: string, tier: PluginTrustTierValue, kind?: string): void => {
    const cleanId = id.trim();
    if (!cleanId) return;
    if (tier === 'trusted') {
      const hasPubkey = verifyPubkeyPem.trim().length > 0;
      setConfirmAction({
        title: 'Trust This Plugin?',
        message: `"${cleanId}" can then do everything it asks for, such as writing files, going online and running programs. ${hasPubkey
          ? 'Its signature is checked with the public key you pasted.'
          : 'Its signature is not checked, because no public key of its publisher is pasted under "Trust".'} When one of its files changes, it stops until you trust it again.`,
        confirmLabel: 'Trust It',
        run: async () => {
          await executeSetTrust(cleanId, 'trusted', kind);
        },
      });
      return;
    }
    void executeSetTrust(cleanId, tier, kind);
  };

  const handleRevokeTrust = (id: string, kind?: string): void => {
    const cleanId = id.trim();
    if (!cleanId) return;
    const validKind = kind && VALID_BUNDLE_KINDS.has(kind) ? kind : undefined;
    setConfirmAction({
      title: 'Take the Trust Back?',
      message: `"${cleanId}" then doesn't run until you choose Limited or Trusted for it again.`,
      confirmLabel: 'Take It Back',
      run: async () => {
        await runMutating(`revoke:${pluginKeyOf({ id: cleanId, kind: validKind })}`, async (reqClient, reqHostGen) => {
          await invokeAdminRpc('plugins.trust.revoke', {
            id: cleanId,
            ...(validKind ? { kind: validKind } : {}),
          });
          if (!isCurrentHost(reqClient, reqHostGen)) return;
          onNotify(`"${cleanId}" doesn't run any more.`, 'info');
        });
      },
    });
  };

  const handleVerifyPlugin = async (plugin: PluginRuntimeStatusEntry): Promise<void> => {
    const { id, kind } = plugin;
    const key = pluginKeyOf(plugin);
    const reqClient = activeClientRef.current;
    const reqHostGen = hostGenRef.current;
    if (!reqClient || !connected) return;
    const validKind = kind && VALID_BUNDLE_KINDS.has(kind) ? kind : undefined;
    setBusyKey(`verify:${key}`);
    setError(null);
    try {
      const trimmedPem = verifyPubkeyPem.trim();
      const res = await invokeAdminRpc<unknown>('plugins.verify', {
        id,
        ...(validKind ? { kind: validKind } : {}),
        ...(trimmedPem ? { publicKeyPem: trimmedPem } : {}),
      });
      if (!isCurrentHost(reqClient, reqHostGen) || typedPem.current.trim() !== trimmedPem) return;
      const parsed = normalizePluginVerifyResult(id, res);
      setVerifyResults((prev) => ({
        ...prev,
        [key]: parsed,
      }));
      onNotify(
        parsed.valid
          ? passedLine(id, trimmedPem !== '')
          : `"${id}" did not pass the check: ${parsed.reason ?? 'its signature is not right'}`,
        parsed.valid ? 'success' : 'error',
      );
    } catch (err) {
      tellFailed(err, reqClient);
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setBusyKey(null);
      }
    }
  };

  const handleBrowseCatalog = async (): Promise<void> => {
    const reqClient = activeClientRef.current;
    const reqHostGen = hostGenRef.current;
    const target = catalogUrl.trim();
    if (!reqClient || !connected || !target || browsingCatalog) return;
    const turn = ++catalogAsked.current;
    const isWanted = (): boolean => isCurrentHost(reqClient, reqHostGen) && catalogAsked.current === turn;
    setBrowsingCatalog(true);
    setError(null);
    try {
      const fingerprints = catalogFingerprints
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const isHttp = /^https?:\/\//i.test(target);
      const { bundles, catalogId, publisherKeyFingerprint } = await invokeAdminRpc<{
        readonly catalogId?: string | undefined;
        readonly publisherKeyFingerprint?: string | undefined;
        readonly bundles: readonly CatalogBundleEntry[];
      }>('plugins.catalog.browse', {
        ...(isHttp ? { url: target } : { path: target }),
        requireSigned: catalogRequireSigned,
        ...(fingerprints.length > 0 ? { trustedPublisherFingerprints: fingerprints } : {}),
      });
      if (!isWanted()) return;
      setCatalogBundles(bundles);
      setCatalogDrawn(LIST_PAGE_ROWS);
      setCatalogMeta(
        [
          catalogId,
          bundles.length === 1 ? '1 plugin' : `${bundles.length} plugins`,
          publisherKeyFingerprint ? `signed with the key ${publisherKeyFingerprint}` : undefined,
        ].filter(Boolean).join(', '),
      );
    } catch (err) {
      if (isWanted()) notifyRpcErr(err);
    } finally {
      if (isWanted()) setBrowsingCatalog(false);
    }
  };

  const plugins = statusData?.plugins ?? [];
  /** Of the version that is installed. An older one can run in its place. */
  const installedStateOf = ({ kind, id, runtimeState = 'active' }: InstalledBundleEntry): string => {
    const row = plugins.find((plugin) => pluginKeyOf(plugin) === `${kind}:${id}`);
    return row?.olderRuns ? 'error' : row?.state ?? runtimeState;
  };

  return (
    <div className="gv-dest-stack" data-plugins-manager-tab="true">
      <div className="gv-card">
        <div className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div>
            <strong>Plugins</strong>
            <div className="gv-muted" style={{ fontSize: 12 }}>
              {statusData?.allowThirdPartyPlugins === false
                ? 'The managed policy of this computer does not allow any plugins.'
                : PLUGINS_INTRODUCTION}
            </div>
          </div>
          <div className="gv-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={!connected || isRefreshing}
              onClick={() => {
                setIsRefreshing(true);
                void refreshAll({ isByPerson: true }).finally(() => setIsRefreshing(false));
              }}
            >
              <RefreshCw size={13} /> Refresh
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              data-plugins-reload="true"
              disabled={!connected || busyKey !== null}
              onClick={handleReload}
            >
              {busyKey === 'reload' ? 'Loading…' : 'Load All Again'}
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              data-plugins-unload-all="true"
              disabled={!connected || busyKey !== null}
              onClick={() => handleUnload()}
            >
              Stop All…
            </button>
          </div>
        </div>
        {error && (
          <div className="gv-banner-warn" role="alert" style={{ fontSize: 12, marginTop: 8 }}>
            {error}
          </div>
        )}
      </div>

      <div className="gv-card">
        <strong>Your Plugins{isRead(readings['status']) ? ` (${plugins.length})` : ''}</strong>
        <LoadStatusLine reading={readings['status']} what="The plugins" onLoad={() => void readStatus({ isByPerson: true })} />
        {plugins.length === 0 ? (
          isUpToDate(readings['status']) && <div className="gv-muted" style={{ fontSize: 12 }}>No plugin is installed.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {plugins.map((p) => {
              const key = pluginKeyOf(p);
              const verification = verifyResults[key];
              const isLogOpen = openLogs.has(key);
              const loadAction = pluginLoadAction(p.state);
              return (
                <div
                  key={key}
                  data-plugin-status-row={key}
                  data-row={key}
                  style={{
                    padding: 8,
                    borderRadius: 6,
                    border: '1px solid var(--line)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <div className="gv-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <strong>{p.displayName || p.name || p.id}</strong>
                      {p.kind && p.kind !== 'plugin' && <span className="gv-pill">{KIND_NAMES[p.kind] ?? p.kind}</span>}
                      {p.version && <span className="gv-pill">v{p.version}</span>}
                      {p.state !== 'active' && <span className="gv-pill gv-pill-warn">{pluginStateLabel(p.state)}</span>}
                      {p.olderRuns && <span className="gv-pill gv-pill-warn">{NEWER_ONE_DOWN}</span>}
                      <span className="gv-pill">{TRUST_NAMES[p.trustTier ?? 'untrusted'] ?? p.trustTier}</span>
                    </div>
                    <div className="gv-row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="gv-btn"
                        aria-expanded={isLogOpen}
                        disabled={!client}
                        onClick={() => setOpenLogs((open) => new Set(isLogOpen ? [...open].filter((k) => k !== key) : [...open, key]))}
                      >
                        <ScrollText size={12} /> Log
                      </button>
                      <button
                        type="button"
                        className="gv-btn"
                        data-plugin-verify={key}
                        disabled={!connected || busyKey !== null}
                        onClick={() => void handleVerifyPlugin(p)}
                      >
                        <ShieldCheck size={12} /> Check It
                      </button>
                      {loadAction === 'load' && (
                        <button
                          type="button"
                          className="gv-btn gv-btn-accent"
                          data-plugin-load={key}
                          disabled={!connected || busyKey !== null}
                          onClick={() => handleLoad(p)}
                        >
                          {busyKey === `load:${key}` ? 'Loading…' : 'Load'}
                        </button>
                      )}
                      {loadAction === 'stop' && (
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          data-plugin-unload={key}
                          disabled={!connected || busyKey !== null}
                          onClick={() => handleUnload(p)}
                        >
                          Stop…
                        </button>
                      )}
                    </div>
                  </div>
                  {p.reason && <div className="gv-muted" style={{ fontSize: 12 }}>{p.reason}</div>}
                  {isLogOpen && client && (
                    <PluginLogView client={client} call={invokeAdminRpc} pluginId={p.id} kind={p.kind} name={p.displayName || p.name || p.id} />
                  )}
                  {verification && (
                    <div
                      data-plugin-verify-result={key}
                      className={verification.valid ? 'gv-muted' : 'gv-banner-warn'}
                      style={{ fontSize: 12, overflowWrap: 'anywhere' }}
                    >
                      {verification.valid ? (
                        <>
                          <CheckCircle2 size={12} /> {passedLine(p.displayName || p.name || p.id, verifyPubkeyPem.trim() !== '')}
                          {verification.signatureFingerprint ? ` Key: ${verification.signatureFingerprint}.` : ''}
                          {verification.aggregateDigest ? ` SHA-256 of its files: ${verification.aggregateDigest}.` : ''}
                        </>
                      ) : (
                        <>It did not pass the check: {verification.reason ?? 'its signature is not right'}</>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="gv-card">
        <strong>Installed{isRead(readings['bundles']) ? ` (${bundles.length})` : ''}</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          Plugins, skills, hooks and rules you installed. None of them runs until you choose Limited or Trusted for it.
          Limited: {trustMeans('limited')} Trusted: {trustMeans('trusted')}
        </div>
        <LoadStatusLine reading={readings['bundles']} what="The plugins and skills you installed" onLoad={() => void readBundles({ isByPerson: true })} />
        {bundles.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {bundles.map((b) => (
              <div
                key={`${b.kind}:${b.id}`}
                data-bundle-row={`${b.kind}:${b.id}`}
                data-row={`bundle ${b.kind}:${b.id}`}
                style={{
                  padding: 8,
                  borderRadius: 6,
                  border: '1px solid var(--line)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <div className="gv-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <strong>{b.name || b.id}</strong>
                    <span className="gv-pill">{KIND_NAMES[b.kind] ?? b.kind}</span>
                    <span className="gv-pill" title={`SHA-256: ${b.sha256}`}>v{b.version}</span>
                    {installedStateOf(b) !== 'active' && <span className="gv-pill gv-pill-warn">{pluginStateLabel(installedStateOf(b))}</span>}
                  </div>
                  <div className="gv-row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="gv-btn"
                      data-trust-grant-limited={`${b.kind}:${b.id}`}
                      disabled={!connected || busyKey !== null}
                      onClick={() => requestSetTrust(b.id, 'limited', b.kind)}
                    >
                      Limited
                    </button>
                    <button
                      type="button"
                      className="gv-btn gv-btn-warn"
                      data-trust-grant-trusted={`${b.kind}:${b.id}`}
                      disabled={!connected || busyKey !== null}
                      onClick={() => requestSetTrust(b.id, 'trusted', b.kind)}
                    >
                      <ShieldAlert size={12} /> Trusted…
                    </button>
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      data-bundle-uninstall={`${b.kind}:${b.id}`}
                      disabled={!connected || busyKey !== null}
                      onClick={() => handleUninstallBundle(b)}
                    >
                      <Trash2 size={12} /> Uninstall…
                    </button>
                  </div>
                </div>
                {asksForTrust(askedCapabilities(b)) && (
                  <div className="gv-muted" style={{ fontSize: 12 }}>It asks to {asksForTrust(askedCapabilities(b))}, so it doesn't run as Limited.</div>
                )}
              </div>
            ))}
          </div>
        )}

        <form
          data-bundle-install-form="true"
          style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 8, borderTop: '1px solid var(--line)' }}
          onSubmit={(e) => {
            e.preventDefault();
            void handleInstallBundle({
              location: installSource,
              sha256: installSha256,
              sourceKind: installSourceKind === 'auto' ? undefined : installSourceKind,
              ref: installRef || undefined,
            });
          }}
        >
          <strong style={{ fontSize: 12 }}>Install Another</strong>
          <Field label="Address, or path on the computer of GoodVibes">
            <input
              {...AS_TYPED}
              className="gv-input"
              placeholder="https://example.com/plugin.tar"
              value={installSource}
              onChange={(e) => setInstallSource(e.target.value)}
            />
          </Field>
          <Field label="What is there">
            <select
              className="gv-select"
              value={installSourceKind}
              onChange={(e) => setInstallSourceKind(e.target.value as 'auto' | PluginSourceKind)}
            >
              <option value="auto">Find out by itself</option>
              <option value="url">Archive on the web</option>
              <option value="file">File on the computer of GoodVibes</option>
              <option value="git">Git repository</option>
            </select>
          </Field>
          <Field label="SHA-256 sum" help="It comes from whoever offers the plugin. What you get is installed only when it has exactly this sum.">
            <input
              {...AS_TYPED}
              className="gv-input gv-mono"
              value={installSha256}
              onChange={(e) => setInstallSha256(e.target.value)}
            />
          </Field>
          <Field label="Git branch, tag or commit (optional)">
            <input {...AS_TYPED} className="gv-input" value={installRef} onChange={(e) => setInstallRef(e.target.value)} />
          </Field>
          <span>
            <button
              type="submit"
              className="gv-btn gv-btn-accent"
              disabled={!connected || busyKey !== null || !installSource.trim() || !installSha256.trim()}
            >
              <Download size={12} /> {busyKey === `install:${installSource.trim()}` ? 'Installing…' : 'Install'}
            </button>
          </span>
        </form>
      </div>

      <div className="gv-card">
        <strong>Trust{isRead(readings['trust']) ? ` (${trustRecords.length})` : ''}</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          It holds for the files as they were then. When one of them changes, the plugin stops until you decide again.
          With the public key of a publisher, "Check It" and "Trusted" check the signature too, and only what is signed with that key can be installed.
        </div>
        <Field label="Public key of the publisher (optional)">
          <textarea
            {...AS_TYPED}
            className="gv-input gv-mono"
            placeholder="-----BEGIN PUBLIC KEY-----"
            rows={2}
            style={{ fontSize: 11 }}
            value={verifyPubkeyPem}
            onChange={(e) => {
              // What was found holds for the key it was checked with.
              setVerifyPubkeyPem(e.target.value);
              setVerifyResults({});
            }}
          />
        </Field>
        <LoadStatusLine reading={readings['trust']} what="The plugins you trust" onLoad={() => void readTrust({ isByPerson: true })} />
        {trustRecords.length === 0 ? (
          isUpToDate(readings['trust']) && <div className="gv-muted" style={{ fontSize: 12 }}>You have not trusted any plugin yet.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {trustRecords.map((rec) => {
              const displayTier = rec.effectiveTier ?? rec.tier;
              const key = pluginKeyOf({ id: rec.pluginName, kind: rec.kind });
              return (
                <div
                  key={key}
                  data-trust-row={key}
                  data-row={`trust ${key}`}
                  className="gv-row-between"
                  style={{ padding: 6, borderRadius: 6, border: '1px solid var(--line)', gap: 8, flexWrap: 'wrap' }}
                >
                  <div className="gv-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <strong>{rec.pluginName}</strong>
                    {rec.kind && <span className="gv-pill">{KIND_NAMES[rec.kind] ?? rec.kind}</span>}
                    <span className={`gv-pill ${displayTier === 'trusted' ? 'gv-pill-warn' : displayTier === 'limited' ? 'gv-pill-ok' : ''}`}>
                      {TRUST_NAMES[displayTier]}
                    </span>
                    {rec.unappliedTier && <span className="gv-pill gv-pill-warn">{UNAPPLIED[rec.unappliedTier] ?? rec.unappliedTier}</span>}
                    {rec.grantedBy === 'signed-manifest' && <span className="gv-pill">signature checked</span>}
                  </div>
                  <div className="gv-row" style={{ gap: 6 }}>
                    {displayTier !== 'limited' && (
                      <button
                        type="button"
                        className="gv-btn"
                        disabled={!connected || busyKey !== null}
                        onClick={() => requestSetTrust(rec.pluginName, 'limited', rec.kind)}
                      >
                        Limited
                      </button>
                    )}
                    {displayTier !== 'trusted' && (
                      <button
                        type="button"
                        className="gv-btn gv-btn-warn"
                        disabled={!connected || busyKey !== null}
                        onClick={() => requestSetTrust(rec.pluginName, 'trusted', rec.kind)}
                      >
                        Trusted…
                      </button>
                    )}
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      data-trust-revoke={key}
                      disabled={!connected || busyKey !== null}
                      onClick={() => handleRevokeTrust(rec.pluginName, rec.kind)}
                    >
                      Take It Back…
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="gv-card">
        <strong>Install From a Catalog</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          A catalog is a list of plugins somebody offers at an address on the web.
        </div>
        <Field label="Address of the catalog">
          <input
            {...AS_TYPED}
            className="gv-input"
            aria-label="Address of the catalog"
            placeholder="https://example.com/index.json"
            value={catalogUrl}
            onChange={(e) => { setCatalogUrl(e.target.value); forgetCatalog(); }}
          />
        </Field>
        <Field label="Fingerprints of the keys you trust (optional)" help="Several with a comma between them.">
          <input
            {...AS_TYPED}
            className="gv-input"
            aria-label="Fingerprints of the keys you trust (optional)"
            value={catalogFingerprints}
            onChange={(e) => { setCatalogFingerprints(e.target.value); forgetCatalog(); }}
          />
        </Field>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <label className="gv-check-label" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={catalogRequireSigned}
              onChange={(e) => { setCatalogRequireSigned(e.target.checked); forgetCatalog(); }}
            />
            Only when it is signed
          </label>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            data-catalog-browse="true"
            disabled={!connected || browsingCatalog || !catalogUrl.trim()}
            onClick={() => void handleBrowseCatalog()}
          >
            {browsingCatalog ? 'Loading…' : 'Show What It Offers'}
          </button>
        </div>
        {catalogMeta && <div className="gv-muted" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{catalogMeta}</div>}
        {catalogBundles.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {catalogBundles.slice(0, catalogDrawn).map((entry) => (
              <div
                key={`${entry.kind}:${entry.id}:${entry.version}`}
                data-catalog-entry={entry.id}
                data-row={`catalog ${entry.kind}:${entry.id}`}
                className="gv-row-between"
                style={{ padding: 8, borderRadius: 6, border: '1px solid var(--line)', gap: 8, flexWrap: 'wrap' }}
              >
                <div>
                  <div className="gv-row" style={{ gap: 6 }}>
                    <strong>{entry.name}</strong>
                    <span className="gv-pill">{KIND_NAMES[entry.kind] ?? entry.kind}</span>
                    <span className="gv-pill">v{entry.version}</span>
                    {entry.capabilities?.highRisk && <span className="gv-pill gv-pill-warn">asks for full access</span>}
                  </div>
                  <div className="gv-muted" style={{ fontSize: 12 }}>{entry.description}</div>
                </div>
                {entry.allowedByPolicy === false ? (
                  <span className="gv-muted" style={{ fontSize: 12 }}>The managed policy of this computer does not allow it.</span>
                ) : (
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    data-catalog-install={entry.id}
                    disabled={!connected || busyKey !== null}
                    onClick={() =>
                      void handleInstallBundle({
                        location: entry.source.location,
                        sha256: entry.source.sha256,
                        sourceKind: entry.source.kind,
                        ref: entry.source.ref,
                        bundleId: entry.id,
                        manifestPubkeyFingerprint: entry.manifestPubkeyFingerprint,
                      })
                    }
                  >
                    <Download size={12} /> {busyKey === `install:${entry.source.location}` ? 'Installing…' : 'Install'}
                  </button>
                )}
              </div>
            ))}
            <LoadMore shown={catalogDrawn} hasMore={catalogDrawn < catalogBundles.length} onMore={() => setCatalogDrawn((n) => n + LIST_PAGE_ROWS)} />
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmAction?.title ?? ''}
        message={confirmAction?.message ?? ''}
        confirmLabel={confirmAction?.confirmLabel ?? 'Confirm'}
        danger
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          const pending = confirmAction;
          setConfirmAction(null);
          if (pending) void pending.run();
        }}
      />

      {!externalCallWithStepUp && (
        <StepUpVerificationModal
          open={internalStepUp.pendingPrompt !== null}
          prompt={internalStepUp.pendingPrompt}
          client={client}
          onCancel={internalStepUp.handleCancel}
          onVerified={internalStepUp.handleVerified}
        />
      )}
    </div>
  );
}
