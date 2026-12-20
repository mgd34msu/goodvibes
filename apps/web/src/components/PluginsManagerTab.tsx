import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, RefreshCw, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { ConfirmDialog, StepUpVerificationModal } from './Overlays.tsx';

export type PluginTrustTierValue = 'untrusted' | 'limited' | 'trusted';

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
  readonly logs?: readonly { readonly pluginId?: string; readonly level?: string; readonly message?: string; readonly at?: number }[] | undefined;
}

export interface InstalledBundleEntry {
  readonly id: string;
  readonly kind: string;
  readonly name?: string | undefined;
  readonly version: string;
  readonly sha256: string;
  readonly trustTier?: string | undefined;
  readonly quarantined?: boolean | undefined;
  readonly grantedCapabilities?: readonly string[] | undefined;
  readonly revokedCapabilities?: readonly string[] | undefined;
  readonly installDir?: string | undefined;
  readonly installedAt?: string | undefined;
}

export interface PluginTrustRecordEntry {
  readonly id: string;
  readonly kind?: string | undefined;
  readonly tier: PluginTrustTierValue;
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

  const [statusData, setStatusData] = useState<PluginStatusResponse | null>(null);
  const [bundles, setBundles] = useState<readonly InstalledBundleEntry[]>([]);
  const [trustRecords, setTrustRecords] = useState<readonly PluginTrustRecordEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Install bundle form
  const [installSource, setInstallSource] = useState('');
  const [installSha256, setInstallSha256] = useState('');
  const [installKind, setInstallKind] = useState('');
  const [installRef, setInstallRef] = useState('');

  // Signed catalog browse form
  const [catalogUrl, setCatalogUrl] = useState('');
  const [catalogRequireSigned, setCatalogRequireSigned] = useState(true);
  const [catalogFingerprints, setCatalogFingerprints] = useState('');
  const [catalogBundles, setCatalogBundles] = useState<readonly CatalogBundleEntry[]>([]);
  const [catalogMeta, setCatalogMeta] = useState<string | null>(null);
  const [browsingCatalog, setBrowsingCatalog] = useState(false);

