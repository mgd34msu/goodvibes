import { redactLocalText } from '@goodvibes/redaction';
import type { DnsLookupFn } from '@goodvibes/sandbox';
import type { CloudflareAccessJwtVerifier } from './access-client.ts';
import { CloudflareApiClient } from './client.ts';
import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
} from './constants.ts';
import { discoverAccounts, resolveZone } from './discovery.ts';
import { assertCloudflareSlug, cleanString } from './hostnames.ts';
import { type OperationalTokenStore, operationalTokenSignature } from './operational-token-record.ts';
import type { CloudflareStateStore } from './provisioned.ts';
import type { ProvisionRollbackTracker } from './resources.ts';
import {
  buildTokenPolicies,
  buildTokenRequirements,
  collectExtraCloudflareSecrets,
  extractVaultSecretKey,
  isOperationalTokenExpired,
  resolveApiToken,
  resolveComponents,
  resolvePermissionGroups,
  verifyCreatedTokenPolicies,
  type CloudflareTokenResolverContext,
} from './token-resolvers.ts';
import type { CloudflareTunnelConnector } from './tunnel-connector.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareControlPlaneConfig,
  type CloudflareFetchLike,
  type CloudflareOperationalTokenInput,
  type CloudflareOperationalTokenResult,
  type CloudflareSecretStorePort,
  type CloudflareValidateInput,
} from './types.ts';

export const ACCOUNT_SCOPED_CONFIG_RESET: Partial<CloudflareControlPlaneConfig> = {
  zoneId: '',
  zoneName: '',
  daemonHostname: '',
  workerHostname: '',
  workerSubdomain: '',
  workerBaseUrl: '',
  workerTokenRef: '',
  workerClientTokenRef: '',
  tunnelId: '',
  tunnelTokenRef: '',
  accessAppId: '',
  accessAppAud: '',
  accessTeamDomain: '',
  accessServiceTokenId: '',
  accessServiceTokenRef: '',
  kvNamespaceId: '',
  durableObjectNamespaceId: '',
  secretsStoreId: '',
};

export interface CloudflareManagerRuntimeContext {
  readonly state: CloudflareStateStore;
  readonly operationalTokens: OperationalTokenStore;
  readonly jwtVerifier: CloudflareAccessJwtVerifier;
  readonly connector: CloudflareTunnelConnector;
  readonly hasDb: boolean;
  readonly secretStore: CloudflareSecretStorePort | undefined;
  readonly fetchImpl: CloudflareFetchLike;
  readonly dnsLookupFn: DnsLookupFn | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly baseUrl: string | undefined;
  readonly allowEnvFallback: boolean;
  readonly getExtraSecrets: (() => readonly string[]) | undefined;
  readonly nowFn: () => number;
  readonly isDisposed: () => boolean;
}

export function buildTokenResolverContext(ctx: CloudflareManagerRuntimeContext): CloudflareTokenResolverContext {
  return {
    secretStore: ctx.secretStore,
    env: ctx.env,
    allowEnvFallback: ctx.allowEnvFallback,
    readConfig: () => ctx.state.readConfig(),
    readOperationalTokenRecord: () => ctx.operationalTokens.readRecord(),
    nowFn: ctx.nowFn,
  };
}

export async function createClientForToken(
  ctx: CloudflareManagerRuntimeContext,
  token: string,
  extra: readonly string[] = [],
  extraSecretsProvider?: () => readonly string[],
): Promise<{
  readonly client: CloudflareApiClient;
  readonly baseSecrets: readonly string[];
}> {
  const baseSecrets = await collectExtraCloudflareSecrets(buildTokenResolverContext(ctx), [token, ...extra]);
  const client = new CloudflareApiClient(token, {
    fetchImpl: ctx.fetchImpl,
    dnsLookupFn: ctx.dnsLookupFn,
    baseUrl: ctx.baseUrl,
    getExtraSecrets: () => [
      token,
      ...baseSecrets,
      ...(ctx.getExtraSecrets ? ctx.getExtraSecrets() : []),
      ...(extraSecretsProvider ? extraSecretsProvider() : []),
    ],
  });
  return { client, baseSecrets };
}

export async function createClientWithSecrets(
  ctx: CloudflareManagerRuntimeContext,
  input?: CloudflareValidateInput,
  extraSecretsProvider?: () => readonly string[],
): Promise<{
  readonly client: CloudflareApiClient;
  readonly tier: 'vault' | 'env' | 'inline';
  readonly baseSecrets: readonly string[];
}> {
  const resolved = await resolveApiToken(buildTokenResolverContext(ctx), input);
  if (!resolved.value || resolved.tier === 'missing') {
    throw new CloudflareControlPlaneError('CLOUDFLARE_API_TOKEN is not configured', 'CLOUDFLARE_TOKEN_MISSING', 400);
  }
  const { client, baseSecrets } = await createClientForToken(ctx, resolved.value, [], extraSecretsProvider);
  return { client, tier: resolved.tier, baseSecrets };
}

