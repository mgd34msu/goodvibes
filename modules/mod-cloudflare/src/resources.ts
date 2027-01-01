import { assertSafeServiceBaseUrlResolved, type DnsLookupFn } from '@goodvibes/sandbox';
import {
  ACCESS_APP_NAME,
  ACCESS_OPERATORS_POLICY_NAME,
  ACCESS_SERVICE_TOKEN_NAME,
  ACCESS_SERVICE_TOKEN_POLICY_NAME,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  DNS_RECORD_COMMENT,
  GOODVIBES_POLICY_NAMES,
  TUNNEL_TARGET,
} from './constants.ts';
import {
  CloudflareAccessManager,
  restoreAccessApplicationState,
  signInIsForAnother,
  validateAccessPolicyInput,
  type CloudflareAccessPoliciesBefore,
} from './access-client.ts';
import { type BegunThings, cameUpSince, noting } from './pending-resources.ts';
import { withCatchAllRule, withTunnelIngressRule, type CloudflareApiClient } from './client.ts';
import { assertValidHostname, cleanString, hostnameBelongsToZone, isPlaceholderHostname, normalizeHostname, shownHostname } from './hostnames.ts';
import { changeNoted, foundNextTime, freeKeyName, makeKey, makeOnce, mayBeDone, onlyNew } from './idempotent-create.ts';
import { assertAllowedCloudflareSecretRef, extractVaultSecretKey, formatVaultSecretRef } from './token-resolvers.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareAccessAppRecord,
  type CloudflareAccessCredentials,
  type CloudflareAccessPolicyInput,
  type CloudflareAccessServiceTokenRecord,
  type CloudflareDnsRecord,
  type CloudflareKvNamespaceRecord,
  type CloudflareOtherSettings,
  type CloudflareProvisionStep,
  type CloudflareQueueRecord,
  type CloudflareR2BucketRecord,
  type CloudflareSecretStorePort,
  type CloudflareSecretsStoreRecord,
  type CloudflareTunnelConfig,
  type CloudflareTunnelIngressRule,
  type CloudflareTunnelRecord,
  type CloudflareZoneRecord,
} from './types.ts';

export interface VaultSecretRollbackEntry {
  readonly key: string;
  readonly previousValue: string | undefined;
}

export interface UpdatedDnsRollbackEntry {
  readonly zoneId: string;
  readonly recordId: string;
  readonly name: string;
  readonly previousContent: string;
  readonly previousProxied: boolean;
  readonly previousTtl?: number | undefined;
  readonly previousComment?: string | undefined;
}

export interface UpdatedTunnelConfigRollbackEntry {
  readonly accountId: string;
  readonly tunnelId: string;
  readonly hostname: string;
  readonly previousIngress: readonly CloudflareTunnelIngressRule[];
  readonly previousWarpRouting?: { readonly enabled: boolean } | undefined;
  readonly previousOtherSettings?: CloudflareOtherSettings | undefined;
}

/** The configuration a changed tunnel had before, to be put back. */
export function previousTunnelConfig(entry: UpdatedTunnelConfigRollbackEntry): CloudflareTunnelConfig {
  return {
    ingress: withCatchAllRule(entry.previousIngress),
    ...(entry.previousWarpRouting ? { warpRouting: entry.previousWarpRouting } : {}),
    ...(entry.previousOtherSettings ? { otherSettings: entry.previousOtherSettings } : {}),
  };
}

/** The rule GoodVibes makes for a hostname. One with a path on the same hostname is the user's own. */
export function isOwnIngressRule(rule: CloudflareTunnelIngressRule, hostnames: ReadonlySet<string>): boolean {
  return !rule.path && hostnames.has(normalizeHostname(rule.hostname));
}

export interface UpdatedAccessAppRollbackEntry {
  readonly accountId: string;
  readonly appId: string;
  readonly previousApp: CloudflareAccessAppRecord;
  readonly previousPolicies: CloudflareAccessPoliciesBefore;
  readonly appMutated?: boolean | undefined;
}

export interface ProvisionRollbackTracker {
  /** Missing where nothing is saved. */
  readonly begun?: BegunThings | undefined;
  createdTunnel?: { readonly accountId: string; readonly tunnelId: string; readonly name: string } | undefined;
  readonly createdDnsRecords: Array<{ readonly zoneId: string; readonly recordId: string; readonly name: string }>;
  readonly updatedDnsRecords: UpdatedDnsRollbackEntry[];
  readonly adoptedDnsRecords: Array<{ readonly zoneId: string; readonly recordId: string; readonly name: string }>;
  readonly updatedTunnelConfigs: UpdatedTunnelConfigRollbackEntry[];
  createdAccessApp?: { readonly accountId: string; readonly appId: string; readonly hostname?: string | undefined } | undefined;
  readonly updatedAccessApps: UpdatedAccessAppRollbackEntry[];
  createdAccessServiceToken?: { readonly accountId: string; readonly tokenId: string; readonly name: string } | undefined;
  readonly createdQueues: Array<{ readonly accountId: string; readonly queueId: string; readonly queueName: string }>;
  readonly createdKvNamespaces: Array<{ readonly accountId: string; readonly namespaceId: string; readonly title: string }>;
  readonly createdR2Buckets: Array<{ readonly accountId: string; readonly bucketName: string }>;
  readonly createdSecretsStores: Array<{ readonly accountId: string; readonly storeId: string; readonly storeName: string }>;
  readonly vaultSecretBackups: VaultSecretRollbackEntry[];
}

export function createRollbackTracker(begun?: BegunThings): ProvisionRollbackTracker {
  return {
    begun,
    createdDnsRecords: [],
    updatedDnsRecords: [],
    adoptedDnsRecords: [],
    updatedTunnelConfigs: [],
    updatedAccessApps: [],
    createdQueues: [],
    createdKvNamespaces: [],
    createdR2Buckets: [],
    createdSecretsStores: [],
    vaultSecretBackups: [],
  };
}

