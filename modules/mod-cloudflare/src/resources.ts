import { assertSafeServiceBaseUrl } from '@goodvibes/sandbox';
import {
  ACCESS_APP_NAME,
  ACCESS_SERVICE_TOKEN_NAME,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  DNS_RECORD_COMMENT,
} from './constants.ts';
import { CloudflareAccessManager, validateAccessPolicyInput } from './access-client.ts';
import type { CloudflareApiClient } from './client.ts';
import { assertValidHostname, cleanString, hostnameBelongsToZone, isPlaceholderHostname, normalizeHostname } from './hostnames.ts';
import { extractVaultSecretKey, formatVaultSecretRef } from './token-resolvers.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareAccessCredentials,
  type CloudflareAccessPolicyInput,
  type CloudflareDnsRecord,
  type CloudflareKvNamespaceRecord,
  type CloudflareProvisionStep,
  type CloudflareQueueRecord,
  type CloudflareR2BucketRecord,
  type CloudflareSecretStorePort,
  type CloudflareSecretsStoreRecord,
  type CloudflareTunnelIngressRule,
  type CloudflareTunnelRecord,
  type CloudflareZoneRecord,
} from './types.ts';

export interface VaultSecretRollbackEntry {
  readonly key: string;
  readonly previousValue: string | undefined;
}

export interface ProvisionRollbackTracker {
  createdTunnel?: { readonly accountId: string; readonly tunnelId: string } | undefined;
  readonly createdDnsRecords: Array<{ readonly zoneId: string; readonly recordId: string; readonly name: string }>;
  createdAccessApp?: { readonly accountId: string; readonly appId: string } | undefined;
  createdAccessServiceToken?: { readonly accountId: string; readonly tokenId: string } | undefined;
  readonly createdQueues: Array<{ readonly accountId: string; readonly queueId: string; readonly queueName: string }>;
  readonly createdKvNamespaces: Array<{ readonly accountId: string; readonly namespaceId: string; readonly title: string }>;
  readonly createdR2Buckets: Array<{ readonly accountId: string; readonly bucketName: string }>;
  readonly createdSecretsStores: Array<{ readonly accountId: string; readonly storeId: string; readonly storeName: string }>;
  readonly vaultSecretBackups: VaultSecretRollbackEntry[];
}