export function persistOperationalTokenConfig(
  ctx: CloudflareManagerRuntimeContext,
  config: CloudflareControlPlaneConfig,
  params: {
    readonly accountId: string;
    readonly zoneId?: string | undefined;
    readonly zoneName?: string | undefined;
    readonly apiTokenRef?: string | undefined;
  },
): void {
  const accountChanged = Boolean(config.accountId && config.accountId !== params.accountId);
  const clearStaleOpTokenRef =
    accountChanged && extractVaultSecretKey(config.apiTokenRef) === CLOUDFLARE_OPERATIONAL_TOKEN_KEY;
  ctx.state.updateConfig({
    ...(accountChanged ? ACCOUNT_SCOPED_CONFIG_RESET : {}),
    ...(clearStaleOpTokenRef ? { apiTokenRef: '' } : {}),
    ...(accountChanged ? { enabled: false } : {}),
    accountId: params.accountId,
    ...(params.zoneId ? { zoneId: params.zoneId } : {}),
    ...(params.zoneName ? { zoneName: params.zoneName } : {}),
    ...(params.apiTokenRef ? { apiTokenRef: params.apiTokenRef } : {}),
  });
}

export async function clearStaleAccountVaultSecrets(
  ctx: CloudflareManagerRuntimeContext,
  prevConfig: CloudflareControlPlaneConfig,
  options?: {
    readonly preserveKeys?: ReadonlySet<string> | undefined;
    readonly rollback?: ProvisionRollbackTracker | undefined;
  },
): Promise<void> {
  if (!ctx.secretStore?.delete) return;
  const preserve = options?.preserveKeys ?? new Set<string>();
  const staleKeys = new Set<string>([
    CLOUDFLARE_TUNNEL_TOKEN_KEY,
    CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
    CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
    CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  ]);
  for (const ref of [
    prevConfig.tunnelTokenRef,
    prevConfig.accessServiceTokenRef,
    prevConfig.workerTokenRef,
    prevConfig.workerClientTokenRef,
  ]) {
    const customKey = extractVaultSecretKey(ref);
    if (customKey) staleKeys.add(customKey);
  }
  for (const key of staleKeys) {
    if (preserve.has(key)) continue;
    if (options?.rollback && !options.rollback.vaultSecretBackups.some((e) => e.key === key)) {
      try {
        const prevRaw = await ctx.secretStore.get(key);
        if (typeof prevRaw === 'string') {
          options.rollback.vaultSecretBackups.push({ key, previousValue: prevRaw });
        }
      } catch {
        // best effort backup
      }
    }
    try {
      await ctx.secretStore.delete(key);
    } catch {
      // best effort cleanup of prior account vault secret
    }
  }
}

/**
 * Create (or reuse) a narrow-scoped operational Cloudflare API token using a temporary bootstrap token.
 * The raw token value is stored EXCLUSIVELY in vault `secretStore` (`GOODVIBES_CLOUDFLARE_OPERATIONAL_TOKEN`),
 * while only non-secret metadata (`tokenId`, `signature`, `apiTokenRef`) is saved in SQLite.
 */
