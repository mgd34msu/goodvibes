import { redactLocalText } from '@goodvibes/redaction';
import type { DnsLookupFn } from '@goodvibes/sandbox';
import type { CloudflareAccessJwtVerifier } from './access-client.ts';
import { cameUpSince, noting } from './pending-resources.ts';
import { CloudflareApiClient } from './client.ts';
import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
} from './constants.ts';
import { discoverAccounts, resolveZone } from './discovery.ts';
import { deleteEarlierKey, earlierKeys } from './stale-tokens.ts';
import { assertCloudflareSlug, cleanString } from './hostnames.ts';
import { freeKeyName, makeKey, onlyNew } from './idempotent-create.ts';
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
  accessTeamFound: '',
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
  /** Where GoodVibes is reached on its computer. */
  readonly getLocalUrl: (() => string) | undefined;
  /** What the computer GoodVibes is on is called. */
  readonly computer: string;
  readonly nowFn: () => number;
  readonly isDisposed: () => boolean;
  /** Ends the requests under way when Cloudflare is switched off in GoodVibes, or GoodVibes stops. */
  readonly stop: AbortSignal;
}

/** What 4.7.1 proposed at every port, and kept. */
const FORMER_TARGET = 'http://127.0.0.1:4878';

/** Where the tunnel leads to: the address that was chosen for it, or else where GoodVibes is on its computer. */
export function tunnelTarget({ state, getLocalUrl }: Pick<CloudflareManagerRuntimeContext, 'state' | 'getLocalUrl'>): string {
  const { daemonBaseUrl, isBaseUrlChosen } = state.readConfig();
  const chosen = isBaseUrlChosen || daemonBaseUrl !== FORMER_TARGET ? cleanString(daemonBaseUrl) : '';
  return chosen || (getLocalUrl?.() ?? daemonBaseUrl);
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
    stop: ctx.stop,
    onName: (id, name) => ctx.state.seeName(id, name),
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
    throw new CloudflareControlPlaneError('GoodVibes has no key for Cloudflare yet.', 'CLOUDFLARE_TOKEN_MISSING', 400);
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

  const { accounts, selectedAccount } = await discoverAccounts(client, {
    accountId: input.accountId,
    configuredAccountId: config.accountId,
    warnings,
  });
  ctx.state.noteAccounts(accounts);
  const rawAccountId = cleanString(input.accountId) || selectedAccount?.id || config.accountId;
  if (!rawAccountId) {
    throw new CloudflareControlPlaneError(
      'Choose the account at Cloudflare first.',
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
      'Choose the domain first.',
      'CLOUDFLARE_ZONE_REQUIRED',
      400,
    );
  }
  const signatureWith = (rights: typeof requirements): string => operationalTokenSignature(accountId, zoneId, components, rights);
  let rightsToGive: Promise<ReturnType<typeof resolvePermissionGroups>> | undefined;
  const findRights = () => (rightsToGive ??= client.listPermissionGroups().then((groups) => resolvePermissionGroups(requirements, groups)));
  /** Whether a key has all rights that Cloudflare has to give now. */
  const hasAllRights = async (signature: string): Promise<boolean> => {
    if (signature === signatureWith(requirements)) return true;
    const { missing } = await findRights();
    return missing.length > 0 && signature === signatureWith(requirements.filter((right) => !missing.includes(right)));
  };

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
    && expiresOnCompatible
    && await hasAllRights(existingRecord.signature)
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
            ctx.state.noteTunnel(false);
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
        'The earlier key of GoodVibes no longer worked at Cloudflare, so it got a new one.',
      );
    }
  }

  const [{ resolved, missing }, keysBefore] = await Promise.all([
    findRights(),
    client.readUserTokens().catch(() => undefined),
  ]);
  const unknown = missing.filter(({ isOptional }) => !isOptional);
  if (unknown.length > 0) {
    throw new CloudflareControlPlaneError(
      `Cloudflare doesn't know these rights: ${unknown.map((m) => m.permission).join(', ')}.`,
      'CLOUDFLARE_PERMISSION_GROUPS_MISSING',
      400,
    );
  }

  const tokenName = cleanString(input.tokenName)
    || freeKeyName(`goodvibes-operational-${accountId.slice(0, 8)}`, (keysBefore ?? []).map((key) => key.name), ctx.nowFn());
  const begun = ctx.state.begunIn(accountId);
  // The value of one that an earlier time made and did not save is lost, so it is of no use.
  const lostKeys = (keysBefore ?? []).filter((key) => key.id !== existingRecord?.tokenId && begun.isLost('key', key));
  const unclearKeys = keysBefore ? begun.unclear('key') : [];
  const others = (keysBefore ?? []).filter((key) => key.name === tokenName).map(({ id }) => id);
  // Without the list it isn't known which of this name are the user's own, so nothing is noted that would be deleted by its name.
  const createWith = (policies: ReturnType<typeof buildTokenPolicies>) => noting(keysBefore && begun, { kind: 'key', name: tokenName, ...(others.length > 0 ? { others } : {}) }, () => makeKey({
    what: `key "${tokenName}"`,
    make: async () => {
      const made = await client.createUserToken({ name: tokenName, policies, expiresOn: input.expiresOn });
      if (!made.id || !made.value) {
        throw new CloudflareControlPlaneError(
          'Cloudflare made a key for GoodVibes and did not give it out.',
          'CLOUDFLARE_TOKEN_CREATE_FAILED',
          502,
        );
      }
      return { ...made, value: made.value };
    },
    find: async () => {
      if (!keysBefore) throw new Error('It is not known which keys there were before.');
      return onlyNew((await client.readUserTokens()).filter((key) => key.name === tokenName), keysBefore, tokenName);
    },
    remove: (id) => client.revokeUserToken(id),
  }));
  const optional = requirements.filter((right) => right.isOptional && !missing.includes(right));
  /** A token may give none that it lacks itself, so what a key can do without is left out then: one of them, or all. */
  const createWithout = async (
    left: typeof requirements, ...next: readonly (typeof requirements)[]
  ): Promise<{ readonly made: Awaited<ReturnType<typeof createWith>>; readonly given: ReturnType<typeof buildTokenPolicies>; readonly refused: typeof requirements }> => {
    const given = buildTokenPolicies(resolved.filter(({ requirement }) => !left.includes(requirement)), accountId, zoneId);
    try {
      return { made: await createWith(given), given, refused: left };
    } catch (err) {
      const isRefused = err instanceof CloudflareControlPlaneError && [400, 401, 403].includes(err.status);
      const [following, ...rest] = next;
      if (!isRefused || !following) throw err;
      return createWithout(following, ...rest);
    }
  };
  const { made: created, given: policies, refused } = await createWithout(
    [], ...(optional.length > 1 ? optional.map((right) => [right]) : []), ...(optional.length > 0 ? [optional] : []),
  );
  const lacking = [...missing, ...refused];
  const rights = requirements.filter((right) => !lacking.includes(right));
  if (lacking.length > 0) {
    warnings.push(`Cloudflare gave it all rights but these: ${lacking.map(({ permission, reason }) => `${permission} (${reason})`).join(', ')}.`);
  }
  mintedSecrets.push(created.value);
  const replaced = existingRecord && existingRecord.tokenId !== created.id ? existingRecord : undefined;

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

    if (input.storeApiToken !== false) {
      const vaultRes = await ctx.operationalTokens.storeSecret(created.value, CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
      storedInVault = vaultRes.stored;
      if (storedInVault) {
        apiTokenRef = vaultRes.ref;
      } else if (!input.returnGeneratedToken) {
        throw new CloudflareControlPlaneError(
          'The key for GoodVibes was made at Cloudflare, but could not be saved here.',
          'CLOUDFLARE_TOKEN_NOT_STORED',
          500,
        );
      }
    }

    prevOpRecord = ctx.operationalTokens.readRecord();
    stateWriteAttempted = true;
    ctx.state.runInTransaction(() => {
      if (storedInVault && apiTokenRef) {
        // Noted along with it, so that the earlier one isn't forgotten when it can't be deleted.
        if (replaced) ctx.state.begunIn(replaced.accountId).addEarlierKey(replaced.tokenId, replaced.tokenName);
        ctx.operationalTokens.writeRecord({
          version: 1,
          accountId,
          tokenId: created.id,
          tokenName: created.name,
          apiTokenRef,
          ...(zoneId ? { zoneId } : {}),
          signature: signatureWith(rights),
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
      begun.settle();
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
    const isGone = await client.revokeUserToken(created.id).then(() => true, () => false);
    if (isGone && keysBefore) begun.drop('key', tokenName, others);
    const whatHappened = (err instanceof Error ? err.message : String(err)).replace(/\.$/, '');
    const safeMsg = redactLocalText(
      `${whatHappened}. ${isGone
        ? 'The new key was deleted at Cloudflare again.'
        : `The new key "${tokenName}" could not be deleted at Cloudflare again. ${keysBefore ? 'GoodVibes tries that once more when you make another one.' : 'Delete it there.'}`}`,
      currentOpSecrets(),
    );
    if (err instanceof CloudflareControlPlaneError) {
      throw new CloudflareControlPlaneError(safeMsg, err.code, err.status);
    }
    throw new Error(safeMsg);
  }

  const accountChangedOnMint = Boolean(config.accountId && config.accountId !== accountId);
  if (input.persistConfig !== false && accountChangedOnMint) {
    ctx.state.noteTunnel(false);
    await ctx.connector.stop().catch(() => {});
    await clearStaleAccountVaultSecrets(ctx, config);
  }

  const lateKeys = await cameUpSince(begun, unclearKeys, { seen: [...keysBefore ?? [], created], list: () => client.readUserTokens() });
  for (const { id, name } of [...lostKeys, ...lateKeys]) {
    try {
      await client.revokeUserToken(id);
      begun.drop('key', name);
    } catch (err) {
      const safeErr = redactLocalText(err instanceof Error ? err.message : String(err), currentOpSecrets());
      warnings.push(`The key "${name}" is no longer used, but could not be deleted at Cloudflare: ${safeErr}`);
    }
  }

  let revokedPreviousTokenId: string | undefined;
  for (const key of earlierKeys(ctx)) {
    const isReplaced = key.earlierId === replaced?.tokenId;
    const { status, message, isDeleted } = await deleteEarlierKey(ctx, key, {
      client,
      ...(isReplaced && previousVaultSecret ? { value: previousVaultSecret } : {}),
      errorText: (err) => redactLocalText(err instanceof Error ? err.message : String(err), currentOpSecrets()),
    });
    if (isDeleted && isReplaced) revokedPreviousTokenId = key.earlierId;
    if (status === 'warning') warnings.push(message);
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