  // Verify plugin form & results
  const [verifyPubkeyPem, setVerifyPubkeyPem] = useState('');
  const [verifyResults, setVerifyResults] = useState<Readonly<Record<string, PluginVerifyResult>>>({});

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
    setCatalogBundles([]);
    setCatalogMeta(null);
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
        reqClient.call<PluginStatusResponse>('plugins.status', { includeLogs: true }),
        reqClient.call<{ readonly bundles?: readonly InstalledBundleEntry[] | undefined }>('plugins.bundles.list', {}),
        reqClient.call<{
          readonly records?: readonly PluginTrustRecordEntry[] | undefined;
          readonly entries?: readonly PluginTrustRecordEntry[] | undefined;
          readonly trust?: readonly PluginTrustRecordEntry[] | undefined;
        }>('plugins.trust.list', {}),
      ]);
      if (!isCurrentHost(reqClient, reqHostGen)) return;

      if (statusRes.status === 'fulfilled' && statusRes.value && typeof statusRes.value === 'object') {
        setStatusData(statusRes.value);
      } else if (statusRes.status === 'rejected') {
        setError(errMsg(statusRes.reason));
      }

      if (bundlesRes.status === 'fulfilled' && Array.isArray(bundlesRes.value?.bundles)) {
        setBundles(bundlesRes.value.bundles);
      } else if (bundlesRes.status === 'fulfilled') {
        setBundles([]);
      }

      if (trustRes.status === 'fulfilled' && trustRes.value && typeof trustRes.value === 'object') {
        const list = trustRes.value.records ?? trustRes.value.entries ?? trustRes.value.trust ?? [];
        setTrustRecords(Array.isArray(list) ? list : []);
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
    readonly source: string;
    readonly sha256: string;
    readonly kind?: string | undefined;
    readonly ref?: string | undefined;
    readonly expectedPubkeyFingerprint?: string | undefined;
  }): Promise<void> => {
    const src = params.source.trim();
    const sha = params.sha256.trim().toLowerCase();
    if (!src || !sha) {
      onNotify('Bundle source and pinned SHA-256 digest are required.', 'error');
      return;
    }
    await runMutating(`install:${src}`, async (reqClient, reqHostGen) => {
      await invokeAdminRpc('plugins.bundles.install', {
        source: src,
        sha256: sha,
        ...(params.kind?.trim() ? { kind: params.kind.trim() } : {}),
        ...(params.ref?.trim() ? { ref: params.ref.trim() } : {}),
        ...(params.expectedPubkeyFingerprint?.trim()
          ? { expectedPubkeyFingerprint: params.expectedPubkeyFingerprint.trim() }
          : {}),
      });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      setInstallSource('');
      setInstallSha256('');
      setInstallKind('');
      setInstallRef('');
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
    await runMutating(`trust:${id}:${tier}`, async (reqClient, reqHostGen) => {
      const trimmedPem = verifyPubkeyPem.trim();
      await invokeAdminRpc('plugins.trust.set', {
        id,
        tier,
        ...(kind ? { kind } : {}),
        ...(tier === 'trusted' ? { confirm: true } : {}),
        ...(trimmedPem ? { pubkeyPem: trimmedPem } : {}),
      });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify(`Set trust for "${id}" to ${tier}`, 'success');
    });
  };

  const requestSetTrust = (id: string, tier: PluginTrustTierValue, kind?: string): void => {
    if (tier === 'trusted') {
      setConfirmAction({
        title: 'Elevate Plugin to Trusted Tier?',
        message: `Elevating "${id}" to "trusted" grants its declared high-risk capabilities (such as fs.write, network.outbound, and shell.exec) bound to its verified content digest. Continue?`,
        confirmLabel: 'Grant Trusted Tier',
        run: async () => {
          await executeSetTrust(id, 'trusted', kind);
        },
      });
      return;
    }
    void executeSetTrust(id, tier, kind);
  };

  const handleRevokeTrust = (id: string, kind?: string): void => {
    setConfirmAction({
      title: 'Revoke Plugin Trust?',
      message: `Revoke trust grant for "${id}"? It will be quarantined until re-approved.`,
      confirmLabel: 'Revoke Trust',
      run: async () => {
        await runMutating(`revoke:${id}`, async (reqClient, reqHostGen) => {
          await invokeAdminRpc('plugins.trust.revoke', { id, ...(kind ? { kind } : {}) });
          if (!isCurrentHost(reqClient, reqHostGen)) return;
          onNotify(`Revoked trust for "${id}"`, 'info');
        });
      },
    });
  };

  const handleVerifyPlugin = async (id: string): Promise<void> => {
    const reqClient = activeClientRef.current;
    const reqHostGen = hostGenRef.current;
    if (!reqClient || !connected) return;
    setBusyKey(`verify:${id}`);
    setError(null);
    try {
      const trimmedPem = verifyPubkeyPem.trim();
      const res = await reqClient.call<{
        readonly valid?: boolean | undefined;
        readonly ok?: boolean | undefined;
        readonly reason?: string | undefined;
        readonly signatureFingerprint?: string | undefined;
        readonly aggregateDigest?: string | undefined;
        readonly codeVerified?: boolean | undefined;
      }>('plugins.verify', {
        id,
        ...(trimmedPem ? { pubkeyPem: trimmedPem } : {}),
      });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      const valid = Boolean(res?.valid ?? res?.ok);
      setVerifyResults((prev) => ({
        ...prev,
        [id]: {
          id,
          valid,
          ...(res?.reason ? { reason: res.reason } : {}),
          ...(res?.signatureFingerprint ? { signatureFingerprint: res.signatureFingerprint } : {}),
          ...(res?.aggregateDigest ? { aggregateDigest: res.aggregateDigest } : {}),
          ...(res?.codeVerified !== undefined ? { codeVerified: res.codeVerified } : {}),
        },
      }));
      onNotify(
        valid ? `Verified "${id}" signature & code digests` : `Verification failed for "${id}": ${res?.reason ?? 'invalid'}`,
        valid ? 'success' : 'error',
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
    setBrowsingCatalog(true);
    setError(null);
    try {
      const fingerprints = catalogFingerprints
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await reqClient.call<{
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
        url: target,
        requireSigned: catalogRequireSigned,
        ...(fingerprints.length > 0 ? { trustedPublisherFingerprints: fingerprints } : {}),
      });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      const list = Array.isArray(res?.index?.bundles)
        ? res.index.bundles
        : Array.isArray(res?.bundles)
          ? res.bundles
          : [];
      setCatalogBundles(list);
      const idx = res?.index;
      setCatalogMeta(
        idx?.catalogId
          ? `v${idx.version ?? 2} · ${idx.catalogId} · seq #${idx.sequence ?? 0}${idx.publisherKeyFingerprint ? ` · key ${idx.publisherKeyFingerprint.slice(0, 12)}` : ''}`
          : `${list.length} bundle(s)`,
      );
      onNotify(`Loaded ${list.length} catalog bundle(s)`, 'info');
    } catch (err) {
      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        setBrowsingCatalog(false);
      }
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
              return (
                <div
                  key={`${p.kind ?? 'plugin'}:${p.id}`}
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
                        data-plugin-verify={p.id}
                        disabled={!connected || busyKey !== null}
                        onClick={() => void handleVerifyPlugin(p.id)}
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
                  {verification && (
                    <div
                      data-plugin-verify-result={p.id}
                      className={verification.valid ? 'gv-pill gv-pill-ok' : 'gv-banner-warn'}
                      style={{ fontSize: 11 }}
                    >
                      {verification.valid ? (
                        <span className="gv-row" style={{ gap: 4 }}>
                          <CheckCircle2 size={12} />
                          Verified{verification.signatureFingerprint ? ` (${verification.signatureFingerprint.slice(0, 12)})` : ''}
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
              source: installSource,
              sha256: installSha256,
              kind: installKind || undefined,
              ref: installRef || undefined,
            });
          }}
        >
          <strong style={{ fontSize: 12 }}>Install Pinned Bundle</strong>
          <div className="gv-row-wrap" style={{ gap: 6 }}>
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
          onChange={(e) => setVerifyPubkeyPem(e.target.value)}
        />
        {trustRecords.length === 0 ? (
          <div className="gv-muted" style={{ fontSize: 12 }}>No explicit trust grants recorded.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {trustRecords.map((rec) => (
              <div
                key={`${rec.kind ?? 'plugin'}:${rec.id}`}
                data-trust-row={rec.id}
                className="gv-row-between"
                style={{ padding: 6, borderRadius: 6, border: '1px solid var(--line)', gap: 8, flexWrap: 'wrap' }}
              >
                <div className="gv-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <strong>{rec.id}</strong>
                  <span className={`gv-pill ${rec.tier === 'trusted' ? 'gv-pill-warn' : rec.tier === 'limited' ? 'gv-pill-ok' : ''}`}>
                    {rec.tier}
                  </span>
                  {rec.grantedBy && <span className="gv-pill">{rec.grantedBy}</span>}
                  {rec.contentDigest && <span className="gv-muted" style={{ fontSize: 11 }}>{rec.contentDigest.slice(0, 19)}</span>}
                </div>
                <div className="gv-row" style={{ gap: 6 }}>
                  {rec.tier !== 'limited' && (
                    <button
                      type="button"
                      className="gv-btn"
                      disabled={!connected || busyKey !== null}
                      onClick={() => requestSetTrust(rec.id, 'limited', rec.kind)}
                    >
                      Limited
                    </button>
                  )}
                  {rec.tier !== 'trusted' && (
                    <button
                      type="button"
                      className="gv-btn gv-btn-warn"
                      disabled={!connected || busyKey !== null}
                      onClick={() => requestSetTrust(rec.id, 'trusted', rec.kind)}
                    >
                      Trusted
                    </button>
                  )}
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    data-trust-revoke={rec.id}
                    disabled={!connected || busyKey !== null}
                    onClick={() => handleRevokeTrust(rec.id, rec.kind)}
                  >
                    Revoke
                  </button>
                </div>
              </div>
            ))}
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
            onChange={(e) => setCatalogUrl(e.target.value)}
          />
          <input
            className="gv-input"
            aria-label="Trusted publisher key fingerprints"
            placeholder="Trusted publisher fingerprints (comma-separated, optional)"
            style={{ flex: 1, minWidth: 160 }}
            value={catalogFingerprints}
            onChange={(e) => setCatalogFingerprints(e.target.value)}
          />
          <label className="gv-check-label" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={catalogRequireSigned}
              onChange={(e) => setCatalogRequireSigned(e.target.checked)}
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
                      source: entry.source.location,
                      sha256: entry.source.sha256,
                      kind: entry.kind,
                      ref: entry.source.ref,
                      expectedPubkeyFingerprint: entry.manifestPubkeyFingerprint,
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