export async function createOperationalTokenOperation(
  ctx: CloudflareManagerRuntimeContext,
  input: CloudflareOperationalTokenInput,
): Promise<CloudflareOperationalTokenResult> {
  const warnings: string[] = [];
  const mintedSecrets: string[] = [];
  const bootstrapToken = cleanString(input.bootstrapToken);
  const { client, baseSecrets } = bootstrapToken
    ? await createClientForToken(ctx, bootstrapToken, [], () => mintedSecrets)
    : await createClientWithSecrets(ctx, { accountId: input.accountId }, () => mintedSecrets);
  const currentOpSecrets = (): readonly string[] => [
    ...baseSecrets,
    ...(bootstrapToken ? [bootstrapToken] : []),
    ...mintedSecrets,
    ...(ctx.getExtraSecrets ? ctx.getExtraSecrets() : []),
  ];

  const components = resolveComponents(input.components);
  const requirements = buildTokenRequirements(components, false);
  const config = ctx.state.readConfig();

  const { selectedAccount } = await discoverAccounts(client, {
    accountId: input.accountId,
    configuredAccountId: config.accountId,
    warnings,
  });
  const rawAccountId = cleanString(input.accountId) || selectedAccount?.id || config.accountId;
  if (!rawAccountId) {
    throw new CloudflareControlPlaneError(
      'Cloudflare accountId is required to create an operational token.',
      'CLOUDFLARE_ACCOUNT_REQUIRED',
      400,
    );
  }
  const accountId = assertCloudflareSlug(rawAccountId, 'accountId');

  const sameAccountConfig = !config.accountId || config.accountId === accountId ? config : null;
  const zone = components.dns || cleanString(input.zoneId) || cleanString(input.zoneName)
    ? await resolveZone(client, {
        accountId,
        zoneId: input.zoneId,
        zoneName: input.zoneName,
        configuredZoneId: sameAccountConfig?.zoneId ?? '',
        configuredZoneName: sameAccountConfig?.zoneName ?? '',
        required: Boolean(components.dns),
      })
    : undefined;
  const zoneId = zone?.id || undefined;
  if (components.dns && !zoneId) {
    throw new CloudflareControlPlaneError(
      'Cloudflare zone is required when creating an operational token with DNS permissions.',
      'CLOUDFLARE_ZONE_REQUIRED',
      400,
    );
  }
  const signature = operationalTokenSignature(accountId, zoneId, components);

  const existingRecord = ctx.operationalTokens.readRecord();
  const existingExpired = isOperationalTokenExpired(existingRecord, ctx.nowFn());
  const requestedExpiresOn = cleanString(input.expiresOn);
  const expiresOnCompatible = (() => {
    if (!requestedExpiresOn) return true;
    if (!existingRecord?.expiresOn) return false;
    if (existingRecord.expiresOn === requestedExpiresOn) return true;
    const existingMs = Date.parse(existingRecord.expiresOn);
    const requestedMs = Date.parse(requestedExpiresOn);
    return Number.isFinite(existingMs) && Number.isFinite(requestedMs) && existingMs === requestedMs;
  })();
  if (
    input.reuse !== false
    && input.storeApiToken !== false
    && existingRecord
    && !existingExpired
    && existingRecord.signature === signature
    && expiresOnCompatible
  ) {
    const existingSecret = await ctx.operationalTokens.readSecret();
    if (existingSecret) {
      let tokenStillActive = false;
      try {
        const { client: verifyClient } = await createClientForToken(ctx, existingSecret);
        const verified = await verifyClient.verifyToken();
        const statusActive = verified.status.toLowerCase() === 'active';
        const idMatches = !verified.id || verified.id === existingRecord.tokenId;
        const remoteExpired = Boolean(
          verified.expiresOn
            && isOperationalTokenExpired({ ...existingRecord, expiresOn: verified.expiresOn }, ctx.nowFn()),
        );
        tokenStillActive = statusActive && idMatches && !remoteExpired;
      } catch {
        tokenStillActive = false;
      }

      if (tokenStillActive) {
        if (input.persistConfig !== false) {
          const accountChanged = Boolean(config.accountId && config.accountId !== accountId);
          persistOperationalTokenConfig(ctx, config, {
            accountId,
            zoneId,
            zoneName: zone?.name,
            apiTokenRef: existingRecord.apiTokenRef,
          });
          if (accountChanged) {
            await ctx.connector.stop().catch(() => {});
            await clearStaleAccountVaultSecrets(ctx, config);
          }
        }
        return {
          reused: true,
          tokenId: existingRecord.tokenId,
          tokenName: existingRecord.tokenName,
          accountId,
          ...(zoneId ? { zoneId } : {}),
          apiTokenRef: existingRecord.apiTokenRef,
          storedInVault: true,
          ...(input.returnGeneratedToken ? { token: existingSecret } : {}),
          requirements,
          warnings,
        };
      }
      warnings.push(
        `Cached operational token ${existingRecord.tokenId} is no longer active or failed verification; rotating to a fresh token.`,
      );
    }
  }

  const permissionGroups = await client.listPermissionGroups();
  const { resolved, missing } = resolvePermissionGroups(requirements, permissionGroups);
  if (missing.length > 0) {
    throw new CloudflareControlPlaneError(
      `Missing Cloudflare permission groups: ${missing.map((m) => `${m.scope}:${m.permission}`).join(', ')}`,
      'CLOUDFLARE_PERMISSION_GROUPS_MISSING',
      400,
    );
  }

  const policies = buildTokenPolicies(resolved, accountId, zoneId);
  const tokenName = cleanString(input.tokenName) || `goodvibes-operational-${accountId.slice(0, 8)}`;
  const created = await client.createUserToken({
    name: tokenName,
    policies,
    expiresOn: input.expiresOn,
  });
  if (created.value) {
    mintedSecrets.push(created.value);
  }

  let storedInVault = false;
  let apiTokenRef: string | undefined;
  let previousVaultSecret: string | null = null;
  let prevOpRecord: ReturnType<OperationalTokenStore['readRecord']> = null;
  let stateWriteAttempted = false;
  const restorePreviousVaultSecret = async (): Promise<void> => {
    if (!storedInVault) return;
    try {
      if (previousVaultSecret) {
        await ctx.operationalTokens.storeSecret(previousVaultSecret, CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
      } else {
        await ctx.operationalTokens.deleteSecret(CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
      }
    } catch {
      // best effort rollback
    }
  };

  try {
    if (input.storeApiToken !== false) {
      previousVaultSecret = await ctx.operationalTokens.readSecret(CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
    }

    verifyCreatedTokenPolicies(policies, created.policies);
    if (!created.id || !created.value) {
      throw new CloudflareControlPlaneError(
        'Cloudflare created operational token without id or token value.',
        'CLOUDFLARE_TOKEN_CREATE_FAILED',
        502,
      );
    }

    if (input.storeApiToken !== false) {
      const vaultRes = await ctx.operationalTokens.storeSecret(created.value, CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
      storedInVault = vaultRes.stored;
      if (storedInVault) {
        apiTokenRef = vaultRes.ref;
      } else if (!input.returnGeneratedToken) {
        throw new CloudflareControlPlaneError(
          'Operational token could not be stored in the GoodVibes secret vault and returnGeneratedToken is false.',
          'CLOUDFLARE_TOKEN_NOT_STORED',
          500,
        );
      }
    }

    prevOpRecord = ctx.operationalTokens.readRecord();
    stateWriteAttempted = true;
    ctx.state.runInTransaction(() => {
      if (storedInVault && apiTokenRef) {
        ctx.operationalTokens.writeRecord({
          version: 1,
          accountId,
          tokenId: created.id,
          tokenName: created.name,
          apiTokenRef,
          ...(zoneId ? { zoneId } : {}),
          signature,
          createdAt: ctx.nowFn(),
          ...(input.expiresOn ? { expiresOn: input.expiresOn } : {}),
        });
      }

      if (input.persistConfig !== false) {
        persistOperationalTokenConfig(ctx, config, {
          accountId,
          zoneId,
          zoneName: zone?.name,
          apiTokenRef: storedInVault && apiTokenRef ? apiTokenRef : undefined,
        });
      }
    });
  } catch (err) {
    if (stateWriteAttempted && !ctx.hasDb) {
      try {
        if (prevOpRecord) {
          ctx.operationalTokens.writeRecord({ ...prevOpRecord });
        } else {
          ctx.operationalTokens.clearRecord();
        }
      } catch {
        // best effort rollback
      }
    }
    await restorePreviousVaultSecret();
    if (created.id) {
      await client.revokeUserToken(created.id).catch(() => {});
    }
    const safeMsg = redactLocalText(
      err instanceof Error ? err.message : String(err),
      currentOpSecrets(),
    );
    if (err instanceof CloudflareControlPlaneError) {
      throw new CloudflareControlPlaneError(safeMsg, err.code, err.status);
    }
    throw new Error(safeMsg);
  }

  const accountChangedOnMint = Boolean(config.accountId && config.accountId !== accountId);
  if (input.persistConfig !== false && accountChangedOnMint) {
    await ctx.connector.stop().catch(() => {});
    await clearStaleAccountVaultSecrets(ctx, config);
  }

  let revokedPreviousTokenId: string | undefined;
  if (storedInVault && apiTokenRef && existingRecord && existingRecord.tokenId !== created.id) {
    try {
      await client.revokeUserToken(existingRecord.tokenId);
      revokedPreviousTokenId = existingRecord.tokenId;
    } catch (err) {
      const safeErr = redactLocalText(
        err instanceof Error ? err.message : String(err),
        currentOpSecrets(),
      );
      warnings.push(`Could not revoke previous operational token ${existingRecord.tokenId}: ${safeErr}`);
    }
  }

  return {
    reused: false,
    tokenId: created.id,
    tokenName: created.name,
    accountId,
    ...(zoneId ? { zoneId } : {}),
    ...(apiTokenRef ? { apiTokenRef } : {}),
    storedInVault,
    ...(revokedPreviousTokenId ? { revokedPreviousTokenId } : {}),
    ...(input.returnGeneratedToken ? { token: created.value } : {}),
    requirements,
    warnings,
  };
}