export async function rollbackProvisionedResources(
  client: CloudflareApiClient,
  tracker: ProvisionRollbackTracker,
  secretStore?: CloudflareSecretStorePort,
): Promise<CloudflareProvisionStep[]> {
  const steps: CloudflareProvisionStep[] = [];

  // Strict reverse creation order. No DNS record has to be made anew: the one of a previous hostname is deleted only
  // after everything is saved, and nothing is rolled back from then on.
  // 1a. Delete newly created public DNS CNAME records FIRST (before stripping Zero Trust Access)
  let dnsOrIngressRollbackFailed = false;
  for (const dns of [...tracker.createdDnsRecords].reverse()) {
    try {
      await client.deleteDnsRecord(dns.zoneId, dns.recordId);
      tracker.begun?.drop('dns-record', dns.name);
      steps.push({
        name: 'rollback-dns-record',
        status: 'ok',
        message: `Rolled back DNS record ${dns.name}.`,
        resourceId: dns.recordId,
      });
    } catch (err) {
      dnsOrIngressRollbackFailed = true;
      steps.push({
        name: 'rollback-dns-record',
        status: 'warning',
        message: `The new DNS record ${dns.name} could not be deleted again: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 1b. Restore updated GoodVibes DNS CNAME records BEFORE stripping Access
  for (const dns of [...tracker.updatedDnsRecords].reverse()) {
    try {
      await client.updateDnsRecord(dns.zoneId, dns.recordId, {
        type: 'CNAME',
        name: dns.name,
        content: dns.previousContent,
        proxied: dns.previousProxied,
        ...(dns.previousTtl !== undefined ? { ttl: dns.previousTtl } : { ttl: 1 }),
        ...(dns.previousComment !== undefined ? { comment: dns.previousComment } : {}),
      });
      steps.push({
        name: 'rollback-dns-record',
        status: 'ok',
        message: `Restored previous DNS record ${dns.name} -> ${dns.previousContent}.`,
        resourceId: dns.recordId,
      });
    } catch (err) {
      dnsOrIngressRollbackFailed = true;
      steps.push({
        name: 'rollback-dns-record',
        status: 'warning',
        message: `The DNS record ${dns.name} could not be set back to ${dns.previousContent}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 1c. Restore mutated ingress on reused tunnels BEFORE stripping Access
  for (const cfg of [...tracker.updatedTunnelConfigs].reverse()) {
    try {
      await client.updateTunnelConfiguration(cfg.accountId, cfg.tunnelId, previousTunnelConfig(cfg), cfg.previousIngress);
      steps.push({
        name: 'rollback-tunnel-config',
        status: 'ok',
        message: `Restored previous Tunnel ingress configuration for tunnel ${cfg.tunnelId}.`,
        resourceId: cfg.tunnelId,
      });
    } catch (err) {
      dnsOrIngressRollbackFailed = true;
      steps.push({
        name: 'rollback-tunnel-config',
        status: 'warning',
        message: `The names in the tunnel ${cfg.tunnelId} could not be set back to what they were: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 2. Remove Access application ONLY AFTER DNS & reused-tunnel ingress rollback succeeded
  //    AND no adopted/existing live DNS CNAME remains active for the protected hostname.
  if (tracker.createdAccessApp) {
    const appHost = normalizeHostname(tracker.createdAccessApp.hostname);
    const hasAdoptedDnsForApp = tracker.adoptedDnsRecords.some(
      (rec) => !appHost || normalizeHostname(rec.name) === appHost,
    );
    if (dnsOrIngressRollbackFailed) {
      steps.push({
        name: 'rollback-access-app',
        status: 'warning',
        message: `The new sign-in (Access application ${tracker.createdAccessApp.appId}) stays, because the DNS record or the tunnel could not be set back.`,
        resourceId: tracker.createdAccessApp.appId,
      });
    } else if (hasAdoptedDnsForApp) {
      steps.push({
        name: 'rollback-access-app',
        status: 'warning',
        message: `The new sign-in (Access application ${tracker.createdAccessApp.appId}) stays, because ${shownHostname(appHost) || 'the name on the internet'} still leads to GoodVibes.`,
        resourceId: tracker.createdAccessApp.appId,
      });
    } else {
      try {
        await client.deleteAccessApplication(tracker.createdAccessApp.accountId, tracker.createdAccessApp.appId);
        tracker.begun?.drop('access-app', appHost);
        steps.push({
          name: 'rollback-access-app',
          status: 'ok',
          message: `Rolled back Access application ${tracker.createdAccessApp.appId}.`,
          resourceId: tracker.createdAccessApp.appId,
        });
      } catch (err) {
        steps.push({
          name: 'rollback-access-app',
          status: 'warning',
          message: `The new sign-in (Access application ${tracker.createdAccessApp.appId}) could not be deleted again: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // 2b. Restore any previously mutated Access applications & policies
  for (const appEntry of [...tracker.updatedAccessApps].reverse()) {
    try {
      await restoreAccessApplicationState(
        client,
        appEntry.accountId,
        appEntry.previousApp,
        appEntry.previousPolicies,
        { restoreApp: appEntry.appMutated !== false },
      );
      steps.push({
        name: 'rollback-access-app-update',
        status: 'ok',
        message: `Restored previous Access application ${appEntry.appId} and policies.`,
        resourceId: appEntry.appId,
      });
    } catch (err) {
      steps.push({
        name: 'rollback-access-app-update',
        status: 'warning',
        message: `The sign-in (Access application ${appEntry.appId}) could not be set back to what it was: ${err instanceof Error ? err.message : String(err)}`,
        resourceId: appEntry.appId,
      });
    }
  }

  // 3. Remove Access service token
  if (tracker.createdAccessServiceToken) {
    try {
      await client.deleteAccessServiceToken(tracker.createdAccessServiceToken.accountId, tracker.createdAccessServiceToken.tokenId);
      tracker.begun?.drop('service-token', tracker.createdAccessServiceToken.name);
      steps.push({
        name: 'rollback-access-service-token',
        status: 'ok',
        message: `Rolled back Access service token ${tracker.createdAccessServiceToken.tokenId}.`,
        resourceId: tracker.createdAccessServiceToken.tokenId,
      });
    } catch (err) {
      steps.push({
        name: 'rollback-access-service-token',
        status: 'warning',
        message: `The new service token ${tracker.createdAccessServiceToken.tokenId} could not be deleted again: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 4. Remove Zero Trust Tunnel
  if (tracker.createdTunnel) {
    try {
      await client.deleteTunnel(tracker.createdTunnel.accountId, tracker.createdTunnel.tunnelId);
      tracker.begun?.drop('tunnel', tracker.createdTunnel.name);
      steps.push({
        name: 'rollback-tunnel',
        status: 'ok',
        message: `Rolled back Zero Trust Tunnel ${tracker.createdTunnel.tunnelId}.`,
        resourceId: tracker.createdTunnel.tunnelId,
      });
    } catch (err) {
      steps.push({
        name: 'rollback-tunnel',
        status: 'warning',
        message: `The new tunnel ${tracker.createdTunnel.tunnelId} could not be deleted again: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const store of [...tracker.createdSecretsStores].reverse()) {
    try {
      await client.deleteSecretsStore(store.accountId, store.storeId);
      tracker.begun?.drop('secrets-store', store.storeName);
      steps.push({
        name: 'rollback-secrets-store',
        status: 'ok',
        message: `Rolled back Secrets Store ${store.storeName}.`,
        resourceId: store.storeId,
      });
    } catch (err) {
      steps.push({
        name: 'rollback-secrets-store',
        status: 'warning',
        message: `The new Secrets Store ${store.storeName} could not be deleted again: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const bucket of [...tracker.createdR2Buckets].reverse()) {
    try {
      await client.deleteR2Bucket(bucket.accountId, bucket.bucketName);
      tracker.begun?.drop('r2', bucket.bucketName);
      steps.push({
        name: 'rollback-r2-bucket',
        status: 'ok',
        message: `Rolled back R2 bucket ${bucket.bucketName}.`,
        resourceId: bucket.bucketName,
      });
    } catch (err) {
      steps.push({
        name: 'rollback-r2-bucket',
        status: 'warning',
        message: `The new R2 bucket ${bucket.bucketName} could not be deleted again: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const kv of [...tracker.createdKvNamespaces].reverse()) {
    try {
      await client.deleteKvNamespace(kv.accountId, kv.namespaceId);
      tracker.begun?.drop('kv', kv.title);
      steps.push({
        name: 'rollback-kv-namespace',
        status: 'ok',
        message: `Rolled back KV namespace ${kv.title}.`,
        resourceId: kv.namespaceId,
      });
    } catch (err) {
      steps.push({
        name: 'rollback-kv-namespace',
        status: 'warning',
        message: `The new KV namespace ${kv.title} could not be deleted again: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const queue of [...tracker.createdQueues].reverse()) {
    try {
      await client.deleteQueue(queue.accountId, queue.queueId);
      tracker.begun?.drop('queue', queue.queueName);
      steps.push({
        name: 'rollback-queue',
        status: 'ok',
        message: `Rolled back Queue ${queue.queueName}.`,
        resourceId: queue.queueId,
      });
    } catch (err) {
      steps.push({
        name: 'rollback-queue',
        status: 'warning',
        message: `The new queue ${queue.queueName} could not be deleted again: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (secretStore && tracker.vaultSecretBackups.length > 0) {
    for (const entry of [...tracker.vaultSecretBackups].reverse()) {
      try {
        if (entry.previousValue !== undefined) {
          await secretStore.set(entry.key, entry.previousValue, 'daemon-needed');
          steps.push({
            name: 'rollback-vault-secret',
            status: 'ok',
            message: `Restored previous vault secret ${entry.key}.`,
            resourceId: entry.key,
          });
        } else if (secretStore.delete) {
          await secretStore.delete(entry.key);
          steps.push({
            name: 'rollback-vault-secret',
            status: 'ok',
            message: `Rolled back vault secret ${entry.key}.`,
            resourceId: entry.key,
          });
        }
      } catch (err) {
        steps.push({
          name: 'rollback-vault-secret',
          status: 'warning',
          message: `The saved key ${entry.key} could not be set back here: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  return steps;
}

export interface ConfigureTunnelIngressOutcome {
  readonly updated: boolean;
  readonly retiredHostnameConfirmed: boolean;
  /** The tunnel has rules of the user's own for the previous hostname. */
  readonly keepsRetiredHostname?: boolean | undefined;
  readonly ingressBlocked?: boolean | undefined;
}

export async function configureTunnelIngress(
  client: CloudflareApiClient,
  input: {
    readonly accountId: string;
    readonly tunnelId: string;
    readonly isNew: boolean;
    readonly daemonHostname?: string | undefined;
    readonly retireHostname?: string | undefined;
    readonly serviceUrl?: string | undefined;
    readonly steps: CloudflareProvisionStep[];
    readonly rollback?: ProvisionRollbackTracker | undefined;
  },
): Promise<ConfigureTunnelIngressOutcome> {
  const daemonHostname = cleanString(input.daemonHostname);
  const serviceUrl = cleanString(input.serviceUrl);
  const retireHost = normalizeHostname(input.retireHostname);
  if (!daemonHostname || !serviceUrl) {
    input.steps.push({
      name: 'zero-trust-tunnel-config',
      status: 'warning',
      message: 'No name leads through the tunnel yet, because no name on the internet was entered.',
    });
    return { updated: false, retiredHostnameConfirmed: false };
  }

  const validHost = assertValidHostname(daemonHostname);
  const retiredHosts = new Set(retireHost && retireHost !== validHost ? [retireHost] : []);
  let previousCfg: CloudflareTunnelConfig | undefined;

  if (!input.isNew) {
    try {
      previousCfg = await client.readTunnelConfiguration(input.accountId, input.tunnelId);
    } catch {
      input.steps.push({
        name: 'zero-trust-tunnel-config',
        status: 'warning',
        message: `It could not be read where the names of the tunnel lead now. Nothing was changed there, so that no other name is lost.`,
      });
      return { updated: false, retiredHostnameConfirmed: false, ingressBlocked: true };
    }
  }
  const others = (previousCfg?.ingress ?? []).filter((r) => !isOwnIngressRule(r, retiredHosts));
  const ingress = withTunnelIngressRule(others, { hostname: validHost, service: serviceUrl });

  await changeNoted(
    client.updateTunnelConfiguration(
      input.accountId,
      input.tunnelId,
      { ...previousCfg, ingress },
      others.filter((r) => !isOwnIngressRule(r, new Set([validHost]))),
    ),
    () => input.rollback?.updatedTunnelConfigs.push({
      accountId: input.accountId,
      tunnelId: input.tunnelId,
      hostname: shownHostname(validHost),
      previousIngress: previousCfg?.ingress ?? [],
      ...(previousCfg?.warpRouting ? { previousWarpRouting: previousCfg.warpRouting } : {}),
      ...(previousCfg?.otherSettings ? { previousOtherSettings: previousCfg.otherSettings } : {}),
    }),
  );
  // With rules of the user's own on it the previous hostname stays reachable, with its DNS record and the Access app that guards it.
  const keepsRetiredHost = others.some((r) => retiredHosts.has(normalizeHostname(r.hostname)));
  const retiredHostnameConfirmed = retiredHosts.size > 0 && !keepsRetiredHost;
  const [now, before] = [shownHostname(validHost), shownHostname(retireHost)];
  input.steps.push({
    name: 'zero-trust-tunnel-config',
    status: 'ok',
    message: retiredHosts.size === 0
      ? `Configured Tunnel ingress for ${now} -> ${serviceUrl}.`
      : keepsRetiredHost
        ? `Configured Tunnel ingress for ${now} -> ${serviceUrl} and removed its rule for ${before}. Your own rules for ${before} stay.`
        : `Configured Tunnel ingress for ${now} -> ${serviceUrl} and retired previous hostname ${before}.`,
  });
  return { updated: true, retiredHostnameConfirmed, keepsRetiredHostname: keepsRetiredHost };
}

export interface PersistVaultTokenResult {
  readonly ref?: string | undefined;
  readonly wroteToVault: boolean;
}

export async function persistTunnelTokenToVault(input: {
  readonly token: string;
  readonly created: boolean;
  readonly tokenRef?: string | undefined;
  readonly persist: boolean;
  readonly secretStore?: CloudflareSecretStorePort | undefined;
  readonly steps: CloudflareProvisionStep[];
  readonly rollback?: ProvisionRollbackTracker | undefined;
}): Promise<PersistVaultTokenResult> {
  const validatedTokenRef = cleanString(input.tokenRef);
  if (validatedTokenRef) {
    assertAllowedCloudflareSecretRef(validatedTokenRef, 'tunnelTokenRef');
  }
  let tokenRef: string | undefined = validatedTokenRef || undefined;
  let wroteToVault = false;

  if (
    input.persist
    && input.secretStore
    && (input.created || !tokenRef || extractVaultSecretKey(tokenRef) === CLOUDFLARE_TUNNEL_TOKEN_KEY)
  ) {
    const prevRaw = await input.secretStore.get(CLOUDFLARE_TUNNEL_TOKEN_KEY);
    const previousValue = typeof prevRaw === 'string' ? prevRaw : undefined;
    await input.secretStore.set(CLOUDFLARE_TUNNEL_TOKEN_KEY, input.token, 'daemon-needed');
    if (input.rollback && !input.rollback.vaultSecretBackups.some((e) => e.key === CLOUDFLARE_TUNNEL_TOKEN_KEY)) {
      input.rollback.vaultSecretBackups.push({ key: CLOUDFLARE_TUNNEL_TOKEN_KEY, previousValue });
    }
    tokenRef = formatVaultSecretRef(CLOUDFLARE_TUNNEL_TOKEN_KEY);
    wroteToVault = true;
    input.steps.push({
      name: 'zero-trust-tunnel-token',
      status: 'ok',
      message: 'Stored Tunnel connector token in the encrypted GoodVibes secret vault.',
    });
  } else if (tokenRef) {
    input.steps.push({
      name: 'zero-trust-tunnel-token',
      status: 'ok',
      message: `Tunnel connector uses existing token reference ${tokenRef}.`,
    });
  } else {
    input.steps.push({
      name: 'zero-trust-tunnel-token',
      status: 'skipped',
      message: 'The keys were not saved here.',
    });
  }
  return { ref: tokenRef, wroteToVault };
}

/** What a person calls these. */
const IN_WORDS = { tunnel: 'tunnel', queue: 'queue', kv: 'KV namespace', r2: 'R2 bucket', 'secrets-store': 'Secrets Store' } as const;

/**
 * What there is of this name at Cloudflare, or a new one. `created` is true for one GoodVibes made, also when that was an
 * earlier time that broke off, and `isNew` only for one it made now. No two of a kind can have the same name.
 */
async function takeOrMake<T>({ kind, name, begun, find, make }: {
  readonly kind: keyof typeof IN_WORDS;
  readonly name: string;
  readonly begun: BegunThings | undefined;
  readonly find: () => Promise<T | undefined>;
  readonly make: () => Promise<T>;
}): Promise<{ readonly made: T; readonly created: boolean; readonly isNew: boolean }> {
  const there = await find();
  if (there) return { made: there, created: begun?.take(kind, name) === true, isNew: false };
  try {
    const made = await noting(begun, { kind, name }, () => makeOnce({ what: `${IN_WORDS[kind]} ${name}`, make, find }));
    return { made, created: true, isNew: true };
  } catch (err) {
    if (mayBeDone(err)) throw err;
    // It can be refused because one of this name came up in the meantime: the one of an earlier time, when that is still noted.
    const other = await find().catch(() => undefined);
    if (!other) throw err;
    return { made: other, created: begun?.take(kind, name) === true, isNew: false };
  }
}

export interface EnsureTunnelOutcome {
  readonly id: string;
  readonly name: string;
  readonly cnameTarget: string;
  readonly created: boolean;
  /** Made just now, so no name leads through it yet. */
  readonly isNew: boolean;
  /** The one that was used until now is deleted at Cloudflare. */
  readonly isKeptGone: boolean;
  readonly ingressUpdated: boolean;
  readonly ingressBlocked?: boolean | undefined;
  readonly retiredHostnameConfirmed: boolean;
  readonly keepsRetiredHostname?: boolean | undefined;
  readonly serviceUrl?: string | undefined;
  readonly tokenRef?: string | undefined;
  /** Publicly returned token ONLY when `returnGeneratedSecrets` is true. */
  readonly token?: string | undefined;
  /** Internal connector token so the manager can launch the connector for the newly provisioned tunnel even when `persistConfig: false, returnGeneratedSecrets: false`. Never exposed publicly. */
  readonly connectorToken?: string | undefined;
}

export async function ensureTunnel(
  client: CloudflareApiClient,
  input: {
    readonly accountId: string;
    readonly tunnelName: string;
    /** The one that was asked for. */
    readonly tunnelId?: string | undefined;
    /** The one that was used until now. When it is gone at Cloudflare there is a new one. */
    readonly keptTunnelId?: string | undefined;
    readonly daemonHostname?: string | undefined;
    readonly retireHostname?: string | undefined;
    readonly tunnelServiceUrl?: string | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly tokenRef?: string | undefined;
    readonly skipIngressConfig?: boolean | undefined;
    readonly skipVaultTokenWrite?: boolean | undefined;
    readonly persist: boolean;
    readonly returnGeneratedSecrets?: boolean | undefined;
    readonly secretStore?: CloudflareSecretStorePort | undefined;
    readonly steps: CloudflareProvisionStep[];
    readonly rollback?: ProvisionRollbackTracker | undefined;
    readonly onSecret?: ((secret: string) => void) | undefined;
  },
): Promise<EnsureTunnelOutcome> {
  const rawServiceUrl = cleanString(input.tunnelServiceUrl);
  let serviceUrl = '';
  if (rawServiceUrl) {
    try {
      serviceUrl = await assertSafeServiceBaseUrlResolved(
        rawServiceUrl,
        TUNNEL_TARGET,
        input.dnsLookupFn ? { dnsLookupFn: input.dnsLookupFn } : undefined,
      );
    } catch (err) {
      throw new CloudflareControlPlaneError(
        err instanceof Error ? err.message : String(err),
        'CLOUDFLARE_INVALID_SERVICE_URL',
        400,
      );
    }
  }

  let tunnel: CloudflareTunnelRecord;
  let created = false;
  let isNew = false;

  const typedId = cleanString(input.tunnelId);
  const keptId = typedId ? '' : cleanString(input.keptTunnelId);
  const kept = keptId ? await nullIfGone(client.getTunnel(input.accountId, keptId)) : null;
  const known = typedId ? await client.getTunnel(input.accountId, typedId) : kept?.deletedAt ? null : kept;
  if (known) {
    tunnel = known;
    if (tunnel.deletedAt) {
      throw new CloudflareControlPlaneError(
        `The chosen tunnel ${tunnel.name || tunnel.id} is deleted at Cloudflare. Leave its ID empty for a new one, or enter one that is still there.`,
        'CLOUDFLARE_TUNNEL_DELETED',
        410,
      );
    }
    input.steps.push({
      name: 'zero-trust-tunnel',
      status: 'ok',
      message: `Using configured Zero Trust Tunnel ${tunnel.name || input.tunnelName}.`,
      resourceId: tunnel.id,
    });
  } else {
    ({ made: tunnel, created, isNew } = await takeOrMake({
      kind: 'tunnel',
      name: input.tunnelName,
      begun: input.rollback?.begun,
      find: async () => (await client.listTunnels(input.accountId, { name: input.tunnelName, isDeleted: false }))
        .find((t) => t.name === input.tunnelName && !t.deletedAt),
      make: () => client.createTunnel({ accountId: input.accountId, name: input.tunnelName }),
    }));
    if (created) {
      if (input.rollback && tunnel.id) {
        input.rollback.createdTunnel = { accountId: input.accountId, tunnelId: tunnel.id, name: input.tunnelName };
      }
      input.steps.push({
        name: 'zero-trust-tunnel',
        status: 'ok',
        message: `Created Zero Trust Tunnel ${input.tunnelName}.`,
        resourceId: tunnel.id,
      });
    } else {
      input.steps.push({
        name: 'zero-trust-tunnel',
        status: 'ok',
        message: `Using existing Zero Trust Tunnel ${input.tunnelName}.`,
        resourceId: tunnel.id,
      });
    }
  }

  if (!tunnel.id) {
    throw new CloudflareControlPlaneError(
      `Zero Trust Tunnel "${input.tunnelName}" did not include an id.`,
      'CLOUDFLARE_TUNNEL_ID_MISSING',
      502,
    );
  }

  let ingressOutcome: ConfigureTunnelIngressOutcome = { updated: false, retiredHostnameConfirmed: false };
  if (!input.skipIngressConfig) {
    ingressOutcome = await configureTunnelIngress(client, {
      accountId: input.accountId,
      tunnelId: tunnel.id,
      isNew,
      daemonHostname: input.daemonHostname,
      retireHostname: input.retireHostname,
      serviceUrl: serviceUrl || undefined,
      steps: input.steps,
      rollback: input.rollback,
    });
  }

  const token = await client.getTunnelToken(input.accountId, tunnel.id);
  input.onSecret?.(token);
  const validatedTokenRef = cleanString(input.tokenRef);
  if (validatedTokenRef) {
    assertAllowedCloudflareSecretRef(validatedTokenRef, 'tunnelTokenRef');
  }
  const tokenRef = input.skipVaultTokenWrite
    ? validatedTokenRef || undefined
    : (
        await persistTunnelTokenToVault({
          token,
          created,
          tokenRef: validatedTokenRef || undefined,
          persist: input.persist,
          secretStore: input.secretStore,
          steps: input.steps,
          rollback: input.rollback,
        })
      ).ref;

  return {
    id: tunnel.id,
    name: tunnel.name || input.tunnelName,
    cnameTarget: `${tunnel.id}.cfargotunnel.com`,
    created,
    isNew,
    isKeptGone: Boolean(keptId) && !known,
    ingressUpdated: ingressOutcome.updated,
    ...(ingressOutcome.ingressBlocked ? { ingressBlocked: true } : {}),
    retiredHostnameConfirmed: ingressOutcome.retiredHostnameConfirmed,
    keepsRetiredHostname: ingressOutcome.keepsRetiredHostname,
    ...(serviceUrl ? { serviceUrl } : {}),
    ...(tokenRef ? { tokenRef } : {}),
    ...(input.returnGeneratedSecrets ? { token } : {}),
    connectorToken: token,
  };
}

export interface EnsureCnameRecordOutcome extends CloudflareDnsRecord {
  readonly adopted?: boolean | undefined;
}

export interface EnsureQueueOutcome extends CloudflareQueueRecord {
  readonly created: boolean;
}

export interface EnsureKvNamespaceOutcome extends CloudflareKvNamespaceRecord {
  readonly created: boolean;
}

export interface EnsureR2BucketOutcome extends CloudflareR2BucketRecord {
  readonly created: boolean;
}

export interface EnsureSecretsStoreOutcome extends CloudflareSecretsStoreRecord {
  readonly created: boolean;
  readonly adopted?: boolean | undefined;
}

export async function ensureCnameRecord(
  client: CloudflareApiClient,
  input: {
    readonly zoneId: string;
    readonly hostname: string;
    readonly target: string;
    readonly steps: CloudflareProvisionStep[];
    readonly stepName?: string | undefined;
    readonly rollback?: ProvisionRollbackTracker | undefined;
  },
): Promise<EnsureCnameRecordOutcome | null> {
  const stepName = input.stepName ?? 'dns-cname';
  const onTheWay = assertValidHostname(input.hostname);
  const hostname = shownHostname(onTheWay);
  // A name can have only one.
  const find = async (): Promise<CloudflareDnsRecord | undefined> =>
    (await client.listDnsRecords(input.zoneId, { type: 'CNAME', name: hostname })).find((r) => normalizeHostname(r.name) === onTheWay && r.type === 'CNAME');
  const match = await find();
  const begun = input.rollback?.begun;

  if (match?.id) {
    begun?.take('dns-record', hostname);
    if (normalizeHostname(match.content) === normalizeHostname(input.target) && match.proxied) {
      const isAdopted = match.comment !== DNS_RECORD_COMMENT;
      if (input.rollback) {
        input.rollback.adoptedDnsRecords.push({ zoneId: input.zoneId, recordId: match.id, name: hostname });
      }
      input.steps.push({
        name: stepName,
        status: 'ok',
        message: `Using existing CNAME ${hostname} -> ${input.target}.`,
        resourceId: match.id,
      });
      return isAdopted ? { ...match, adopted: true } : match;
    }
    if (match.comment !== DNS_RECORD_COMMENT) {
      input.steps.push({
        name: stepName,
        status: 'warning',
        message: `${hostname} leads to ${match.content} already, and GoodVibes did not make that DNS record, so it stays as it is.`,
        resourceId: match.id,
      });
      return null;
    }
    const updated = await changeNoted(
      client.updateDnsRecord(input.zoneId, match.id, {
        type: 'CNAME',
        name: hostname,
        content: input.target,
        proxied: true,
        ttl: 1,
        comment: DNS_RECORD_COMMENT,
      }),
      () => input.rollback?.updatedDnsRecords.push({
        zoneId: input.zoneId,
        recordId: match.id,
        name: hostname,
        previousContent: match.content,
        previousProxied: match.proxied,
        ...(match.ttl !== undefined ? { previousTtl: match.ttl } : {}),
        ...(match.comment !== undefined ? { previousComment: match.comment } : {}),
      }),
    );
    input.steps.push({
      name: stepName,
      status: 'ok',
      message: `Updated CNAME ${hostname} -> ${input.target}.`,
      resourceId: updated.id,
    });
    return updated;
  }

  const created = await noting(begun, { kind: 'dns-record', name: hostname, zoneId: input.zoneId }, () => makeOnce({
    what: `DNS record ${hostname}`,
    make: () => client.createDnsRecord({
      zoneId: input.zoneId,
      type: 'CNAME',
      name: hostname,
      content: input.target,
      proxied: true,
      ttl: 1,
      comment: DNS_RECORD_COMMENT,
    }),
    find,
  }));
  if (input.rollback && created.id) {
    input.rollback.createdDnsRecords.push({ zoneId: input.zoneId, recordId: created.id, name: hostname });
  }
  input.steps.push({
    name: stepName,
    status: 'ok',
    message: `Created CNAME ${hostname} -> ${input.target}.`,
    resourceId: created.id,
  });
  return created;
}

export async function persistAccessServiceTokenToVault(input: {
  readonly credentials: CloudflareAccessCredentials;
  readonly serviceTokenRef?: string | undefined;
  readonly persist: boolean;
  readonly secretStore?: CloudflareSecretStorePort | undefined;
  readonly steps: CloudflareProvisionStep[];
  readonly rollback?: ProvisionRollbackTracker | undefined;
}): Promise<PersistVaultTokenResult> {
  const validatedRef = cleanString(input.serviceTokenRef);
  if (validatedRef) {
    assertAllowedCloudflareSecretRef(validatedRef, 'accessServiceTokenRef');
  }
  let serviceTokenRef: string | undefined = validatedRef || undefined;
  let wroteToVault = false;
  if (input.persist && input.secretStore) {
    const prevRaw = await input.secretStore.get(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY);
    const previousValue = typeof prevRaw === 'string' ? prevRaw : undefined;
    await input.secretStore.set(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, JSON.stringify(input.credentials), 'daemon-needed');
    if (input.rollback && !input.rollback.vaultSecretBackups.some((e) => e.key === CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)) {
      input.rollback.vaultSecretBackups.push({ key: CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, previousValue });
    }
    serviceTokenRef = formatVaultSecretRef(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY);
    wroteToVault = true;
    input.steps.push({
      name: 'zero-trust-access-service-token-secret',
      status: 'ok',
      message: 'Stored Access service token credentials in the encrypted GoodVibes secret vault.',
    });
  } else {
    input.steps.push({
      name: 'zero-trust-access-service-token-secret',
      status: 'skipped',
      message: 'The key of the service token was not saved here.',
    });
  }
  return { ref: serviceTokenRef, wroteToVault };
}

export interface EnsureAccessOutcome {
  readonly appId?: string | undefined;
  readonly appCreated: boolean;
  readonly aud?: string | undefined;
  readonly serviceTokenId?: string | undefined;
  readonly serviceTokenCreated: boolean;
  readonly serviceTokenRef?: string | undefined;
  readonly policyIds: readonly string[];
  readonly credentials?: CloudflareAccessCredentials | undefined;
  /** Internal generated credentials so the manager can defer vault writes until Access + Ingress + DNS all succeed. Never exposed publicly. */
  readonly generatedCredentials?: CloudflareAccessCredentials | undefined;
  /** Internal secret captured so manager error/API redaction covers newly minted service token secrets even when `returnGeneratedSecrets` is false. */
  readonly generatedClientSecret?: string | undefined;
}

export function isAccessServiceTokenExpired(
  token: Pick<CloudflareAccessServiceTokenRecord, 'expiresAt'> | null | undefined,
  nowMs = Date.now(),
): boolean {
  const raw = cleanString(token?.expiresAt);
  if (!raw) return false;
  const expiresMs = Date.parse(raw);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

/** What is read of something at Cloudflare, or null if that is gone. */
async function nullIfGone<T>(reading: Promise<T>): Promise<T | null> {
  return reading.catch((err: unknown) => {
    if (err instanceof CloudflareControlPlaneError && err.status === 404) return null;
    throw err;
  });
}

export async function ensureAccess(
  client: CloudflareApiClient,
  input: {
    readonly accountId: string;
    readonly daemonHostname: string;
    readonly accessAppId?: string | undefined;
    readonly accessServiceTokenId?: string | undefined;
    readonly accessServiceTokenRef?: string | undefined;
    readonly allowedEmails?: readonly string[] | undefined;
    readonly allowedDomains?: readonly string[] | undefined;
    readonly policies?: readonly CloudflareAccessPolicyInput[] | undefined;
    /** The policies GoodVibes made for its app earlier. */
    readonly ownPolicyIds?: readonly string[] | undefined;
    /** The app that stood in front of GoodVibes until now. One that GoodVibes made `isOwn`, whatever it is called by now. */
    readonly keptApp?: { readonly id: string; readonly isOwn: boolean } | undefined;
    readonly zone?: CloudflareZoneRecord | undefined;
    readonly skipVaultTokenWrite?: boolean | undefined;
    readonly persist: boolean;
    readonly returnGeneratedSecrets?: boolean | undefined;
    readonly secretStore?: CloudflareSecretStorePort | undefined;
    readonly steps: CloudflareProvisionStep[];
    readonly rollback?: ProvisionRollbackTracker | undefined;
    readonly onSecret?: ((secret: string) => void) | undefined;
    readonly nowMs?: number | undefined;
  },
): Promise<EnsureAccessOutcome> {
  const accessMgr = new CloudflareAccessManager(client);

  // 1. Validate secret ref, hostname, zone ownership, policy inputs, and target Access app
  //    STRICTLY BEFORE creating any remote Access service token or writing vault secrets.
  const validatedServiceTokenRef = cleanString(input.accessServiceTokenRef);
  if (validatedServiceTokenRef) {
    assertAllowedCloudflareSecretRef(validatedServiceTokenRef, 'accessServiceTokenRef');
  }
  const daemonHostname = cleanString(input.daemonHostname);
  if (!daemonHostname) {
    input.steps.push({
      name: 'zero-trust-access-app',
      status: 'warning',
      message: 'No sign-in at Cloudflare was set up, because no name on the internet was entered.',
    });
    return {
      appCreated: false,
      serviceTokenCreated: false,
      ...(validatedServiceTokenRef ? { serviceTokenRef: validatedServiceTokenRef } : {}),
      policyIds: [],
    };
  }
  if (!input.zone && isPlaceholderHostname(daemonHostname)) {
    input.steps.push({
      name: 'zero-trust-access-app',
      status: 'warning',
      message: `No sign-in at Cloudflare was set up, because ${daemonHostname} is only an example.`,
    });
    return {
      appCreated: false,
      serviceTokenCreated: false,
      ...(validatedServiceTokenRef ? { serviceTokenRef: validatedServiceTokenRef } : {}),
      policyIds: [],
    };
  }
  if (input.zone && !hostnameBelongsToZone(daemonHostname, input.zone.name)) {
    input.steps.push({
      name: 'zero-trust-access-app',
      status: 'warning',
      message: `No sign-in at Cloudflare was set up, because ${daemonHostname} is not a name in ${input.zone.name}.`,
    });
    return {
      appCreated: false,
      serviceTokenCreated: false,
      ...(validatedServiceTokenRef ? { serviceTokenRef: validatedServiceTokenRef } : {}),
      policyIds: [],
    };
  }

  const normalizedDomain = assertValidHostname(daemonHostname);

  // Pre-validate operator & custom policies before any remote mutation
  const identityRules = [
    ...(input.allowedEmails ?? []).map((email) => ({ email: { email } })),
    ...(input.allowedDomains ?? []).map((domain) => ({ email_domain: { domain } })),
  ];
  const prevalidatedExtraPolicies: CloudflareAccessPolicyInput[] = [];
  if (identityRules.length > 0) {
    prevalidatedExtraPolicies.push(
      validateAccessPolicyInput({
        name: ACCESS_OPERATORS_POLICY_NAME,
        decision: 'allow',
        precedence: 2,
        include: identityRules,
      }),
    );
  }
  const reservedGoodVibesPolicyNames = new Set([...GOODVIBES_POLICY_NAMES].map((name) => name.toLowerCase()));
  const seenExtraPolicyNames = new Set<string>(
    prevalidatedExtraPolicies.map((p) => p.name.trim().toLowerCase()),
  );
  for (const extra of input.policies ?? []) {
    const validatedExtra = validateAccessPolicyInput(extra);
    const normalizedPolicyName = validatedExtra.name.trim().toLowerCase();
    if (reservedGoodVibesPolicyNames.has(normalizedPolicyName)) {
      throw new CloudflareControlPlaneError(
        `Custom Cloudflare Access policy name "${validatedExtra.name}" conflicts with a reserved GoodVibes-managed policy name.`,
        'CLOUDFLARE_RESERVED_ACCESS_POLICY_NAME',
        400,
      );
    }
    if (seenExtraPolicyNames.has(normalizedPolicyName)) {
      throw new CloudflareControlPlaneError(
        `Duplicate Cloudflare Access policy name "${validatedExtra.name}" is not allowed.`,
        'CLOUDFLARE_DUPLICATE_ACCESS_POLICY',
        400,
      );
    }
    seenExtraPolicyNames.add(normalizedPolicyName);
    prevalidatedExtraPolicies.push(validatedExtra);
  }

  // Pre-check target Access app BEFORE creating any remote service token
  const typedAppId = cleanString(input.accessAppId);
  const { accountId, keptApp } = input;
  const kept = keptApp && !typedAppId ? await nullIfGone(client.getAccessApplication(accountId, keptApp.id)) : undefined;
  const isKeptHere = Boolean(kept) && normalizeHostname(kept?.domain) === normalizedDomain;
  const isOwnHere = isKeptHere && keptApp?.isOwn === true;
  let prefetchedApp: CloudflareAccessAppRecord | null = null;
  if (typedAppId || isKeptHere) {
    const existingApp = kept ?? await client.getAccessApplication(accountId, typedAppId);
    if (existingApp.name !== ACCESS_APP_NAME && !isOwnHere) {
      input.steps.push({
        name: 'zero-trust-access-app',
        status: 'warning',
        message: `GoodVibes did not make the sign-in "${existingApp.name || 'without a name'}" (Access application), so it stays as it is.`,
        resourceId: existingApp.id,
      });
      return {
        appCreated: false,
        serviceTokenCreated: false,
        ...(validatedServiceTokenRef ? { serviceTokenRef: validatedServiceTokenRef } : {}),
        policyIds: [],
      };
    }
    const existingDomain = normalizeHostname(existingApp.domain);
    if (!existingDomain || existingDomain !== normalizedDomain) {
      throw new CloudflareControlPlaneError(
        signInIsForAnother(existingApp.domain, shownHostname(normalizedDomain)),
        'CLOUDFLARE_ACCESS_APP_DOMAIN_MISMATCH',
        409,
      );
    }
    prefetchedApp = existingApp;
  } else {
    const existingApps = await client.listAccessApplications(input.accountId, { domain: normalizedDomain });
    const match = existingApps.find((a) => normalizeHostname(a.domain) === normalizedDomain);
    if (match && match.name !== ACCESS_APP_NAME) {
      input.steps.push({
        name: 'zero-trust-access-app',
        status: 'warning',
        message: `Cloudflare asks for a sign-in at ${daemonHostname} already ("${match.name || 'without a name'}"). GoodVibes did not make that, so it stays as it is.`,
        resourceId: match.id,
      });
      return {
        appCreated: false,
        serviceTokenCreated: false,
        ...(validatedServiceTokenRef ? { serviceTokenRef: validatedServiceTokenRef } : {}),
        policyIds: [],
      };
    }
    prefetchedApp = match ?? null;
  }
  const earlierPolicies = kept && !isKeptHere ? await nullIfGone(client.readAccessPolicies(accountId, kept.id)) : undefined;
  const earlier = kept && earlierPolicies ? { app: kept, policies: earlierPolicies } : undefined;
  if ((kept === null || earlierPolicies === null) && !prefetchedApp && identityRules.length === 0 && !input.policies?.length) {
    input.steps.push({
      name: 'zero-trust-access-app',
      status: 'warning',
      message: `Nobody gets in at ${daemonHostname} yet, because the sign-in there was until now is gone at Cloudflare. Enter who gets in and set it up again.`,
    });
  }

  // 2. Ensure service token (only after hostname, policies, and target Access app checks succeeded).
  //    Always inspect listed service tokens so expired (or deleted) tokens are never silently reused.
  const nowMs = input.nowMs ?? Date.now();
  const configuredServiceTokenId = cleanString(input.accessServiceTokenId);
  const begun = input.rollback?.begun;
  const listedServiceTokens = await client.listAccessServiceTokens(input.accountId);
  // The value of one that an earlier time made and did not save is lost, so it is of no use.
  const lostTokens = listedServiceTokens.filter((st) => st.id !== configuredServiceTokenId && begun?.isLost('service-token', st));
  const unclearTokens = begun?.unclear('service-token') ?? [];
  const expiredTokenIds = new Set<string>();
  let serviceToken: CloudflareAccessServiceTokenRecord | undefined;

  if (configuredServiceTokenId) {
    const matchedById = listedServiceTokens.find((st) => st.id === configuredServiceTokenId);
    if (matchedById) {
      if (isAccessServiceTokenExpired(matchedById, nowMs)) {
        expiredTokenIds.add(matchedById.id);
        input.steps.push({
          name: 'zero-trust-access-service-token-expired',
          status: 'warning',
          message: `The service token ${matchedById.id} ran out on ${matchedById.expiresAt}, so another one is used now.`,
          resourceId: matchedById.id,
        });
      } else {
        serviceToken = matchedById;
      }
    }
  }

  if (!serviceToken) {
    const namedTokens = listedServiceTokens.filter(
      (st) => !lostTokens.includes(st) && (st.name === ACCESS_SERVICE_TOKEN_NAME || st.name.startsWith(`${ACCESS_SERVICE_TOKEN_NAME} (`)),
    );
    for (const st of namedTokens) {
      if (isAccessServiceTokenExpired(st, nowMs) && !expiredTokenIds.has(st.id)) {
        expiredTokenIds.add(st.id);
        input.steps.push({
          name: 'zero-trust-access-service-token-expired',
          status: 'warning',
          message: `The service token "${st.name}" ran out on ${st.expiresAt} and is not used.`,
          resourceId: st.id,
        });
      }
    }
    serviceToken = namedTokens.find((st) => !isAccessServiceTokenExpired(st, nowMs));
  }

  let credentials: CloudflareAccessCredentials | undefined;
  let serviceTokenCreated = false;
  if (!serviceToken) {
    const desiredName = freeKeyName(ACCESS_SERVICE_TOKEN_NAME, listedServiceTokens.map((st) => st.name), nowMs);
    const createdSt = await noting(begun, { kind: 'service-token', name: desiredName }, () => makeKey({
      what: `service token ${desiredName}`,
      make: () => client.createAccessServiceToken(input.accountId, { name: desiredName, duration: '8760h' }),
      find: async () => onlyNew((await client.listAccessServiceTokens(input.accountId)).filter((st) => st.name === desiredName), [], desiredName),
      remove: (id) => client.deleteAccessServiceToken(input.accountId, id),
    }));
    serviceToken = createdSt;
    serviceTokenCreated = true;
    if (input.rollback && createdSt.id) {
      input.rollback.createdAccessServiceToken = { accountId: input.accountId, tokenId: createdSt.id, name: desiredName };
    }
    if (createdSt.clientSecret) {
      input.onSecret?.(createdSt.clientSecret);
    }
    if (createdSt.clientId && createdSt.clientSecret) {
      credentials = { clientId: createdSt.clientId, clientSecret: createdSt.clientSecret };
    }
    input.steps.push({
      name: 'zero-trust-access-service-token',
      status: 'ok',
      message: 'Created Zero Trust Access service token.',
      resourceId: createdSt.id,
    });
  } else {
    input.steps.push({
      name: 'zero-trust-access-service-token',
      status: 'ok',
      message: 'Using existing Zero Trust Access service token.',
      resourceId: serviceToken.id,
    });
  }

  if (!serviceToken.id) {
    input.steps.push({
      name: 'zero-trust-access-app',
      status: 'warning',
      message: 'No sign-in at Cloudflare was set up, because there is no service token for it.',
    });
    return {
      appCreated: false,
      serviceTokenCreated,
      ...(validatedServiceTokenRef ? { serviceTokenRef: validatedServiceTokenRef } : {}),
      policyIds: [],
      ...(input.returnGeneratedSecrets && credentials ? { credentials } : {}),
      ...(credentials ? { generatedCredentials: credentials } : {}),
      ...(credentials?.clientSecret ? { generatedClientSecret: credentials.clientSecret } : {}),
    };
  }

  let serviceTokenRef: string | undefined = validatedServiceTokenRef || undefined;
  if (credentials && !input.skipVaultTokenWrite) {
    serviceTokenRef = (
      await persistAccessServiceTokenToVault({
        credentials,
        serviceTokenRef,
        persist: input.persist,
        secretStore: input.secretStore,
        steps: input.steps,
        rollback: input.rollback,
      })
    ).ref;
  }

  // 3. Build desired policies (service token non_identity + prevalidated operator/custom policies)
  const desiredPolicies: CloudflareAccessPolicyInput[] = [
    validateAccessPolicyInput({
      name: ACCESS_SERVICE_TOKEN_POLICY_NAME,
      decision: 'non_identity',
      precedence: 1,
      include: [{ service_token: { token_id: serviceToken.id } }],
    }),
    ...prevalidatedExtraPolicies,
  ];

  // 4. Ensure Access App & Policies (never overwrite foreign apps or cross-domain apps!)
  const { rollback } = input;
  const isNewNote = !prefetchedApp && begun?.add({ kind: 'access-app', name: normalizedDomain }) === true;
  const ensured = await accessMgr.ensureManagedApp(input.accountId, {
    domain: daemonHostname,
    appId: typedAppId || (isKeptHere ? kept?.id : undefined),
    appName: (isOwnHere && kept?.name) || ACCESS_APP_NAME,
    policies: desiredPolicies,
    ownPolicyIds: input.ownPolicyIds,
    // What this call says nothing about stays. An empty list says: nobody anymore.
    dropsPolicy: (policy) =>
      policy.name === ACCESS_OPERATORS_POLICY_NAME
        ? input.allowedEmails !== undefined || input.allowedDomains !== undefined
        : input.policies !== undefined,
    prefetchedApp,
    earlier,
    ...(rollback
      ? {
          onAppCreated: (app: CloudflareAccessAppRecord) => {
            rollback.createdAccessApp = { accountId: input.accountId, appId: app.id, hostname: daemonHostname };
          },
        }
      : {}),
  }).catch((err: unknown): never => {
    if (!begun) throw err;
    if (!prefetchedApp && !rollback?.createdAccessApp) begun.fail('access-app', normalizedDomain, err, { isNew: isNewNote });
    throw foundNextTime(err);
  });
  // The rules name the new one by now, so these are in no use anymore.
  const lateTokens = begun
    ? await cameUpSince(begun, unclearTokens, { seen: [...listedServiceTokens, serviceToken], list: () => client.listAccessServiceTokens(input.accountId) })
    : [];
  for (const st of [...lostTokens, ...lateTokens]) {
    try {
      await client.deleteAccessServiceToken(input.accountId, st.id);
      // The note on one of this name is the one on the new one now.
      if (!serviceTokenCreated || st.name !== serviceToken.name) begun?.drop('service-token', st.name);
    } catch (err) {
      input.steps.push({
        name: 'zero-trust-access-service-token-lost',
        status: 'warning',
        message: `The service token "${st.name}" is no longer used, but could not be deleted: ${err instanceof Error ? err.message : String(err)}`,
        resourceId: st.id,
      });
    }
  }

  if (ensured.skippedForeignApp) {
    input.steps.push({
      name: 'zero-trust-access-app',
      status: 'warning',
      message: `Cloudflare asks for a sign-in at ${daemonHostname} already ("${ensured.skippedForeignApp.name || 'without a name'}"). GoodVibes did not make that, so it stays as it is.`,
      resourceId: ensured.skippedForeignApp.id,
    });
    return {
      appCreated: false,
      serviceTokenId: serviceToken.id,
      serviceTokenCreated,
      ...(serviceTokenRef ? { serviceTokenRef } : {}),
      policyIds: [],
      ...(input.returnGeneratedSecrets && credentials ? { credentials } : {}),
      ...(credentials ? { generatedCredentials: credentials } : {}),
      ...(credentials?.clientSecret ? { generatedClientSecret: credentials.clientSecret } : {}),
    };
  }

  if (ensured.app && !ensured.created && ensured.previousApp && ensured.previousPolicies && input.rollback) {
    input.rollback.updatedAccessApps.push({
      accountId: input.accountId,
      appId: ensured.app.id,
      previousApp: ensured.previousApp,
      previousPolicies: ensured.previousPolicies,
      appMutated: Boolean(ensured.appMutated),
    });
  }

  input.steps.push({
    name: 'zero-trust-access-app',
    status: 'ok',
    message: ensured.created
      ? `Created Access application protecting ${daemonHostname}.`
      : `Updated Access application protecting ${daemonHostname}.`,
    ...(ensured.app?.id ? { resourceId: ensured.app.id } : {}),
  });

  return {
    ...(ensured.app?.id ? { appId: ensured.app.id } : {}),
    appCreated: begun?.take('access-app', normalizedDomain) === true || ensured.created,
    ...(ensured.app?.aud ? { aud: ensured.app.aud } : {}),
    serviceTokenId: serviceToken.id,
    serviceTokenCreated,
    ...(serviceTokenRef ? { serviceTokenRef } : {}),
    policyIds: ensured.policies.map((p) => p.id),
    ...(input.returnGeneratedSecrets && credentials ? { credentials } : {}),
    ...(credentials ? { generatedCredentials: credentials } : {}),
    ...(credentials?.clientSecret ? { generatedClientSecret: credentials.clientSecret } : {}),
  };
}

export async function ensureQueue(
  client: CloudflareApiClient,
  input: {
    readonly accountId: string;
    readonly queueName: string;
    readonly stepName: string;
    readonly steps: CloudflareProvisionStep[];
    readonly rollback?: ProvisionRollbackTracker | undefined;
  },
): Promise<EnsureQueueOutcome> {
  const { made: queue, created } = await takeOrMake({
    kind: 'queue',
    name: input.queueName,
    begun: input.rollback?.begun,
    find: async () => (await client.listQueues(input.accountId)).find((q) => q.queueName === input.queueName && q.queueId),
    make: async () => {
      const made = await client.createQueue(input.accountId, input.queueName);
      if (!made.queueId) {
        throw new CloudflareControlPlaneError(
          `Cloudflare Queue "${input.queueName}" did not include a queueId.`,
          'CLOUDFLARE_QUEUE_ID_MISSING',
          502,
        );
      }
      return made;
    },
  });
  if (created) input.rollback?.createdQueues.push({ accountId: input.accountId, queueId: queue.queueId, queueName: input.queueName });
  input.steps.push({
    name: input.stepName,
    status: 'ok',
    message: `${created ? 'Created' : 'Using existing'} Cloudflare Queue ${input.queueName}.`,
    resourceId: queue.queueId,
  });
  return { ...queue, created };
}

export async function ensureKvNamespace(
  client: CloudflareApiClient,
  input: {
    readonly accountId: string;
    readonly namespaceName: string;
    readonly configuredNamespaceId?: string | undefined;
    readonly steps: CloudflareProvisionStep[];
    readonly rollback?: ProvisionRollbackTracker | undefined;
  },
): Promise<EnsureKvNamespaceOutcome> {
  const configuredId = cleanString(input.configuredNamespaceId);
  if (configuredId) {
    const list = await client.listKvNamespaces(input.accountId);
    const existing = list.find((ns) => ns.id === configuredId) ?? list.find((ns) => ns.title === input.namespaceName && ns.id);
    input.steps.push(existing
      ? {
          name: 'kv-namespace',
          status: 'ok',
          message: `Using existing KV namespace ${existing.title || input.namespaceName}.`,
          resourceId: existing.id,
        }
      : {
          name: 'kv-namespace',
          status: 'warning',
          message: `The KV namespace ${configuredId} is used, though Cloudflare doesn't show it with this key.`,
          resourceId: configuredId,
        });
    return { ...(existing ?? { id: configuredId, title: input.namespaceName }), created: false };
  }

  const { made: space, created } = await takeOrMake({
    kind: 'kv',
    name: input.namespaceName,
    begun: input.rollback?.begun,
    find: async () => (await client.listKvNamespaces(input.accountId)).find((ns) => ns.title === input.namespaceName && ns.id),
    make: async () => {
      const made = await client.createKvNamespace(input.accountId, input.namespaceName);
      if (!made.id) {
        throw new CloudflareControlPlaneError(
          `Cloudflare KV namespace "${input.namespaceName}" did not include an id.`,
          'CLOUDFLARE_KV_ID_MISSING',
          502,
        );
      }
      return made;
    },
  });
  if (created) input.rollback?.createdKvNamespaces.push({ accountId: input.accountId, namespaceId: space.id, title: input.namespaceName });
  input.steps.push({
    name: 'kv-namespace',
    status: 'ok',
    message: `${created ? 'Created' : 'Using existing'} KV namespace ${input.namespaceName}.`,
    resourceId: space.id,
  });
  return { ...space, created };
}

export async function ensureR2Bucket(
  client: CloudflareApiClient,
  input: {
    readonly accountId: string;
    readonly bucketName: string;
    readonly steps: CloudflareProvisionStep[];
    readonly rollback?: ProvisionRollbackTracker | undefined;
  },
): Promise<EnsureR2BucketOutcome> {
  const { bucketName } = input;
  const { made: bucket, created } = await takeOrMake({
    kind: 'r2',
    name: bucketName,
    begun: input.rollback?.begun,
    find: async () => (await client.listR2Buckets(input.accountId)).find((b) => b.name === bucketName),
    make: () => client.createR2Bucket(input.accountId, bucketName),
  });
  if (created) input.rollback?.createdR2Buckets.push({ accountId: input.accountId, bucketName });
  input.steps.push({
    name: 'r2-bucket',
    status: 'ok',
    message: `${created ? 'Created' : 'Using existing'} R2 bucket ${bucketName}.`,
    resourceId: bucketName,
  });
  return { ...bucket, name: bucketName, created };
}

export async function ensureSecretsStore(
  client: CloudflareApiClient,
  input: {
    readonly accountId: string;
    readonly storeName: string;
    readonly configuredStoreId?: string | undefined;
    readonly steps: CloudflareProvisionStep[];
    readonly rollback?: ProvisionRollbackTracker | undefined;
  },
): Promise<EnsureSecretsStoreOutcome> {
  const configuredId = cleanString(input.configuredStoreId);
  if (configuredId) {
    const list = await client.listSecretsStores(input.accountId);
    const existing = list.find((s) => s.id === configuredId) ?? list.find((s) => s.name === input.storeName && s.id);
    input.steps.push(existing
      ? {
          name: 'secrets-store',
          status: 'ok',
          message: `Using existing Cloudflare Secrets Store ${existing.name || input.storeName}.`,
          resourceId: existing.id,
        }
      : {
          name: 'secrets-store',
          status: 'warning',
          message: `The Secrets Store ${configuredId} is used, though Cloudflare doesn't show it with this key.`,
          resourceId: configuredId,
        });
    return { ...(existing ?? { id: configuredId, name: input.storeName }), created: false, adopted: true };
  }

  try {
    const { made: store, created } = await takeOrMake({
      kind: 'secrets-store',
      name: input.storeName,
      begun: input.rollback?.begun,
      find: async () => (await client.listSecretsStores(input.accountId)).find((s) => s.name === input.storeName && s.id),
      make: async () => {
        const made = await client.createSecretsStore(input.accountId, input.storeName);
        if (!made.id) {
          throw new CloudflareControlPlaneError(
            `Cloudflare Secrets Store "${input.storeName}" did not return an id.`,
            'CLOUDFLARE_SECRETS_STORE_ID_MISSING',
            502,
          );
        }
        return made;
      },
    });
    if (created) input.rollback?.createdSecretsStores.push({ accountId: input.accountId, storeId: store.id, storeName: input.storeName });
    input.steps.push({
      name: 'secrets-store',
      status: 'ok',
      message: `${created ? 'Created' : 'Using existing'} Cloudflare Secrets Store ${input.storeName}.`,
      resourceId: store.id,
    });
    return { ...store, created, ...(created ? {} : { adopted: true }) };
  } catch (err) {
    if (!(err instanceof Error && err.message.toLowerCase().includes('maximum_stores_exceeded'))) throw err;
    const [only, ...others] = await client.listSecretsStores(input.accountId).catch(() => []);
    if (!only?.id || others.length > 0) throw err;
    input.steps.push({
      name: 'secrets-store',
      status: 'warning',
      message: `The Secrets Store ${only.name} is used, because there can't be another one in this account.`,
      resourceId: only.id,
    });
    return { ...only, created: false, adopted: true };
  }
}