export function createRollbackTracker(): ProvisionRollbackTracker {
  return {
    createdDnsRecords: [],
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

  // Strict reverse creation order:
  // 1. Delete public DNS CNAME records FIRST (before stripping Zero Trust Access)
  let dnsRollbackFailed = false;
  for (const dns of [...tracker.createdDnsRecords].reverse()) {
    try {
      await client.deleteDnsRecord(dns.zoneId, dns.recordId);
      steps.push({
        name: 'rollback-dns-record',
        status: 'ok',
        message: `Rolled back DNS record ${dns.name}.`,
        resourceId: dns.recordId,
      });
    } catch (err) {
      dnsRollbackFailed = true;
      steps.push({
        name: 'rollback-dns-record',
        status: 'warning',
        message: `Failed to roll back DNS record ${dns.name}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 2. Remove Access application ONLY AFTER DNS deletion succeeded
  if (tracker.createdAccessApp) {
    if (dnsRollbackFailed) {
      steps.push({
        name: 'rollback-access-app',
        status: 'warning',
        message: `Withheld rolling back Access application ${tracker.createdAccessApp.appId} because DNS record rollback failed.`,
        resourceId: tracker.createdAccessApp.appId,
      });
    } else {
      try {
        await client.deleteAccessApplication(tracker.createdAccessApp.accountId, tracker.createdAccessApp.appId);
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
          message: `Failed to roll back Access application ${tracker.createdAccessApp.appId}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // 3. Remove Access service token
  if (tracker.createdAccessServiceToken) {
    try {
      await client.deleteAccessServiceToken(tracker.createdAccessServiceToken.accountId, tracker.createdAccessServiceToken.tokenId);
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
        message: `Failed to roll back Access service token ${tracker.createdAccessServiceToken.tokenId}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 4. Remove Zero Trust Tunnel
  if (tracker.createdTunnel) {
    try {
      await client.deleteTunnel(tracker.createdTunnel.accountId, tracker.createdTunnel.tunnelId);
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
        message: `Failed to roll back Zero Trust Tunnel ${tracker.createdTunnel.tunnelId}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const store of [...tracker.createdSecretsStores].reverse()) {
    try {
      await client.deleteSecretsStore(store.accountId, store.storeId);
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
        message: `Failed to roll back Secrets Store ${store.storeName}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const bucket of [...tracker.createdR2Buckets].reverse()) {
    try {
      await client.deleteR2Bucket(bucket.accountId, bucket.bucketName);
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
        message: `Failed to roll back R2 bucket ${bucket.bucketName}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const kv of [...tracker.createdKvNamespaces].reverse()) {
    try {
      await client.deleteKvNamespace(kv.accountId, kv.namespaceId);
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
        message: `Failed to roll back KV namespace ${kv.title}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  for (const queue of [...tracker.createdQueues].reverse()) {
    try {
      await client.deleteQueue(queue.accountId, queue.queueId);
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
        message: `Failed to roll back Queue ${queue.queueName}: ${err instanceof Error ? err.message : String(err)}`,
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
          message: `Failed to roll back vault secret ${entry.key}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  return steps;
}

export interface EnsureTunnelOutcome {
  readonly id: string;
  readonly name: string;
  readonly cnameTarget: string;
  readonly created: boolean;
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
    readonly tunnelId?: string | undefined;
    readonly daemonHostname?: string | undefined;
    readonly tunnelServiceUrl?: string | undefined;
    readonly tokenRef?: string | undefined;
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
      serviceUrl = assertSafeServiceBaseUrl(rawServiceUrl, 'tunnelServiceUrl');
    } catch (err) {
      throw new CloudflareControlPlaneError(
        err instanceof Error ? err.message : String(err),
        'CLOUDFLARE_INVALID_SERVICE_URL',
        400,
      );
    }
  }

  let tunnel: CloudflareTunnelRecord | undefined;
  let created = false;

  if (cleanString(input.tunnelId)) {
    tunnel = await client.getTunnel(input.accountId, cleanString(input.tunnelId));
    input.steps.push({
      name: 'zero-trust-tunnel',
      status: 'ok',
      message: `Using configured Zero Trust Tunnel ${tunnel.name || input.tunnelName}.`,
      resourceId: tunnel.id,
    });
  } else {
    const existing = await client.listTunnels(input.accountId, { name: input.tunnelName, isDeleted: false });
    tunnel = existing.find((t) => t.name === input.tunnelName && !t.deletedAt);
    if (!tunnel) {
      tunnel = await client.createTunnel({ accountId: input.accountId, name: input.tunnelName });
      created = true;
      if (input.rollback && tunnel.id) {
        input.rollback.createdTunnel = { accountId: input.accountId, tunnelId: tunnel.id };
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

  // Configure ingress rules while preserving other hostnames on reused tunnels
  const daemonHostname = cleanString(input.daemonHostname);
  if (daemonHostname && serviceUrl) {
    const validHost = assertValidHostname(daemonHostname, 'daemonHostname');
    const rule: CloudflareTunnelIngressRule = { hostname: validHost, service: serviceUrl };
    const catchAll: CloudflareTunnelIngressRule = { service: 'http_status:404' };
    let ingress: CloudflareTunnelIngressRule[] | undefined = [rule, catchAll];
    let warpRouting: { readonly enabled: boolean } | undefined;

    if (!created) {
      try {
        const currentCfg = await client.getTunnelConfiguration(input.accountId, tunnel.id);
        const isCatchAll = (r: CloudflareTunnelIngressRule): boolean => r.hostname === undefined && r.path === undefined;
        const others = currentCfg.ingress.filter((r) => !isCatchAll(r) && normalizeHostname(r.hostname) !== validHost);
        const existingFallback = currentCfg.ingress.find(isCatchAll) ?? catchAll;
        ingress = [...others, rule, existingFallback];
        warpRouting = currentCfg.warpRouting;
      } catch {
        ingress = undefined;
      }
    }

    if (ingress) {
      await client.updateTunnelConfiguration(input.accountId, tunnel.id, {
        ingress,
        ...(warpRouting ? { warpRouting } : {}),
      });
      input.steps.push({
        name: 'zero-trust-tunnel-config',
        status: 'ok',
        message: `Configured Tunnel ingress for ${validHost} -> ${serviceUrl}.`,
      });
    } else {
      input.steps.push({
        name: 'zero-trust-tunnel-config',
        status: 'warning',
        message: `Existing Tunnel ingress rules could not be read; left unchanged to avoid overwriting unrelated hostnames.`,
      });
    }
  } else {
    input.steps.push({
      name: 'zero-trust-tunnel-config',
      status: 'warning',
      message: 'Tunnel was provisioned without daemonHostname/tunnelServiceUrl; ingress rules were not updated.',
    });
  }

  const token = await client.getTunnelToken(input.accountId, tunnel.id);
  input.onSecret?.(token);
  let tokenRef: string | undefined = cleanString(input.tokenRef) || undefined;

  if (
    input.persist
    && input.secretStore
    && (created || !tokenRef || extractVaultSecretKey(tokenRef) === CLOUDFLARE_TUNNEL_TOKEN_KEY)
  ) {
    const prevRaw = await input.secretStore.get(CLOUDFLARE_TUNNEL_TOKEN_KEY);
    const previousValue = typeof prevRaw === 'string' ? prevRaw : undefined;
    await input.secretStore.set(CLOUDFLARE_TUNNEL_TOKEN_KEY, token, 'daemon-needed');
    if (input.rollback && !input.rollback.vaultSecretBackups.some((e) => e.key === CLOUDFLARE_TUNNEL_TOKEN_KEY)) {
      input.rollback.vaultSecretBackups.push({ key: CLOUDFLARE_TUNNEL_TOKEN_KEY, previousValue });
    }
    tokenRef = formatVaultSecretRef(CLOUDFLARE_TUNNEL_TOKEN_KEY);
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
      message: 'Vault storage skipped (persistConfig is false or no secretStore provided).',
    });
  }

  return {
    id: tunnel.id,
    name: tunnel.name || input.tunnelName,
    cnameTarget: `${tunnel.id}.cfargotunnel.com`,
    created,
    ...(serviceUrl ? { serviceUrl } : {}),
    ...(tokenRef ? { tokenRef } : {}),
    ...(input.returnGeneratedSecrets ? { token } : {}),
    connectorToken: token,
  };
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
): Promise<CloudflareDnsRecord | null> {
  const stepName = input.stepName ?? 'dns-cname';
  const hostname = assertValidHostname(input.hostname, 'DNS CNAME hostname');
  const existing = await client.listDnsRecords(input.zoneId, { type: 'CNAME', name: hostname });
  const match = existing.find((r) => normalizeHostname(r.name) === hostname && r.type === 'CNAME');

  if (match?.id) {
    if (normalizeHostname(match.content) === normalizeHostname(input.target) && match.proxied) {
      input.steps.push({
        name: stepName,
        status: 'ok',
        message: `Using existing CNAME ${hostname} -> ${input.target}.`,
        resourceId: match.id,
      });
      return match;
    }
    if (match.comment !== DNS_RECORD_COMMENT) {
      input.steps.push({
        name: stepName,
        status: 'warning',
        message: `A CNAME for ${hostname} already exists pointing at ${match.content} and was not created by GoodVibes, so it was left unchanged.`,
        resourceId: match.id,
      });
      return null;
    }
    const updated = await client.updateDnsRecord(input.zoneId, match.id, {
      type: 'CNAME',
      name: hostname,
      content: input.target,
      proxied: true,
      ttl: 1,
      comment: DNS_RECORD_COMMENT,
    });
    input.steps.push({
      name: stepName,
      status: 'ok',
      message: `Updated CNAME ${hostname} -> ${input.target}.`,
      resourceId: updated.id,
    });
    return updated;
  }

  const created = await client.createDnsRecord({
    zoneId: input.zoneId,
    type: 'CNAME',
    name: hostname,
    content: input.target,
    proxied: true,
    ttl: 1,
    comment: DNS_RECORD_COMMENT,
  });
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

export interface EnsureAccessOutcome {
  readonly appId?: string | undefined;
  readonly aud?: string | undefined;
  readonly serviceTokenId?: string | undefined;
  readonly serviceTokenRef?: string | undefined;
  readonly policyIds: readonly string[];
  readonly credentials?: CloudflareAccessCredentials | undefined;
  /** Internal secret captured so manager error/API redaction covers newly minted service token secrets even when `returnGeneratedSecrets` is false. */
  readonly generatedClientSecret?: string | undefined;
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
    readonly zone?: CloudflareZoneRecord | undefined;
    readonly persist: boolean;
    readonly returnGeneratedSecrets?: boolean | undefined;
    readonly secretStore?: CloudflareSecretStorePort | undefined;
    readonly steps: CloudflareProvisionStep[];
    readonly rollback?: ProvisionRollbackTracker | undefined;
    readonly onSecret?: ((secret: string) => void) | undefined;
  },
): Promise<EnsureAccessOutcome> {
  const accessMgr = new CloudflareAccessManager(client);

  // 1. Ensure service token
  let serviceToken = cleanString(input.accessServiceTokenId)
    ? { id: cleanString(input.accessServiceTokenId), name: ACCESS_SERVICE_TOKEN_NAME }
    : (await client.listAccessServiceTokens(input.accountId)).find((st) => st.name === ACCESS_SERVICE_TOKEN_NAME);

  let credentials: CloudflareAccessCredentials | undefined;
  if (!serviceToken) {
    const createdSt = await client.createAccessServiceToken(input.accountId, {
      name: ACCESS_SERVICE_TOKEN_NAME,
      duration: '8760h',
    });
    serviceToken = createdSt;
    if (input.rollback && createdSt.id) {
      input.rollback.createdAccessServiceToken = { accountId: input.accountId, tokenId: createdSt.id };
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

  let serviceTokenRef: string | undefined = cleanString(input.accessServiceTokenRef) || undefined;
  if (credentials && input.persist && input.secretStore) {
    const prevRaw = await input.secretStore.get(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY);
    const previousValue = typeof prevRaw === 'string' ? prevRaw : undefined;
    await input.secretStore.set(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, JSON.stringify(credentials), 'daemon-needed');
    if (input.rollback && !input.rollback.vaultSecretBackups.some((e) => e.key === CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY)) {
      input.rollback.vaultSecretBackups.push({ key: CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY, previousValue });
    }
    serviceTokenRef = formatVaultSecretRef(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY);
    input.steps.push({
      name: 'zero-trust-access-service-token-secret',
      status: 'ok',
      message: 'Stored Access service token credentials in the encrypted GoodVibes secret vault.',
    });
  } else if (credentials) {
    input.steps.push({
      name: 'zero-trust-access-service-token-secret',
      status: 'skipped',
      message: 'Access service token credentials were not persisted to vault.',
    });
  }

  const daemonHostname = cleanString(input.daemonHostname);
  if (!daemonHostname || !serviceToken.id) {
    input.steps.push({
      name: 'zero-trust-access-app',
      status: 'warning',
      message: 'Access application was skipped because daemonHostname or service token id is missing.',
    });
    return {
      serviceTokenId: serviceToken.id,
      ...(serviceTokenRef ? { serviceTokenRef } : {}),
      policyIds: [],
      ...(input.returnGeneratedSecrets && credentials ? { credentials } : {}),
      ...(credentials?.clientSecret ? { generatedClientSecret: credentials.clientSecret } : {}),
    };
  }
  if (!input.zone && isPlaceholderHostname(daemonHostname)) {
    input.steps.push({
      name: 'zero-trust-access-app',
      status: 'warning',
      message: `Access application skipped because ${daemonHostname} is a placeholder hostname.`,
    });
    return {
      serviceTokenId: serviceToken.id,
      ...(serviceTokenRef ? { serviceTokenRef } : {}),
      policyIds: [],
      ...(input.returnGeneratedSecrets && credentials ? { credentials } : {}),
      ...(credentials?.clientSecret ? { generatedClientSecret: credentials.clientSecret } : {}),
    };
  }
  if (input.zone && !hostnameBelongsToZone(daemonHostname, input.zone.name)) {
    input.steps.push({
      name: 'zero-trust-access-app',
      status: 'warning',
      message: `Access application skipped because ${daemonHostname} does not belong to zone ${input.zone.name}.`,
    });
    return {
      serviceTokenId: serviceToken.id,
      ...(serviceTokenRef ? { serviceTokenRef } : {}),
      policyIds: [],
      ...(input.returnGeneratedSecrets && credentials ? { credentials } : {}),
      ...(credentials?.clientSecret ? { generatedClientSecret: credentials.clientSecret } : {}),
    };
  }

  // 2. Build desired policies (service token non_identity + optional email/domain allow policies)
  const desiredPolicies: CloudflareAccessPolicyInput[] = [
    validateAccessPolicyInput({
      name: 'GoodVibes Service Token',
      decision: 'non_identity',
      precedence: 1,
      include: [{ service_token: { token_id: serviceToken.id } }],
    }),
  ];

  const identityRules = [
    ...(input.allowedEmails ?? []).map((email) => ({ email: { email } })),
    ...(input.allowedDomains ?? []).map((domain) => ({ email_domain: { domain } })),
  ];
  if (identityRules.length > 0) {
    desiredPolicies.push(
      validateAccessPolicyInput({
        name: 'GoodVibes Authorized Operators',
        decision: 'allow',
        precedence: 2,
        include: identityRules,
      }),
    );
  }
  for (const extra of input.policies ?? []) {
    desiredPolicies.push(validateAccessPolicyInput(extra));
  }

  // 3. Ensure Access App & Policies (never overwrite foreign apps!)
  const ensured = await accessMgr.ensureManagedApp(input.accountId, {
    domain: daemonHostname,
    appId: cleanString(input.accessAppId) || undefined,
    appName: ACCESS_APP_NAME,
    policies: desiredPolicies,
  });

  if (ensured.skippedForeignApp) {
    input.steps.push({
      name: 'zero-trust-access-app',
      status: 'warning',
      message: `An Access application named "${ensured.skippedForeignApp.name || 'unnamed'}" already protects ${daemonHostname} and was not created by GoodVibes, so it was left unchanged.`,
      resourceId: ensured.skippedForeignApp.id,
    });
    return {
      serviceTokenId: serviceToken.id,
      ...(serviceTokenRef ? { serviceTokenRef } : {}),
      policyIds: [],
      ...(input.returnGeneratedSecrets && credentials ? { credentials } : {}),
      ...(credentials?.clientSecret ? { generatedClientSecret: credentials.clientSecret } : {}),
    };
  }

  if (ensured.app && ensured.created && input.rollback) {
    input.rollback.createdAccessApp = { accountId: input.accountId, appId: ensured.app.id };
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
    ...(ensured.app?.aud ? { aud: ensured.app.aud } : {}),
    serviceTokenId: serviceToken.id,
    ...(serviceTokenRef ? { serviceTokenRef } : {}),
    policyIds: ensured.policies.map((p) => p.id),
    ...(input.returnGeneratedSecrets && credentials ? { credentials } : {}),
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
): Promise<CloudflareQueueRecord> {
  const existing = (await client.listQueues(input.accountId)).find((q) => q.queueName === input.queueName);
  if (existing && existing.queueId) {
    input.steps.push({
      name: input.stepName,
      status: 'ok',
      message: `Using existing Cloudflare Queue ${input.queueName}.`,
      resourceId: existing.queueId,
    });
    return existing;
  }

  try {
    const created = await client.createQueue(input.accountId, input.queueName);
    if (!created.queueId) {
      throw new CloudflareControlPlaneError(
        `Cloudflare Queue "${input.queueName}" did not include a queueId.`,
        'CLOUDFLARE_QUEUE_ID_MISSING',
        502,
      );
    }
    if (input.rollback) {
      input.rollback.createdQueues.push({
        accountId: input.accountId,
        queueId: created.queueId,
        queueName: created.queueName,
      });
    }
    input.steps.push({
      name: input.stepName,
      status: 'ok',
      message: `Created Cloudflare Queue ${input.queueName}.`,
      resourceId: created.queueId,
    });
    return created;
  } catch (err) {
    const recovered = (await client.listQueues(input.accountId).catch(() => [])).find(
      (q) => q.queueName === input.queueName && q.queueId,
    );
    if (recovered) {
      input.steps.push({
        name: input.stepName,
        status: 'ok',
        message: `Using existing Cloudflare Queue ${input.queueName} after create retry.`,
        resourceId: recovered.queueId,
      });
      return recovered;
    }
    throw err;
  }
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
): Promise<CloudflareKvNamespaceRecord> {
  const configuredId = cleanString(input.configuredNamespaceId);
  const list = await client.listKvNamespaces(input.accountId);
  const existing = list.find(
    (ns) => ns.title === input.namespaceName || (configuredId.length > 0 && ns.id === configuredId),
  );
  if (existing && existing.id) {
    input.steps.push({
      name: 'kv-namespace',
      status: 'ok',
      message: `Using existing KV namespace ${existing.title || input.namespaceName}.`,
      resourceId: existing.id,
    });
    return existing;
  }

  if (configuredId) {
    input.steps.push({
      name: 'kv-namespace',
      status: 'warning',
      message: `Using configured KV namespace id ${configuredId}; it was not visible during account discovery.`,
      resourceId: configuredId,
    });
    return { id: configuredId, title: input.namespaceName };
  }

  try {
    const created = await client.createKvNamespace(input.accountId, input.namespaceName);
    if (!created.id) {
      throw new CloudflareControlPlaneError(
        `Cloudflare KV namespace "${input.namespaceName}" did not include an id.`,
        'CLOUDFLARE_KV_ID_MISSING',
        502,
      );
    }
    if (input.rollback) {
      input.rollback.createdKvNamespaces.push({
        accountId: input.accountId,
        namespaceId: created.id,
        title: created.title,
      });
    }
    input.steps.push({
      name: 'kv-namespace',
      status: 'ok',
      message: `Created KV namespace ${input.namespaceName}.`,
      resourceId: created.id,
    });
    return created;
  } catch (err) {
    const recovered = (await client.listKvNamespaces(input.accountId).catch(() => [])).find(
      (ns) => (ns.title === input.namespaceName || (configuredId.length > 0 && ns.id === configuredId)) && ns.id,
    );
    if (recovered) {
      input.steps.push({
        name: 'kv-namespace',
        status: 'ok',
        message: `Using existing KV namespace ${recovered.title || input.namespaceName} after create retry.`,
        resourceId: recovered.id,
      });
      return recovered;
    }
    throw err;
  }
}

export async function ensureR2Bucket(
  client: CloudflareApiClient,
  input: {
    readonly accountId: string;
    readonly bucketName: string;
    readonly steps: CloudflareProvisionStep[];
    readonly rollback?: ProvisionRollbackTracker | undefined;
  },
): Promise<CloudflareR2BucketRecord> {
  const existing = (await client.listR2Buckets(input.accountId)).find((b) => b.name === input.bucketName);
  if (existing && existing.name) {
    input.steps.push({
      name: 'r2-bucket',
      status: 'ok',
      message: `Using existing R2 bucket ${existing.name}.`,
      resourceId: existing.name,
    });
    return existing;
  }

  try {
    const created = await client.createR2Bucket(input.accountId, input.bucketName);
    const name = created.name || input.bucketName;
    if (input.rollback) {
      input.rollback.createdR2Buckets.push({ accountId: input.accountId, bucketName: name });
    }
    input.steps.push({
      name: 'r2-bucket',
      status: 'ok',
      message: `Created R2 bucket ${name}.`,
      resourceId: name,
    });
    return { ...created, name };
  } catch (err) {
    const recovered = (await client.listR2Buckets(input.accountId).catch(() => [])).find(
      (b) => b.name === input.bucketName,
    );
    if (recovered) {
      input.steps.push({
        name: 'r2-bucket',
        status: 'ok',
        message: `Using existing R2 bucket ${recovered.name} after create retry.`,
        resourceId: recovered.name,
      });
      return recovered;
    }
    throw err;
  }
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
): Promise<CloudflareSecretsStoreRecord> {
  const configuredId = cleanString(input.configuredStoreId);
  const existing = (await client.listSecretsStores(input.accountId)).find(
    (s) => s.name === input.storeName || (configuredId.length > 0 && s.id === configuredId),
  );
  if (existing && existing.id) {
    input.steps.push({
      name: 'secrets-store',
      status: 'ok',
      message: `Using existing Cloudflare Secrets Store ${existing.name || input.storeName}.`,
      resourceId: existing.id,
    });
    return existing;
  }

  if (configuredId) {
    input.steps.push({
      name: 'secrets-store',
      status: 'warning',
      message: `Using configured Cloudflare Secrets Store id ${configuredId}; it was not visible during account discovery.`,
      resourceId: configuredId,
    });
    return { id: configuredId, name: input.storeName };
  }

  try {
    const created = await client.createSecretsStore(input.accountId, input.storeName);
    if (!created.id) {
      throw new CloudflareControlPlaneError(
        `Cloudflare Secrets Store "${input.storeName}" did not return an id.`,
        'CLOUDFLARE_SECRETS_STORE_ID_MISSING',
        502,
      );
    }
    if (input.rollback) {
      input.rollback.createdSecretsStores.push({
        accountId: input.accountId,
        storeId: created.id,
        storeName: created.name,
      });
    }
    input.steps.push({
      name: 'secrets-store',
      status: 'ok',
      message: `Created Cloudflare Secrets Store ${created.name}.`,
      resourceId: created.id,
    });
    return created;
  } catch (err) {
    const stores = await client.listSecretsStores(input.accountId).catch(() => []);
    const exact = stores.find(
      (s) => (s.name === input.storeName || (configuredId.length > 0 && s.id === configuredId)) && s.id,
    );
    const maxExceeded =
      err instanceof Error && err.message.toLowerCase().includes('maximum_stores_exceeded') && stores.length === 1
        ? stores[0]
        : undefined;
    const recovered = exact ?? maxExceeded;
    if (recovered && recovered.id) {
      input.steps.push({
        name: 'secrets-store',
        status: recovered.name === input.storeName ? 'ok' : 'warning',
        message: `Using existing Cloudflare Secrets Store ${recovered.name} after create retry.`,
        resourceId: recovered.id,
      });
      return recovered;
    }
    throw err;
  }
}
