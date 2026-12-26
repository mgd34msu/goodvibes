import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, RefreshCw, ScrollText, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { emptied } from '../lib/typed-text.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';
import { PluginLogView } from './PluginLogView.tsx';

export type PluginTrustTierValue = 'untrusted' | 'limited' | 'trusted';
export type BundleSourceKind = 'file' | 'url' | 'git';
export type BundleKindValue = 'plugin' | 'skill' | 'hook-pack' | 'policy-pack';

const VALID_BUNDLE_KINDS: ReadonlySet<string> = new Set<BundleKindValue>([
  'plugin',
  'skill',
  'hook-pack',
  'policy-pack',
]);

const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

export interface PluginRuntimeStatusEntry {
  readonly id: string;
  readonly name?: string | undefined;
  readonly displayName?: string | undefined;
  readonly kind?: string | undefined;
  readonly version?: string | undefined;
  readonly trustTier?: string | undefined;
  readonly state?: string | undefined;
  readonly reason?: string | undefined;
  readonly tools?: readonly string[] | undefined;
  readonly commands?: readonly string[] | undefined;
  readonly panels?: readonly string[] | undefined;
  readonly hooks?: readonly string[] | undefined;
}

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
  readonly quarantined?: boolean | undefined;
  readonly grantedCapabilities?: readonly string[] | undefined;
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
): BundleSourceKind {
  const normalized = (explicitSourceKind ?? '').trim().toLowerCase();
  if (normalized === 'file' || normalized === 'local-path') return 'file';
  if (normalized === 'url' || normalized === 'https-archive') return 'url';
  if (normalized === 'git' || normalized === 'git-repo') return 'git';
  if (ref && ref.trim().length > 0) return 'git';
  if (/^https?:\/\//i.test(location.trim())) return 'url';
  return 'file';
}

export function buildBundleInstallPayload(params: {
  readonly location: string;
  readonly sha256: string;
  readonly sourceKind?: string | undefined;
  readonly ref?: string | undefined;
  readonly bundleId?: string | undefined;
  readonly catalogIndex?: unknown;
  readonly trustedPublisherFingerprints?: readonly string[] | undefined;
  readonly publicKeyPem?: string | undefined;
  readonly requireManifestSignature?: boolean | undefined;
}): Record<string, unknown> {
  const location = params.location.trim();
  const sha256 = params.sha256.trim().toLowerCase();
  const ref = params.ref?.trim();
  const sourceKind = inferBundleSourceKind(location, params.sourceKind, ref);
  const bundleId = params.bundleId?.trim();
  const publicKeyPem = params.publicKeyPem?.trim();
  const fingerprints = (params.trustedPublisherFingerprints ?? [])
    .map((fp) => fp.trim())
    .filter((fp) => fp.length > 0);

  return {
    source: {
      kind: sourceKind,
      location,
      sha256,
      ...(ref ? { ref } : {}),
    },
    ...(bundleId ? { bundleId } : {}),
    ...(params.catalogIndex !== undefined ? { catalogIndex: params.catalogIndex } : {}),
    ...(params.catalogIndex !== undefined && fingerprints.length > 0
      ? { trustedPublisherFingerprints: fingerprints }
      : {}),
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
  const invokeAdminRpcRef = useRef(invokeAdminRpc);
  invokeAdminRpcRef.current = invokeAdminRpc;

  const [statusData, setStatusData] = useState<PluginStatusResponse | null>(null);
  const [bundles, setBundles] = useState<readonly InstalledBundleEntry[]>([]);
  const [trustRecords, setTrustRecords] = useState<readonly PluginTrustRecordEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Install bundle form
  const [installSourceKind, setInstallSourceKind] = useState<'auto' | BundleSourceKind>('auto');
  const [installSource, setInstallSource] = useState('');
  const [installSha256, setInstallSha256] = useState('');
  const [installRef, setInstallRef] = useState('');

  // Signed catalog browse form
  const [catalogUrl, setCatalogUrl] = useState('');
  const [catalogRequireSigned, setCatalogRequireSigned] = useState(true);
  const [catalogFingerprints, setCatalogFingerprints] = useState('');
  const [catalogBundles, setCatalogBundles] = useState<readonly CatalogBundleEntry[]>([]);
  const [catalogRawIndex, setCatalogRawIndex] = useState<unknown>(undefined);
  const [catalogBrowseFingerprints, setCatalogBrowseFingerprints] = useState<readonly string[]>([]);
  const [catalogMeta, setCatalogMeta] = useState<string | null>(null);
  const [browsingCatalog, setBrowsingCatalog] = useState(false);
  const catalogAsked = useRef(0);
  /** With another address or another check, what the one before gave is no longer shown. */
  const forgetCatalog = (): void => {
    catalogAsked.current += 1;
    setCatalogBundles([]);
    setCatalogRawIndex(undefined);
    setCatalogBrowseFingerprints([]);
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

  const mountedRef = useRef(true);
  const hostGenRef = useRef(0);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;

  const isCurrentHost = (reqClient: GoodVibesClient, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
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
  }, [client]);

  const notifyRpcErr = useCallback((err: unknown): void => {
    if (!isStepUpCancelledError(err)) {
      const msg = errMsg(err);
      setError(msg);
      onNotify(msg, 'error');
    }
  }, [onNotify]);

  const refreshAll = useCallback(async (): Promise<void> => {
    const reqClient = activeClientRef.current;
    const reqHostGen = hostGenRef.current;
    if (!reqClient || !connected) return;
    setLoading(true);
    setError(null);
    try {
      const [statusRes, bundlesRes, trustRes] = await Promise.allSettled([
        invokeAdminRpcRef.current<PluginStatusResponse>('plugins.status', {}),
        invokeAdminRpcRef.current<{ readonly bundles?: readonly InstalledBundleEntry[] | undefined }>('plugins.bundles.list', {}),
        invokeAdminRpcRef.current<{
          readonly records?: readonly PluginTrustRecordEntry[] | undefined;
        }>('plugins.trust.list', {}),
      ]);
      if (!isCurrentHost(reqClient, reqHostGen)) return;

      if (statusRes.status === 'fulfilled' && statusRes.value && typeof statusRes.value === 'object') {
        setStatusData(statusRes.value);
      } else if (statusRes.status === 'rejected' && !isStepUpCancelledError(statusRes.reason)) {
        setError(errMsg(statusRes.reason));
      }

      if (bundlesRes.status === 'fulfilled' && Array.isArray(bundlesRes.value?.bundles)) {
        setBundles(bundlesRes.value.bundles);
      } else if (bundlesRes.status === 'fulfilled') {
        setBundles([]);
      }

      if (trustRes.status === 'fulfilled' && trustRes.value && typeof trustRes.value === 'object') {
        const list = trustRes.value.records ?? [];
        const normalized = Array.isArray(list)
          ? list
              .map((entry) => normalizePluginTrustRecord(entry))
              .filter((entry): entry is PluginTrustRecordEntry => entry !== null)
          : [];
        setTrustRecords(normalized);
      }
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setLoading(false);
      }
    }
  }, [connected]);

  useEffect(() => {
    if (!client || !connected) return undefined;
    void refreshAll();
    const unsub = typeof client.subscribeEvents === 'function'
      ? client.subscribeEvents((env) => {
          const rawEv = (env as { event?: Record<string, unknown> })?.event;
          if (rawEv && rawEv['type'] === 'plugin.changed') {
            void refreshAll();
          }
        })
      : undefined;
    return () => {
      unsub?.();
    };
  }, [client, connected, refreshAll]);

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
        await refreshAll();
      }
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setBusyKey(null);
      }
    }
  };

  const handleReload = (): void => {
    void runMutating('reload', async (reqClient, reqHostGen) => {
      const res = await invokeAdminRpc<{ readonly activeVmCount?: number | undefined; readonly plugins?: readonly unknown[] | undefined }>('plugins.reload', {});
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      const vmCount = typeof res?.activeVmCount === 'number' ? res.activeVmCount : 0;
      const count = Array.isArray(res?.plugins) ? res.plugins.length : 0;
      onNotify(`Reloaded plugins (${count} loaded, ${vmCount} active VMs)`, 'success');
    });
  };

  const handleUnload = (pluginId?: string): void => {
    const label = pluginId ? `Unload plugin "${pluginId}"?` : 'Unload all sandboxed plugins?';
    setConfirmAction({
      title: pluginId ? 'Unload Sandboxed Plugin?' : 'Unload All Plugins?',
      message: `${label} Active QuickJS VMs and bridged surfaces will be released immediately.`,
      confirmLabel: pluginId ? 'Unload Plugin' : 'Unload All',
      run: async () => {
        await runMutating(pluginId ? `unload:${pluginId}` : 'unload:all', async (reqClient, reqHostGen) => {
          await invokeAdminRpc('plugins.unload', pluginId ? { id: pluginId } : {});
          if (!isCurrentHost(reqClient, reqHostGen)) return;
          onNotify(pluginId ? `Unloaded plugin "${pluginId}"` : 'Unloaded all plugins', 'info');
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
    readonly catalogIndex?: unknown;
    readonly trustedPublisherFingerprints?: readonly string[] | undefined;
  }): Promise<void> => {
    const location = params.location.trim();
    const sha = params.sha256.trim().toLowerCase();
    if (!location || !sha) {
      onNotify('Bundle source and pinned SHA-256 digest are required.', 'error');
      return;
    }
    if (!SHA256_HEX_RE.test(sha)) {
      onNotify('Pinned SHA-256 digest must be a 64-character hex string.', 'error');
      return;
    }
    await runMutating(`install:${location}`, async (reqClient, reqHostGen) => {
      const trimmedPem = verifyPubkeyPem.trim();
      const payload = buildBundleInstallPayload({
        location,
        sha256: sha,
        sourceKind: params.sourceKind,
        ref: params.ref,
        bundleId: params.bundleId,
        catalogIndex: params.catalogIndex,
        trustedPublisherFingerprints: params.trustedPublisherFingerprints,
        ...(trimmedPem ? { publicKeyPem: trimmedPem } : {}),
      });
      await invokeAdminRpc('plugins.bundles.install', payload);
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      // One of the catalog leaves the form as it is.
      if (params.location === installSource) {
        setInstallSource(emptied(installSource));
        setInstallSha256(emptied(installSha256));
        setInstallRef(emptied(installRef));
      }
      onNotify('Installed bundle at quarantined untrusted tier — grant trust explicitly before activating.', 'success');
    });
  };

  const handleUninstallBundle = (bundle: InstalledBundleEntry): void => {
    setConfirmAction({
      title: 'Uninstall Capability Bundle?',
      message: `Remove bundle "${bundle.id}" (${bundle.kind}) and revoke its trust record?`,
      confirmLabel: 'Uninstall',
      run: async () => {
        await runMutating(`uninstall:${bundle.kind}:${bundle.id}`, async (reqClient, reqHostGen) => {
          await invokeAdminRpc('plugins.bundles.uninstall', { id: bundle.id, kind: bundle.kind });
          if (!isCurrentHost(reqClient, reqHostGen)) return;
          onNotify(`Uninstalled bundle "${bundle.id}"`, 'info');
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
    await runMutating(`trust:${cleanId}:${tier}`, async (reqClient, reqHostGen) => {
      const trimmedPem = verifyPubkeyPem.trim();
      const res = await invokeAdminRpc<{
        readonly plugins?: ReadonlyArray<{
          readonly id?: string;
          readonly state?: string;
          readonly reason?: string;
        }>;
      }>('plugins.trust.set', {
        id: cleanId,
        tier,
        ...(validKind ? { kind: validKind } : {}),
        ...(tier === 'trusted' ? { confirmed: true } : {}),
        ...(trimmedPem ? { publicKeyPem: trimmedPem } : {}),
      });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      const updated = Array.isArray(res?.plugins)
        ? res.plugins.find((entry) => entry?.id === cleanId)
        : undefined;
      if (updated?.state === 'quarantined') {
        onNotify(
          `Trust saved for "${cleanId}", but plugin remains quarantined (${updated.reason ?? 'quarantined'}).`,
          'error',
        );
        return;
      }
      onNotify(
        tier === 'trusted' && !trimmedPem
          ? `Granted operator-confirmed unsigned "trusted" tier to "${cleanId}" (bound to current SHA-256 digest)`
          : `Set trust for "${cleanId}" to ${tier}`,
        'success',
      );
    });
  };

  const requestSetTrust = (id: string, tier: PluginTrustTierValue, kind?: string): void => {
    const cleanId = id.trim();
    if (!cleanId) return;
    if (tier === 'trusted') {
      const hasPubkey = verifyPubkeyPem.trim().length > 0;
      setConfirmAction({
        title: 'Elevate Plugin to Trusted Tier?',
        message: hasPubkey
          ? `Elevating "${cleanId}" to "trusted" will verify its Ed25519 signature against the provided public key and grant its declared high-risk capabilities (such as fs.write, network.outbound, and shell.exec) bound to its verified content digest. Continue?`
          : `No Ed25519 public key is set — confirming will grant operator-confirmed unsigned "trusted" tier to "${cleanId}" (enabling its declared high-risk capabilities such as fs.write, network.outbound, and shell.exec), bound to its current SHA-256 content digest (any file change will automatically revoke trust). To verify a publisher signature instead, paste the Ed25519 public key PEM above first. Continue?`,
        confirmLabel: 'Grant Trusted Tier',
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
      title: 'Revoke Plugin Trust?',
      message: `Revoke trust grant for "${cleanId}"? It will be quarantined until re-approved.`,
      confirmLabel: 'Revoke Trust',
      run: async () => {
        await runMutating(`revoke:${cleanId}`, async (reqClient, reqHostGen) => {
          await invokeAdminRpc('plugins.trust.revoke', {
            id: cleanId,
            ...(validKind ? { kind: validKind } : {}),
          });
          if (!isCurrentHost(reqClient, reqHostGen)) return;
          onNotify(`Revoked trust for "${cleanId}"`, 'info');
        });
      },
    });
  };

  const handleVerifyPlugin = async (id: string, kind?: string): Promise<void> => {
    const reqClient = activeClientRef.current;
    const reqHostGen = hostGenRef.current;
    if (!reqClient || !connected) return;
    const validKind = kind && VALID_BUNDLE_KINDS.has(kind) ? kind : undefined;
    setBusyKey(`verify:${id}`);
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
        [id]: parsed,
      }));
      onNotify(
        parsed.valid
          ? `Verified "${id}" signature & code digests`
          : `Verification failed for "${id}": ${parsed.reason ?? 'invalid'}`,
        parsed.valid ? 'success' : 'error',
      );
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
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
      const res = await invokeAdminRpc<{
        readonly signed?: boolean | undefined;
        readonly index?: {
          readonly version?: number | undefined;
          readonly catalogId?: string | undefined;
          readonly sequence?: number | undefined;
          readonly expiresAt?: string | undefined;
          readonly publisherKeyFingerprint?: string | undefined;
          readonly bundles?: readonly CatalogBundleEntry[] | undefined;
        } | undefined;
        readonly bundles?: readonly CatalogBundleEntry[] | undefined;
      }>('plugins.catalog.browse', {
        ...(isHttp ? { url: target } : { path: target }),
        requireSigned: catalogRequireSigned,
        ...(fingerprints.length > 0 ? { trustedPublisherFingerprints: fingerprints } : {}),
      });
      if (!isWanted()) return;
      const list = Array.isArray(res?.index?.bundles)
        ? res.index.bundles
        : Array.isArray(res?.bundles)
          ? res.bundles
          : [];
      setCatalogBundles(list);
      const idx = res?.index;
      // Daemon enforces signed v2 verification whenever catalogIndex is supplied to plugins.bundles.install
      setCatalogRawIndex(idx && (idx.version === 2 || res?.signed === true) ? idx : undefined);
      setCatalogBrowseFingerprints(fingerprints);
      setCatalogMeta(
        idx?.catalogId
          ? `v${idx.version ?? 2} · ${idx.catalogId} · seq #${idx.sequence ?? 0}${idx.publisherKeyFingerprint ? ` · key ${idx.publisherKeyFingerprint.slice(0, 12)}` : ''}`
          : `${list.length} bundle(s)`,
      );
      onNotify(`Loaded ${list.length} catalog bundle(s)`, 'info');
    } catch (err) {
      if (isWanted()) notifyRpcErr(err);
    } finally {
      if (isWanted()) setBrowsingCatalog(false);
    }
  };

  const plugins = statusData?.plugins ?? [];

  return (
    <div className="gv-dest-stack" data-plugins-manager-tab="true">
      <div className="gv-card">
        <div className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div>
            <strong>Plugin Runtime Status</strong>
            <div className="gv-muted" style={{ fontSize: 12 }}>
              Active QuickJS VMs: <strong>{statusData?.activeVmCount ?? 0}</strong>
              {' · '}
              Third-party plugins: <strong>{statusData?.allowThirdPartyPlugins === false ? 'disabled' : 'enabled'}</strong>
            </div>
          </div>
          <div className="gv-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="gv-btn"
              disabled={!connected || loading}
              onClick={() => void refreshAll()}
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
              {busyKey === 'reload' ? 'Reloading…' : 'Reload Plugins'}
            </button>
            <button
              type="button"
              className="gv-btn gv-btn-danger"
              data-plugins-unload-all="true"
              disabled={!connected || busyKey !== null}
              onClick={() => handleUnload()}
            >
              Unload All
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
        <strong>Loaded Plugins ({plugins.length})</strong>
        {plugins.length === 0 ? (
          <div className="gv-muted" style={{ fontSize: 12 }}>No plugins loaded on this daemon.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {plugins.map((p) => {
              const verification = verifyResults[p.id];
              const key = `${p.kind ?? 'plugin'}:${p.id}`;
              const isLogOpen = openLogs.has(key);
              return (
                <div
                  key={key}
                  data-plugin-status-row={p.id}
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
                      {p.version && <span className="gv-pill">v{p.version}</span>}
                      <span className={`gv-pill ${p.state === 'active' ? 'gv-pill-ok' : 'gv-pill-warn'}`}>
                        {p.state ?? 'unknown'}
                      </span>
                      <span className="gv-pill">tier: {p.trustTier ?? 'untrusted'}</span>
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
                        data-plugin-verify={p.id}
                        disabled={!connected || busyKey !== null}
                        onClick={() => void handleVerifyPlugin(p.id, p.kind)}
                      >
                        <ShieldCheck size={12} /> Verify
                      </button>
                      <button
                        type="button"
                        className="gv-btn gv-btn-danger"
                        data-plugin-unload={p.id}
                        disabled={!connected || busyKey !== null}
                        onClick={() => handleUnload(p.id)}
                      >
                        Unload
                      </button>
                    </div>
                  </div>
                  {p.reason && <div className="gv-muted" style={{ fontSize: 12 }}>{p.reason}</div>}
                  {isLogOpen && client && (
                    <PluginLogView client={client} call={invokeAdminRpc} pluginId={p.id} name={p.displayName || p.name || p.id} />
                  )}
                  {verification && (
                    <div
                      data-plugin-verify-result={p.id}
                      className={verification.valid ? 'gv-pill gv-pill-ok' : 'gv-banner-warn'}
                      style={{ fontSize: 11 }}
                    >
                      {verification.valid ? (
                        <span className="gv-row" style={{ gap: 4 }}>
                          <CheckCircle2 size={12} />
                          Verified
                          {verification.signatureFingerprint ? ` (sig:${verification.signatureFingerprint.slice(0, 12)})` : ''}
                          {verification.aggregateDigest ? ` · digest:${verification.aggregateDigest.slice(0, 12)}` : ''}
                          {verification.effectiveTier ? ` · tier:${verification.effectiveTier}` : ''}
                        </span>
                      ) : (
                        <span>Verification failed: {verification.reason ?? 'invalid signature'}</span>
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
        <strong>Installed Bundles ({bundles.length})</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          Bundles always install at quarantined <code>untrusted</code> tier until explicitly approved.
        </div>
        {bundles.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {bundles.map((b) => (
              <div
                key={`${b.kind}:${b.id}`}
                data-bundle-row={`${b.kind}:${b.id}`}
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
                    <span className="gv-pill">{b.kind}</span>
                    <span className="gv-pill">v{b.version}</span>
                    <span className="gv-pill">sha256:{b.sha256.slice(0, 12)}</span>
                    {b.quarantined && <span className="gv-pill gv-pill-warn">quarantined</span>}
                  </div>
                  <div className="gv-row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="gv-btn"
                      data-trust-grant-limited={`${b.kind}:${b.id}`}
                      disabled={!connected || busyKey !== null}
                      onClick={() => requestSetTrust(b.id, 'limited', b.kind)}
                    >
                      Set Limited
                    </button>
                    <button
                      type="button"
                      className="gv-btn gv-btn-warn"
                      data-trust-grant-trusted={`${b.kind}:${b.id}`}
                      disabled={!connected || busyKey !== null}
                      onClick={() => requestSetTrust(b.id, 'trusted', b.kind)}
                    >
                      <ShieldAlert size={12} /> Set Trusted
                    </button>
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      data-bundle-uninstall={`${b.kind}:${b.id}`}
                      disabled={!connected || busyKey !== null}
                      onClick={() => handleUninstallBundle(b)}
                    >
                      <Trash2 size={12} /> Uninstall
                    </button>
                  </div>
                </div>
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
          <strong style={{ fontSize: 12 }}>Install Pinned Bundle</strong>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
            <select
              className="gv-select"
              aria-label="Bundle source kind"
              value={installSourceKind}
              onChange={(e) => setInstallSourceKind(e.target.value as 'auto' | BundleSourceKind)}
            >
              <option value="auto">Auto source</option>
              <option value="url">HTTPS archive</option>
              <option value="file">Local file</option>
              <option value="git">Git repo</option>
            </select>
            <input
              className="gv-input"
              aria-label="Bundle source URL or archive path"
              placeholder="https://... or /path/to/bundle.tar"
              style={{ flex: 2, minWidth: 180 }}
              value={installSource}
              onChange={(e) => setInstallSource(e.target.value)}
            />
            <input
              className="gv-input"
              aria-label="Pinned SHA-256 hex digest"
              placeholder="64-hex SHA-256 digest"
              style={{ flex: 2, minWidth: 180 }}
              value={installSha256}
              onChange={(e) => setInstallSha256(e.target.value)}
            />
            <input
              className="gv-input"
              aria-label="Optional git ref"
              placeholder="ref (optional)"
              style={{ width: 110 }}
              value={installRef}
              onChange={(e) => setInstallRef(e.target.value)}
            />
            <button
              type="submit"
              className="gv-btn gv-btn-accent"
              disabled={!connected || busyKey !== null || !installSource.trim() || !installSha256.trim()}
            >
              <Download size={12} /> Install
            </button>
          </div>
        </form>
      </div>

      <div className="gv-card">
        <strong>Trust Store ({trustRecords.length})</strong>
        <div className="gv-muted" style={{ fontSize: 12 }}>
          Content-bound trust tiers. Optional Ed25519 public key PEM is passed to verify/trusted-grant requests.
        </div>
        <textarea
          className="gv-input"
          aria-label="Optional Ed25519 public key PEM for verification"
          placeholder="Optional Ed25519 PUBLIC KEY PEM for plugins.verify / signed trusted grant"
          rows={2}
          style={{ width: '100%', fontFamily: 'monospace', fontSize: 11 }}
          value={verifyPubkeyPem}
          onChange={(e) => {
            // What was found holds for the key it was checked with.
            setVerifyPubkeyPem(e.target.value);
            setVerifyResults({});
          }}
        />
        {trustRecords.length === 0 ? (
          <div className="gv-muted" style={{ fontSize: 12 }}>No explicit trust grants recorded.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {trustRecords.map((rec) => {
              const displayTier = rec.effectiveTier ?? rec.tier;
              return (
                <div
                  key={`${rec.kind ?? 'plugin'}:${rec.pluginName}`}
                  data-trust-row={rec.pluginName}
                  className="gv-row-between"
                  style={{ padding: 6, borderRadius: 6, border: '1px solid var(--line)', gap: 8, flexWrap: 'wrap' }}
                >
                  <div className="gv-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <strong>{rec.pluginName}</strong>
                    {rec.kind && <span className="gv-pill">{rec.kind}</span>}
                    <span className={`gv-pill ${displayTier === 'trusted' ? 'gv-pill-warn' : displayTier === 'limited' ? 'gv-pill-ok' : ''}`}>
                      {displayTier}
                    </span>
                    {rec.unappliedTier && <span className="gv-pill gv-pill-warn">{rec.unappliedTier}</span>}
                    {rec.grantedBy && <span className="gv-pill">{rec.grantedBy}</span>}
                    {rec.contentDigest && <span className="gv-muted" style={{ fontSize: 11 }}>{rec.contentDigest.slice(0, 19)}</span>}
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
                        Trusted
                      </button>
                    )}
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      data-trust-revoke={rec.pluginName}
                      disabled={!connected || busyKey !== null}
                      onClick={() => handleRevokeTrust(rec.pluginName, rec.kind)}
                    >
                      Revoke
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="gv-card">
        <strong>Signed Marketplace Catalog</strong>
        <div className="gv-row-wrap" style={{ gap: 6 }}>
          <input
            className="gv-input"
            aria-label="Catalog index URL"
            placeholder="https://catalog.example.com/index.v2.json"
            style={{ flex: 2, minWidth: 200 }}
            value={catalogUrl}
            onChange={(e) => { setCatalogUrl(e.target.value); forgetCatalog(); }}
          />
          <input
            className="gv-input"
            aria-label="Trusted publisher key fingerprints"
            placeholder="Trusted publisher fingerprints (comma-separated, optional)"
            style={{ flex: 1, minWidth: 160 }}
            value={catalogFingerprints}
            onChange={(e) => { setCatalogFingerprints(e.target.value); forgetCatalog(); }}
          />
          <label className="gv-check-label" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={catalogRequireSigned}
              onChange={(e) => { setCatalogRequireSigned(e.target.checked); forgetCatalog(); }}
            />
            Require signed v2
          </label>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            data-catalog-browse="true"
            disabled={!connected || browsingCatalog || !catalogUrl.trim()}
            onClick={() => void handleBrowseCatalog()}
          >
            {browsingCatalog ? 'Browsing…' : 'Browse Catalog'}
          </button>
        </div>
        {catalogMeta && <div className="gv-pill">{catalogMeta}</div>}
        {catalogBundles.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {catalogBundles.map((entry) => (
              <div
                key={`${entry.kind}:${entry.id}:${entry.version}`}
                data-catalog-entry={entry.id}
                className="gv-row-between"
                style={{ padding: 8, borderRadius: 6, border: '1px solid var(--line)', gap: 8, flexWrap: 'wrap' }}
              >
                <div>
                  <div className="gv-row" style={{ gap: 6 }}>
                    <strong>{entry.name}</strong>
                    <span className="gv-pill">{entry.kind}</span>
                    <span className="gv-pill">v{entry.version}</span>
                    {entry.capabilities?.highRisk && <span className="gv-pill gv-pill-warn">high-risk</span>}
                  </div>
                  <div className="gv-muted" style={{ fontSize: 12 }}>{entry.description}</div>
                </div>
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
                      catalogIndex: catalogRawIndex,
                      trustedPublisherFingerprints: catalogBrowseFingerprints,
                    })
                  }
                >
                  <Download size={12} /> Install
                </button>
              </div>
            ))}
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
