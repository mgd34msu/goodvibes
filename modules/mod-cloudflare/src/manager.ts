import type { Database } from 'bun:sqlite';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  ACCESS_APP_NAME,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_BASE_URL,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_VAULT_SECRET_KEYS,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
  DEFAULT_CLOUDFLARE_CONFIG,
  DNS_RECORD_COMMENT,
  WORKER_OPERATOR_TOKEN_SECRET,
} from './constants.ts';
import { CloudflareAccessJwtVerifier, CloudflareAccessManager, restoreAccessApplicationState } from './access-client.ts';
import { CloudflareApiClient } from './client.ts';
import { discoverAccountResources, discoverAccounts, resolveZone } from './discovery.ts';
import {
  assertCloudflareSlug,
  assertValidAccessTeamDomain,
  assertValidHostname,
  cleanString,
  normalizeHostname,
  normalizeProvisionHostnames,
} from './hostnames.ts';
import { OperationalTokenStore, operationalTokenSignature } from './operational-token-record.ts';
import { CloudflareStateStore, describeDeployedResources } from './provisioned.ts';
import {
  configureTunnelIngress,
  createRollbackTracker,
  ensureAccess,
  ensureCnameRecord,
  ensureKvNamespace,
  ensureQueue,
  ensureR2Bucket,
  ensureSecretsStore,
  ensureTunnel,
  normalizeTunnelIngressForRestore,
  persistAccessServiceTokenToVault,
  persistTunnelTokenToVault,
  rollbackProvisionedResources,
  type ProvisionRollbackTracker,
} from './resources.ts';
import {
  buildTokenPolicies,
  buildTokenRequirements,
  collectExtraCloudflareSecrets,
  extractVaultSecretKey,
  isOperationalTokenExpired,
  resolveApiToken,
  resolveComponents,
  resolvePermissionGroups,
  resolveTunnelToken,
  resolveWorkerClientToken,
  resolveWorkerOperatorToken,
  verifyCreatedTokenPolicies,
  type CloudflareTokenResolverContext,
} from './token-resolvers.ts';
import { CloudflareTunnelConnector, type CloudflareTunnelConnectorOptions } from './tunnel-connector.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareAccessJwtVerifyResult,
  type CloudflareControlPlaneConfig,
  type CloudflareControlPlaneStatus,
  type CloudflareDisableInput,
  type CloudflareDisableResult,
  type CloudflareDiscoverInput,
  type CloudflareDiscoverResult,
  type CloudflareDnsRecord,
  type CloudflareFetchLike,
  type CloudflareOperationalTokenInput,
  type CloudflareOperationalTokenResult,
  type CloudflareProvisionInput,
  type CloudflareProvisionResult,
  type CloudflareProvisionStep,
  type CloudflareSecretStorePort,
  type CloudflareTokenRequirementsInput,
  type CloudflareTokenRequirementsResult,
  type CloudflareTunnelConnectorStatus,
  type CloudflareValidateInput,
  type CloudflareValidateResult,
  type CloudflareVerifyInput,
  type CloudflareVerifyResult,
} from './types.ts';

const ACCOUNT_SCOPED_CONFIG_RESET: Partial<CloudflareControlPlaneConfig> = {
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

export interface CloudflareManagerOptions {
  readonly db?: Database | undefined;
  readonly secretStore?: CloudflareSecretStorePort | undefined;
  readonly fetchImpl?: CloudflareFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly baseUrl?: string | undefined;
  readonly allowEnvFallback?: boolean | undefined;
  readonly connectorOptions?: CloudflareTunnelConnectorOptions | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly nowFn?: (() => number) | undefined;
}

export class CloudflareControlPlaneManager {
  readonly state: CloudflareStateStore;
  readonly operationalTokens: OperationalTokenStore;
  readonly jwtVerifier: CloudflareAccessJwtVerifier;
  readonly connector: CloudflareTunnelConnector;

  private readonly hasDb: boolean;
  private readonly secretStore: CloudflareSecretStorePort | undefined;
  private readonly fetchImpl: CloudflareFetchLike;
  private readonly dnsLookupFn: DnsLookupFn | undefined;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly baseUrl: string | undefined;
  private readonly allowEnvFallback: boolean;
  private readonly getExtraSecrets: (() => readonly string[]) | undefined;
  private readonly nowFn: () => number;
  private writeChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: CloudflareManagerOptions = {}) {
    this.hasDb = options.db !== undefined;
    this.state = new CloudflareStateStore(options.db);
    this.secretStore = options.secretStore;
    this.operationalTokens = new OperationalTokenStore(options.db, options.secretStore);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.dnsLookupFn = options.dnsLookupFn;
    this.env = options.env ?? process.env;
    this.baseUrl = options.baseUrl ?? this.env['CLOUDFLARE_API_BASE']?.trim() ?? CLOUDFLARE_API_BASE_URL;
    this.allowEnvFallback = options.allowEnvFallback ?? true;
    this.getExtraSecrets = options.getExtraSecrets;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.jwtVerifier = new CloudflareAccessJwtVerifier({
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
      nowFn: this.nowFn,
    });
    this.connector = new CloudflareTunnelConnector({
      baseEnv: this.env,
      ...options.connectorOptions,
    });
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private tokenCtx(): CloudflareTokenResolverContext {
    return {
      secretStore: this.secretStore,
      env: this.env,
      allowEnvFallback: this.allowEnvFallback,
      readConfig: () => this.state.readConfig(),
      readOperationalTokenRecord: () => this.operationalTokens.readRecord(),
      nowFn: this.nowFn,
    };
  }

  private async createClientWithSecrets(
    input?: CloudflareValidateInput,
    extraSecretsProvider?: () => readonly string[],
  ): Promise<{
    readonly client: CloudflareApiClient;
    readonly tier: 'vault' | 'env' | 'inline';
    readonly baseSecrets: readonly string[];
  }> {
    const resolved = await resolveApiToken(this.tokenCtx(), input);
    if (!resolved.value || resolved.tier === 'missing') {
      throw new CloudflareControlPlaneError('CLOUDFLARE_API_TOKEN is not configured', 'CLOUDFLARE_TOKEN_MISSING', 400);
    }
    const { client, baseSecrets } = await this.createClientForToken(resolved.value, [], extraSecretsProvider);
    return { client, tier: resolved.tier, baseSecrets };
  }

  async createClient(
    input?: CloudflareValidateInput,
    extraSecretsProvider?: () => readonly string[],
  ): Promise<{
    readonly client: CloudflareApiClient;
    readonly tier: 'vault' | 'env' | 'inline';
  }> {
    const { client, tier } = await this.createClientWithSecrets(input, extraSecretsProvider);
    return { client, tier };
  }

  private async createClientForToken(
    token: string,
    extra: readonly string[] = [],
    extraSecretsProvider?: () => readonly string[],
  ): Promise<{
    readonly client: CloudflareApiClient;
    readonly baseSecrets: readonly string[];
  }> {
    const baseSecrets = await collectExtraCloudflareSecrets(this.tokenCtx(), [token, ...extra]);
    const client = new CloudflareApiClient(token, {
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
      baseUrl: this.baseUrl,
      getExtraSecrets: () => [
        token,
        ...baseSecrets,
        ...(this.getExtraSecrets ? this.getExtraSecrets() : []),
        ...(extraSecretsProvider ? extraSecretsProvider() : []),
      ],
    });
    return { client, baseSecrets };
  }

  getTokenRequirements(input?: CloudflareTokenRequirementsInput): CloudflareTokenRequirementsResult {
    const components = resolveComponents(input?.components);
    const requirements = buildTokenRequirements(components, Boolean(input?.includeBootstrap));
    return { components, requirements };
  }

  async status(): Promise<CloudflareControlPlaneStatus> {
    const config = this.state.readConfig();
    const provisioned = this.state.readProvisioned();
    const record = provisioned && provisioned.accountId === config.accountId ? provisioned : null;
    const [apiToken, opSecret, workerToken, workerClientToken] = await Promise.all([
      resolveApiToken(this.tokenCtx(), { accountId: config.accountId }),
      this.operationalTokens.readSecret(),
      resolveWorkerOperatorToken(this.tokenCtx()),
      resolveWorkerClientToken(this.tokenCtx()),
    ]);
    const connectorStatus = this.connector.status();
    const opRecord = this.operationalTokens.readRecord();
    const opMatchesAccount = !opRecord || !config.accountId || opRecord.accountId === config.accountId;
    const opExpired = isOperationalTokenExpired(opRecord, this.nowFn());

    const configured = {
      accountId: config.accountId.length > 0,
      apiToken: apiToken.value !== null,
      operationalToken: opSecret !== null && opMatchesAccount && !opExpired,
      zone: config.zoneId.length > 0 || config.zoneName.length > 0,
      workerName: Boolean(record?.worker),
      daemonBaseUrl: config.daemonBaseUrl.length > 0,
      daemonHostname: config.daemonHostname.length > 0,
      workerBaseUrl: config.workerBaseUrl.length > 0,
      workerHostname: config.workerHostname.length > 0,
      queueName: Boolean(record?.queues?.queueId),
      deadLetterQueueName: Boolean(record?.queues?.deadLetterQueueId),
      workerToken: workerToken.value !== null,
      workerClientToken: workerClientToken.value !== null,
      tunnel: Boolean(record?.tunnel?.id),
      access: Boolean(record?.access?.appId),
      kv: Boolean(record?.kv?.namespaceId),
      durableObjects: Boolean(record?.durableObjects),
      r2: Boolean(record?.r2?.bucketName),
      secretsStore: Boolean(record?.secretsStore?.storeId),
    };

    const warnings: string[] = [];
    if (
      opRecord
      && opMatchesAccount
      && opExpired
      && (opSecret !== null || extractVaultSecretKey(config.apiTokenRef) === CLOUDFLARE_OPERATIONAL_TOKEN_KEY)
    ) {
      warnings.push(
        `Cloudflare operational token (${opRecord.tokenId}) expired on ${opRecord.expiresOn}; mint a new operational token or configure a fallback API token.`,
      );
    }
    if (config.enabled && !configured.apiToken) {
      warnings.push('Cloudflare is enabled but no API token is configured.');
    }
    if (configured.tunnel && connectorStatus.state !== 'connected') {
      warnings.push(`Cloudflare Tunnel connector is ${connectorStatus.state}: ${connectorStatus.detail}`);
    }
    const statusActiveHost = normalizeHostname(record?.tunnel?.hostname || config.daemonHostname || '');
    const statusAccessHost = normalizeHostname(record?.access?.hostname || '');
    if (record?.access?.appId && statusActiveHost && statusAccessHost && statusAccessHost !== statusActiveHost) {
      warnings.push(
        `Cloudflare Access application (${record.access.appId}) protects ${statusAccessHost}, which does not match active daemon hostname ${statusActiveHost}.`,
      );
    }

    const ready =
      config.enabled
      && configured.accountId
      && configured.apiToken
      && (!configured.tunnel || connectorStatus.state === 'connected');

    return {
      enabled: config.enabled,
      ready,
      credentialTier: apiToken.tier,
      configured,
      config,
      warnings,
      deployed: describeDeployedResources(record),
      tunnelConnector: connectorStatus,
    };
  }

  async validate(input?: CloudflareValidateInput): Promise<CloudflareValidateResult> {
    const warnings: string[] = [];
    const { client, tier } = await this.createClient(input);
    const verified = await client.verifyToken();
    const { accounts, selectedAccount } = await discoverAccounts(client, {
      accountId: input?.accountId,
      configuredAccountId: this.state.readConfig().accountId,
      warnings,
    });
    return {
      valid: verified.status === 'active',
      tokenStatus: verified.status,
      credentialTier: tier,
      accounts,
      ...(selectedAccount ? { selectedAccount } : {}),
      warnings,
    };
  }

  async discover(input?: CloudflareDiscoverInput): Promise<CloudflareDiscoverResult> {
    const { client } = await this.createClient(input);
    const config = this.state.readConfig();
    return discoverAccountResources(client, {
      accountId: input?.accountId,
      configuredAccountId: config.accountId,
      zoneId: input?.zoneId,
      zoneName: input?.zoneName,
      configuredZoneId: config.zoneId,
      configuredZoneName: config.zoneName,
      includeResources: input?.includeResources,
    });
  }

  private persistOperationalTokenConfig(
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
    this.state.updateConfig({
      ...(accountChanged ? ACCOUNT_SCOPED_CONFIG_RESET : {}),
      ...(clearStaleOpTokenRef ? { apiTokenRef: '' } : {}),
      ...(accountChanged ? { enabled: false } : {}),
      accountId: params.accountId,
      ...(params.zoneId ? { zoneId: params.zoneId } : {}),
      ...(params.zoneName ? { zoneName: params.zoneName } : {}),
      ...(params.apiTokenRef ? { apiTokenRef: params.apiTokenRef } : {}),
    });
  }

  private async clearStaleAccountVaultSecrets(
    prevConfig: CloudflareControlPlaneConfig,
    options?: {
      readonly preserveKeys?: ReadonlySet<string> | undefined;
      readonly rollback?: ProvisionRollbackTracker | undefined;
    },
  ): Promise<void> {
    if (!this.secretStore?.delete) return;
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
          const prevRaw = await this.secretStore.get(key);
          if (typeof prevRaw === 'string') {
            options.rollback.vaultSecretBackups.push({ key, previousValue: prevRaw });
          }
        } catch {
          // best effort backup
        }
      }
      try {
        await this.secretStore.delete(key);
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
  async createOperationalToken(input: CloudflareOperationalTokenInput): Promise<CloudflareOperationalTokenResult> {
    if (input.storeApiToken === false && !input.returnGeneratedToken) {
      throw new CloudflareControlPlaneError(
        'Refusing to mint an unrecoverable Cloudflare operational token: set storeApiToken=true or returnGeneratedToken=true.',
        'CLOUDFLARE_TOKEN_UNRECOVERABLE',
        400,
      );
    }

    return this.enqueueWrite(async () => {
      const warnings: string[] = [];
      const mintedSecrets: string[] = [];
      const bootstrapToken = cleanString(input.bootstrapToken);
      const { client, baseSecrets } = bootstrapToken
        ? await this.createClientForToken(bootstrapToken, [], () => mintedSecrets)
        : await this.createClientWithSecrets({ accountId: input.accountId }, () => mintedSecrets);
      const currentOpSecrets = (): readonly string[] => [
        ...baseSecrets,
        ...(bootstrapToken ? [bootstrapToken] : []),
        ...mintedSecrets,
        ...(this.getExtraSecrets ? this.getExtraSecrets() : []),
      ];

      const components = resolveComponents(input.components);
      const requirements = buildTokenRequirements(components, false);
      const config = this.state.readConfig();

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

      const existingRecord = this.operationalTokens.readRecord();
      const existingExpired = isOperationalTokenExpired(existingRecord, this.nowFn());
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
        const existingSecret = await this.operationalTokens.readSecret();
        if (existingSecret) {
          let tokenStillActive = false;
          try {
            const { client: verifyClient } = await this.createClientForToken(existingSecret);
            const verified = await verifyClient.verifyToken();
            const statusActive = verified.status.toLowerCase() === 'active';
            const idMatches = !verified.id || verified.id === existingRecord.tokenId;
            const remoteExpired = Boolean(
              verified.expiresOn
                && isOperationalTokenExpired({ ...existingRecord, expiresOn: verified.expiresOn }, this.nowFn()),
            );
            tokenStillActive = statusActive && idMatches && !remoteExpired;
          } catch {
            tokenStillActive = false;
          }

          if (tokenStillActive) {
            if (input.persistConfig !== false) {
              const accountChanged = Boolean(config.accountId && config.accountId !== accountId);
              this.persistOperationalTokenConfig(config, {
                accountId,
                zoneId,
                zoneName: zone?.name,
                apiTokenRef: existingRecord.apiTokenRef,
              });
              if (accountChanged) {
                await this.connector.stop().catch(() => {});
                await this.clearStaleAccountVaultSecrets(config);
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
      let prevOpRecord: ReturnType<typeof this.operationalTokens.readRecord> = null;
      let stateWriteAttempted = false;
      const restorePreviousVaultSecret = async (): Promise<void> => {
        if (!storedInVault) return;
        try {
          if (previousVaultSecret) {
            await this.operationalTokens.storeSecret(previousVaultSecret, CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
          } else {
            await this.operationalTokens.deleteSecret(CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
          }
        } catch {
          // best effort rollback
        }
      };

      try {
        if (input.storeApiToken !== false) {
          previousVaultSecret = await this.operationalTokens.readSecret(CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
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
          const vaultRes = await this.operationalTokens.storeSecret(created.value, CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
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

        prevOpRecord = this.operationalTokens.readRecord();
        stateWriteAttempted = true;
        this.state.runInTransaction(() => {
          if (storedInVault && apiTokenRef) {
            this.operationalTokens.writeRecord({
              version: 1,
              accountId,
              tokenId: created.id,
              tokenName: created.name,
              apiTokenRef,
              ...(zoneId ? { zoneId } : {}),
              signature,
              createdAt: this.nowFn(),
              ...(input.expiresOn ? { expiresOn: input.expiresOn } : {}),
            });
          }

          if (input.persistConfig !== false) {
            this.persistOperationalTokenConfig(config, {
              accountId,
              zoneId,
              zoneName: zone?.name,
              apiTokenRef: storedInVault && apiTokenRef ? apiTokenRef : undefined,
            });
          }
        });
      } catch (err) {
        if (stateWriteAttempted && !this.hasDb) {
          try {
            if (prevOpRecord) {
              this.operationalTokens.writeRecord({ ...prevOpRecord });
            } else {
              this.operationalTokens.clearRecord();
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
        await this.connector.stop().catch(() => {});
        await this.clearStaleAccountVaultSecrets(config);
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
    });
  }

  /**
   * Full idempotent Cloudflare provisioning workflow:
   * Tunnel -> Ingress Config -> Access Service Token + App + Policies -> DNS CNAME (`<tunnelId>.cfargotunnel.com`) -> Connector start.
   * When Zero Trust Access is requested and not applied, DNS publication, connector startup, and integration enablement are withheld.
   * Supports automatic rollback of newly created resources on failure (`rollbackOnFailure !== false`).
   */
  async provision(input: CloudflareProvisionInput): Promise<CloudflareProvisionResult> {
    return this.enqueueWrite(async () => this.provisionInner(input));
  }

  private async provisionInner(input: CloudflareProvisionInput): Promise<CloudflareProvisionResult> {
    if (this.disposed && input.startConnector) {
      throw new CloudflareControlPlaneError(
        'Cannot start cloudflared connector after CloudflareControlPlaneManager has been disposed.',
        'CLOUDFLARE_MANAGER_DISPOSED',
        409,
      );
    }
    const steps: CloudflareProvisionStep[] = [];
    const components = resolveComponents({
      workers: false,
      queues: false,
      ...input.components,
    });

    const unsupported: string[] = [];
    if (components.workers) unsupported.push('workers');
    if (components.durableObjects) unsupported.push('durableObjects');
    if (unsupported.length > 0) {
      throw new CloudflareControlPlaneError(
        `Cloudflare component provisioning requires a Worker script deployment and is not supported via provision(): ${unsupported.join(', ')}.`,
        'CLOUDFLARE_COMPONENT_UNSUPPORTED',
        400,
      );
    }
    const anySelected = Object.values(components).some(Boolean);
    if (!anySelected) {
      throw new CloudflareControlPlaneError(
        'At least one supported Cloudflare component must be enabled for provisioning.',
        'CLOUDFLARE_NO_COMPONENTS_SELECTED',
        400,
      );
    }

    const dynamicSecrets = new Set<string>();
    const addDynamicSecret = (value: string | undefined | null): void => {
      if (value && value.length >= 4) dynamicSecrets.add(value);
    };
    addDynamicSecret(cleanString(input.apiToken));

    const { client, baseSecrets } = await this.createClientWithSecrets(input, () => [...dynamicSecrets]);
    const currentDynamicSecrets = (): readonly string[] => [
      ...baseSecrets,
      ...dynamicSecrets,
      ...(this.getExtraSecrets ? this.getExtraSecrets() : []),
    ];
    const config = this.state.readConfig();
    const persist = input.persistConfig !== false;

    const warnings: string[] = [];
    const { selectedAccount } = await discoverAccounts(client, {
      accountId: input.accountId,
      configuredAccountId: config.accountId,
      warnings,
    });
    const accountId = cleanString(input.accountId) || selectedAccount?.id || config.accountId;
    if (!accountId) {
      throw new CloudflareControlPlaneError(
        'Cloudflare accountId is required for provisioning.',
        'CLOUDFLARE_ACCOUNT_REQUIRED',
        400,
      );
    }

    const sameAccountConfig = !config.accountId || config.accountId === accountId ? config : null;
    const prevProvisioned = this.state.readProvisioned();
    const sameAccountProvisioned = prevProvisioned && prevProvisioned.accountId === accountId ? prevProvisioned : null;
    const needsZone = Boolean(
      components.dns || input.zoneId || input.zoneName || sameAccountConfig?.zoneId || sameAccountConfig?.zoneName,
    );
    const zone = needsZone
      ? await resolveZone(client, {
          accountId,
          zoneId: input.zoneId,
          zoneName: input.zoneName,
          configuredZoneId: sameAccountConfig?.zoneId ?? '',
          configuredZoneName: sameAccountConfig?.zoneName ?? '',
          required: Boolean(components.dns),
        })
      : undefined;

    const { daemonHostname, workerHostname } = normalizeProvisionHostnames({
      zoneName: zone?.name ?? '',
      workerName: cleanString(input.workerName) || sameAccountConfig?.workerName || DEFAULT_CLOUDFLARE_CONFIG.workerName,
      daemonHostname: cleanString(input.daemonHostname) || sameAccountConfig?.daemonHostname || '',
      workerHostname: cleanString(input.workerHostname) || sameAccountConfig?.workerHostname || '',
      needsDaemonHostname: Boolean(components.zeroTrustTunnel || components.zeroTrustAccess || components.dns),
      needsWorkerHostname: Boolean(components.workers && components.dns),
      steps,
    });

    const normalizedDaemonHostname = normalizeHostname(daemonHostname);
    const prevDaemonHostname = normalizeHostname(
      sameAccountConfig?.daemonHostname || sameAccountProvisioned?.tunnel?.hostname || '',
    );
    const prevAccessHostname = normalizeHostname(
      sameAccountProvisioned?.access?.hostname || sameAccountConfig?.daemonHostname || '',
    );
    const hostnameChanged = Boolean(
      prevDaemonHostname && normalizedDaemonHostname && prevDaemonHostname !== normalizedDaemonHostname,
    );
    const reuseConfiguredAccessAppId = Boolean(
      sameAccountConfig?.accessAppId
        && prevAccessHostname
        && normalizedDaemonHostname
        && prevAccessHostname === normalizedDaemonHostname,
    );
    const explicitAccessAppId = cleanString(input.accessAppId);
    const configuredPrevAccessAppId = sameAccountProvisioned?.access?.appId || sameAccountConfig?.accessAppId || '';
    if (
      components.zeroTrustAccess
      && explicitAccessAppId
      && hostnameChanged
      && configuredPrevAccessAppId
      && explicitAccessAppId === configuredPrevAccessAppId
    ) {
      throw new CloudflareControlPlaneError(
        `Refusing to mutate previous Cloudflare Access application "${explicitAccessAppId}" protecting "${prevDaemonHostname}" in place while rotating to "${daemonHostname}". Omit accessAppId or specify an Access application dedicated to "${daemonHostname}".`,
        'CLOUDFLARE_ACCESS_APP_DOMAIN_MISMATCH',
        409,
      );
    }

    const rawTeamDomain = cleanString(input.accessTeamDomain) || sameAccountConfig?.accessTeamDomain || '';
    const teamDomain = rawTeamDomain ? assertValidAccessTeamDomain(rawTeamDomain) : '';

    // Fail-closed Access invariant: when the account already has Zero Trust Access configured or previously
    // attempted (or Access inputs are supplied), re-provisioning Tunnel/DNS (or rotating daemonHostname or
    // starting the connector) without `components.zeroTrustAccess: true` is refused unless an active Access
    // application already protects the exact target daemonHostname.
    const accessConfiguredOrAttempted = Boolean(
      sameAccountProvisioned?.access !== undefined
        || cleanString(sameAccountConfig?.accessAppId).length > 0
        || cleanString(sameAccountConfig?.accessServiceTokenId).length > 0
        || cleanString(sameAccountConfig?.accessTeamDomain).length > 0
        || teamDomain.length > 0
        || explicitAccessAppId.length > 0
        || cleanString(input.accessServiceTokenId).length > 0
        || (input.accessAllowedEmails && input.accessAllowedEmails.length > 0)
        || (input.accessAllowedDomains && input.accessAllowedDomains.length > 0)
        || (input.accessPolicies && input.accessPolicies.length > 0),
    );
    const existingAccessAppId =
      cleanString(sameAccountProvisioned?.access?.appId) || cleanString(sameAccountConfig?.accessAppId);
    const existingAccessHostname = normalizeHostname(
      sameAccountProvisioned?.access?.hostname
        || (cleanString(sameAccountConfig?.accessAppId) ? sameAccountConfig?.daemonHostname : ''),
    );
    const existingAccessProtectsTarget = Boolean(
      existingAccessAppId.length > 0
        && normalizedDaemonHostname.length > 0
        && existingAccessHostname.length > 0
        && existingAccessHostname === normalizedDaemonHostname,
    );
    if (
      !components.zeroTrustAccess
      && (components.zeroTrustTunnel || components.dns || Boolean(input.startConnector))
      && accessConfiguredOrAttempted
      && !existingAccessProtectsTarget
    ) {
      throw new CloudflareControlPlaneError(
        existingAccessAppId && existingAccessHostname && normalizedDaemonHostname && existingAccessHostname !== normalizedDaemonHostname
          ? `Refusing to provision Tunnel/DNS for "${daemonHostname}" without components.zeroTrustAccess=true: existing Zero Trust Access protects "${existingAccessHostname}", not "${normalizedDaemonHostname}". Include components.zeroTrustAccess=true or remove Access via disable({ deleteAccess: true }) first.`
          : `Refusing to provision Tunnel/DNS without components.zeroTrustAccess=true because Zero Trust Access is configured or was previously attempted on account "${accountId}" without an active Access application protecting "${daemonHostname || 'the daemon hostname'}". Include components.zeroTrustAccess=true or remove Access via disable({ deleteAccess: true }) first.`,
        'CLOUDFLARE_ACCESS_NOT_READY',
        409,
      );
    }

    const rawInputServiceUrl = cleanString(input.tunnelServiceUrl);
    let validatedInputServiceUrl = '';
    if (rawInputServiceUrl) {
      try {
        validatedInputServiceUrl = await assertSafeServiceBaseUrlResolved(
          rawInputServiceUrl,
          'tunnelServiceUrl',
          this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : undefined,
        );
      } catch (err) {
        throw new CloudflareControlPlaneError(
          err instanceof Error ? err.message : String(err),
          'CLOUDFLARE_INVALID_SERVICE_URL',
          400,
        );
      }
    }

    const rawConfigServiceUrl = cleanString(config.daemonBaseUrl);
    let validatedFallbackServiceUrl = '';
    if (components.zeroTrustTunnel && !validatedInputServiceUrl && rawConfigServiceUrl) {
      try {
        validatedFallbackServiceUrl = await assertSafeServiceBaseUrlResolved(
          rawConfigServiceUrl,
          'daemonBaseUrl',
          this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : undefined,
        );
      } catch (err) {
        throw new CloudflareControlPlaneError(
          err instanceof Error ? err.message : String(err),
          'CLOUDFLARE_INVALID_SERVICE_URL',
          400,
        );
      }
    }
    const resolvedTunnelServiceUrl = validatedInputServiceUrl || validatedFallbackServiceUrl;

    const rollbackTracker = createRollbackTracker();
    const dnsRecords: CloudflareDnsRecord[] = [];
    const adoptedDnsHostnames = new Set<string>();
    let queuesOutcome:
      | {
          readonly queueId: string;
          readonly queueName: string;
          readonly queueAdopted?: boolean | undefined;
          readonly deadLetterQueueId: string;
          readonly deadLetterQueueName: string;
          readonly deadLetterQueueAdopted?: boolean | undefined;
        }
      | undefined;
    let kvOutcome: { readonly namespaceId: string; readonly title: string; readonly adopted?: boolean | undefined } | undefined;
    let r2Outcome: { readonly bucketName: string; readonly adopted?: boolean | undefined } | undefined;
    let secretsStoreOutcome:
      | { readonly storeId: string; readonly storeName: string; readonly adopted?: boolean | undefined }
      | undefined;
    let tunnelOutcome: Awaited<ReturnType<typeof ensureTunnel>> | undefined;
    let tunnelTokenRef: string | undefined;
    let tunnelRetiredHostnameConfirmed = false;
    let abortedNewTunnel = false;
    let accessOutcome: Awaited<ReturnType<typeof ensureAccess>> | undefined;
    let connectorStarted = false;
    let transactionCommitted = false;

    try {
      if (components.queues) {
        const dlqName = cleanString(input.deadLetterQueueName) || sameAccountConfig?.deadLetterQueueName || DEFAULT_CLOUDFLARE_CONFIG.deadLetterQueueName;
        const qName = cleanString(input.queueName) || sameAccountConfig?.queueName || DEFAULT_CLOUDFLARE_CONFIG.queueName;
        const dlq = await ensureQueue(client, {
          accountId,
          queueName: dlqName,
          stepName: 'dead-letter-queue',
          steps,
          rollback: rollbackTracker,
        });
        const queue = await ensureQueue(client, {
          accountId,
          queueName: qName,
          stepName: 'queue',
          steps,
          rollback: rollbackTracker,
        });
        const wasOwnedQueue =
          sameAccountProvisioned?.queues?.queueId === queue.queueId && !sameAccountProvisioned.queues.queueAdopted;
        const wasOwnedDlq =
          sameAccountProvisioned?.queues?.deadLetterQueueId === dlq.queueId
          && !sameAccountProvisioned.queues.deadLetterQueueAdopted;
        const queueAdopted = !queue.created && !wasOwnedQueue;
        const deadLetterQueueAdopted = !dlq.created && !wasOwnedDlq;
        queuesOutcome = {
          queueId: queue.queueId,
          queueName: queue.queueName || qName,
          ...(queueAdopted ? { queueAdopted: true } : {}),
          deadLetterQueueId: dlq.queueId,
          deadLetterQueueName: dlq.queueName || dlqName,
          ...(deadLetterQueueAdopted ? { deadLetterQueueAdopted: true } : {}),
        };
      }

      if (components.kv) {
        const kvName = cleanString(input.kvNamespaceName) || sameAccountConfig?.kvNamespaceName || DEFAULT_CLOUDFLARE_CONFIG.kvNamespaceName;
        const kvId = cleanString(input.kvNamespaceId) || sameAccountConfig?.kvNamespaceId || undefined;
        const kv = await ensureKvNamespace(client, {
          accountId,
          namespaceName: kvName,
          configuredNamespaceId: kvId,
          steps,
          rollback: rollbackTracker,
        });
        const wasOwnedKv =
          sameAccountProvisioned?.kv?.namespaceId === kv.id && !sameAccountProvisioned.kv.adopted;
        const kvAdopted = !kv.created && !wasOwnedKv;
        kvOutcome = {
          namespaceId: kv.id,
          title: kv.title || kvName,
          ...(kvAdopted ? { adopted: true } : {}),
        };
      }

      if (components.r2) {
        const bucketName = cleanString(input.r2BucketName) || sameAccountConfig?.r2BucketName || DEFAULT_CLOUDFLARE_CONFIG.r2BucketName;
        const bucket = await ensureR2Bucket(client, {
          accountId,
          bucketName,
          steps,
          rollback: rollbackTracker,
        });
        const wasOwnedR2 =
          sameAccountProvisioned?.r2?.bucketName === bucket.name && !sameAccountProvisioned.r2.adopted;
        const r2Adopted = !bucket.created && !wasOwnedR2;
        r2Outcome = {
          bucketName: bucket.name,
          ...(r2Adopted ? { adopted: true } : {}),
        };
      }

      if (components.secretsStore) {
        const storeName = cleanString(input.secretsStoreName) || sameAccountConfig?.secretsStoreName || DEFAULT_CLOUDFLARE_CONFIG.secretsStoreName;
        const storeId = cleanString(input.secretsStoreId) || sameAccountConfig?.secretsStoreId || undefined;
        const store = await ensureSecretsStore(client, {
          accountId,
          storeName,
          configuredStoreId: storeId,
          steps,
          rollback: rollbackTracker,
        });
        const wasOwnedStore =
          sameAccountProvisioned?.secretsStore?.storeId === store.id
          && !sameAccountProvisioned.secretsStore.adopted;
        const adopted = !store.created && !wasOwnedStore;
        secretsStoreOutcome = {
          storeId: store.id,
          storeName: store.name || storeName,
          ...(adopted ? { adopted: true } : {}),
        };
      }

      // Ensure tunnel record exists first (so rollback handles it on downstream errors),
      // while strictly deferring live ingress publication until Zero Trust Access is active
      // and deferring vault token overwrite until Access & DNS both succeed.
      if (components.zeroTrustTunnel) {
        const explicitInputTunnelId = cleanString(input.tunnelId);
        const priorConfiguredTunnelId =
          cleanString(sameAccountProvisioned?.tunnel?.id) || cleanString(sameAccountConfig?.tunnelId);
        const switchingTunnelId = Boolean(
          explicitInputTunnelId && priorConfiguredTunnelId && explicitInputTunnelId !== priorConfiguredTunnelId,
        );
        const inheritedTunnelTokenRef = switchingTunnelId
          ? undefined
          : (sameAccountConfig?.tunnelTokenRef || undefined);
        tunnelOutcome = await ensureTunnel(client, {
          accountId,
          tunnelName: cleanString(input.tunnelName) || sameAccountConfig?.tunnelName || DEFAULT_CLOUDFLARE_CONFIG.tunnelName,
          tunnelId: explicitInputTunnelId || sameAccountConfig?.tunnelId || undefined,
          daemonHostname: daemonHostname || undefined,
          retireHostname: persist && hostnameChanged ? prevDaemonHostname : undefined,
          tunnelServiceUrl: resolvedTunnelServiceUrl || undefined,
          dnsLookupFn: this.dnsLookupFn,
          tokenRef: cleanString(input.tunnelTokenRef) || inheritedTunnelTokenRef,
          skipIngressConfig: Boolean(components.zeroTrustAccess),
          skipVaultTokenWrite: true,
          persist,
          returnGeneratedSecrets: input.returnGeneratedSecrets,
          secretStore: this.secretStore,
          steps,
          rollback: rollbackTracker,
          onSecret: addDynamicSecret,
        });
        tunnelTokenRef = tunnelOutcome.tokenRef;
        tunnelRetiredHostnameConfirmed = tunnelOutcome.retiredHostnameConfirmed;
        addDynamicSecret(tunnelOutcome.connectorToken);
        addDynamicSecret(tunnelOutcome.token);
      }

      // Access runs STRICTLY BEFORE tunnel ingress publication, DNS publication, and connector startup:
      // the daemon hostname is NEVER routed through the tunnel before requested Access protection is active.
      // Vault writes for newly minted Access service tokens are deferred until Access, Ingress, and DNS succeed.
      let accessServiceTokenRef: string | undefined;
      const explicitInputServiceTokenId = cleanString(input.accessServiceTokenId);
      const explicitInputServiceTokenRef = cleanString(input.accessServiceTokenRef);
      const priorConfiguredServiceTokenId =
        cleanString(sameAccountProvisioned?.access?.serviceTokenId)
        || cleanString(sameAccountConfig?.accessServiceTokenId);
      const switchingServiceTokenId = Boolean(
        explicitInputServiceTokenId
        && priorConfiguredServiceTokenId
        && explicitInputServiceTokenId !== priorConfiguredServiceTokenId,
      );
      const inheritedServiceTokenRef = switchingServiceTokenId
        ? undefined
        : (sameAccountConfig?.accessServiceTokenRef || undefined);
      if (components.zeroTrustAccess) {
        accessOutcome = await ensureAccess(client, {
          accountId,
          daemonHostname,
          accessAppId: explicitAccessAppId || (reuseConfiguredAccessAppId ? sameAccountConfig?.accessAppId : undefined),
          accessServiceTokenId: explicitInputServiceTokenId || sameAccountConfig?.accessServiceTokenId || undefined,
          accessServiceTokenRef: explicitInputServiceTokenRef || inheritedServiceTokenRef,
          allowedEmails: input.accessAllowedEmails,
          allowedDomains: input.accessAllowedDomains,
          policies: input.accessPolicies,
          zone,
          skipVaultTokenWrite: true,
          persist,
          returnGeneratedSecrets: input.returnGeneratedSecrets,
          secretStore: this.secretStore,
          steps,
          rollback: rollbackTracker,
          onSecret: addDynamicSecret,
          nowMs: this.nowFn(),
        });
        accessServiceTokenRef = accessOutcome.serviceTokenRef;
        addDynamicSecret(accessOutcome.generatedClientSecret);
        addDynamicSecret(accessOutcome.credentials?.clientSecret);
      }

      const accessApplied = Boolean(accessOutcome?.appId);
      const accessBlocked = Boolean(components.zeroTrustAccess && !accessApplied);
      let tunnelIngressBlocked = Boolean(tunnelOutcome?.ingressBlocked);

      // Publish tunnel ingress ONLY after requested Zero Trust Access protection succeeded.
      if (components.zeroTrustTunnel && components.zeroTrustAccess && tunnelOutcome && !accessBlocked) {
        const ingressOutcome = await configureTunnelIngress(client, {
          accountId,
          tunnelId: tunnelOutcome.id,
          created: tunnelOutcome.created,
          daemonHostname: daemonHostname || undefined,
          retireHostname: persist && hostnameChanged ? prevDaemonHostname : undefined,
          serviceUrl: tunnelOutcome.serviceUrl || resolvedTunnelServiceUrl || undefined,
          steps,
          rollback: rollbackTracker,
        });
        tunnelRetiredHostnameConfirmed = ingressOutcome.retiredHostnameConfirmed;
        if (ingressOutcome.ingressBlocked) {
          tunnelIngressBlocked = true;
        }
      }

      const problems: string[] = [];
      const revertUpdatedTunnelConfigs = async (reasonLabel: string): Promise<boolean> => {
        if (rollbackTracker.updatedTunnelConfigs.length === 0) return true;
        const remaining: typeof rollbackTracker.updatedTunnelConfigs = [];
        let allReverted = true;
        for (const cfg of [...rollbackTracker.updatedTunnelConfigs].reverse()) {
          try {
            await client.updateTunnelConfiguration(cfg.accountId, cfg.tunnelId, {
              ingress: normalizeTunnelIngressForRestore(cfg.previousIngress),
              ...(cfg.previousWarpRouting ? { warpRouting: cfg.previousWarpRouting } : {}),
            });
            steps.push({
              name: 'zero-trust-tunnel-config-revert',
              status: 'ok',
              message: `Reverted Tunnel ingress changes for ${cfg.hostname} because ${reasonLabel}.`,
              resourceId: cfg.tunnelId,
            });
          } catch (revertErr) {
            allReverted = false;
            remaining.unshift(cfg);
            steps.push({
              name: 'zero-trust-tunnel-config-revert',
              status: 'warning',
              message: `Failed to revert Tunnel ingress for ${cfg.hostname}: ${redactLocalText(revertErr instanceof Error ? revertErr.message : String(revertErr), currentDynamicSecrets())}`,
              resourceId: cfg.tunnelId,
            });
          }
        }
        rollbackTracker.updatedTunnelConfigs.length = 0;
        rollbackTracker.updatedTunnelConfigs.push(...remaining);
        return allReverted;
      };
      if (accessBlocked) {
        problems.push(
          `Zero Trust Access protection was requested and was not applied to ${daemonHostname || 'the daemon hostname'}, so Tunnel ingress, DNS publication, and connector startup were withheld.`,
        );
        await revertUpdatedTunnelConfigs('Zero Trust Access protection was not applied');
      }
      if (tunnelIngressBlocked) {
        problems.push(
          `Existing Tunnel ingress rules for ${daemonHostname || 'the daemon hostname'} could not be read, so Tunnel ingress was not updated and hostname publication was withheld.`,
        );
      }

      let newDaemonDnsRecord: CloudflareDnsRecord | null = null;
      if (components.dns && zone) {
        if (daemonHostname && tunnelOutcome) {
          if (accessBlocked) {
            steps.push({
              name: 'dns-daemon-cname',
              status: 'warning',
              message: `Withheld publishing DNS CNAME for ${daemonHostname} because requested Zero Trust Access protection was not applied. Fix the Access step and provision again.`,
            });
          } else if (tunnelIngressBlocked) {
            steps.push({
              name: 'dns-daemon-cname',
              status: 'warning',
              message: `Withheld publishing DNS CNAME for ${daemonHostname} because existing Tunnel ingress rules could not be read.`,
            });
          } else {
            const ensuredDns = await ensureCnameRecord(client, {
              zoneId: zone.id,
              hostname: daemonHostname,
              target: tunnelOutcome.cnameTarget,
              steps,
              stepName: 'dns-daemon-cname',
              rollback: rollbackTracker,
            });
            if (ensuredDns) {
              const { adopted: isAdoptedDns, ...cleanDnsRecord } = ensuredDns;
              if (isAdoptedDns) {
                adoptedDnsHostnames.add(normalizeHostname(cleanDnsRecord.name));
              }
              newDaemonDnsRecord = cleanDnsRecord;
              dnsRecords.push(cleanDnsRecord);
            }
          }
        }
      }

      const dnsBlocked = Boolean(
        components.dns
          && zone
          && daemonHostname
          && tunnelOutcome
          && !accessBlocked
          && !tunnelIngressBlocked
          && !newDaemonDnsRecord,
      );
      const dnsRotationBlocked = Boolean(hostnameChanged && dnsBlocked);
      const hostnamePublicationBlocked = accessBlocked || tunnelIngressBlocked || dnsBlocked;
      const abortedRotationAccessAppIds: string[] = [];
      const abortedServiceTokenIds: string[] = [];
      let abortedCreatedAccessApp = false;
      let abortedNewServiceToken = false;

      if (dnsBlocked || tunnelIngressBlocked) {
        if (dnsRotationBlocked) {
          problems.push(
            `DNS CNAME publication for ${daemonHostname} was blocked by an existing conflicting record, so hostname rotation from ${prevDaemonHostname} was aborted.`,
          );
        } else if (dnsBlocked) {
          problems.push(
            `DNS CNAME publication for ${daemonHostname} was blocked by an existing conflicting record, so Tunnel ingress was reverted and provisioning was not enabled.`,
          );
        }
        const tunnelIngressReverted = await revertUpdatedTunnelConfigs(
          dnsBlocked
            ? `DNS CNAME publication for ${daemonHostname} was blocked by an existing conflicting record`
            : `existing Tunnel ingress rules for ${daemonHostname || 'the daemon hostname'} could not be read`,
        );
        const createdApp = rollbackTracker.createdAccessApp;
        if (createdApp?.appId) {
          if (!tunnelIngressReverted) {
            // Fail closed: NEVER strip Zero Trust Access while the tunnel ingress rule for this
            // hostname could not be reverted! Track the app in retiredAppIds for disable().
            abortedRotationAccessAppIds.push(createdApp.appId);
            rollbackTracker.createdAccessApp = undefined;
            abortedCreatedAccessApp = true;
            steps.push({
              name: 'zero-trust-access-app-revert',
              status: 'warning',
              message: `Withheld deleting Access application ${createdApp.appId} for ${daemonHostname} because reverting Tunnel ingress failed; tracking it in retired Access apps for disable().`,
              resourceId: createdApp.appId,
            });
          } else {
            try {
              await client.deleteAccessApplication(createdApp.accountId, createdApp.appId);
              rollbackTracker.createdAccessApp = undefined;
              abortedCreatedAccessApp = true;
              steps.push({
                name: 'zero-trust-access-app-revert',
                status: 'ok',
                message: `Deleted replacement Access application ${createdApp.appId} for ${daemonHostname} because provisioning was blocked.`,
                resourceId: createdApp.appId,
              });
            } catch (delErr) {
              if (delErr instanceof CloudflareControlPlaneError && delErr.status === 404) {
                rollbackTracker.createdAccessApp = undefined;
                abortedCreatedAccessApp = true;
                steps.push({
                  name: 'zero-trust-access-app-revert',
                  status: 'ok',
                  message: `Replacement Access application ${createdApp.appId} for ${daemonHostname} was already removed (404).`,
                  resourceId: createdApp.appId,
                });
              } else {
                abortedRotationAccessAppIds.push(createdApp.appId);
                abortedCreatedAccessApp = true;
                steps.push({
                  name: 'zero-trust-access-app-revert',
                  status: 'warning',
                  message: `Could not delete replacement Access application ${createdApp.appId} after aborting provisioning; tracking it in retired Access apps for disable(): ${redactLocalText(delErr instanceof Error ? delErr.message : String(delErr), currentDynamicSecrets())}`,
                  resourceId: createdApp.appId,
                });
              }
            }
          }
        }
        if (tunnelIngressReverted && rollbackTracker.updatedAccessApps.length > 0) {
          for (const updatedApp of [...rollbackTracker.updatedAccessApps].reverse()) {
            try {
              await restoreAccessApplicationState(
                client,
                updatedApp.accountId,
                updatedApp.previousApp,
                updatedApp.previousPolicies,
              );
              steps.push({
                name: 'zero-trust-access-app-revert',
                status: 'ok',
                message: `Restored previous Access application ${updatedApp.appId} and policies after blocked provisioning.`,
                resourceId: updatedApp.appId,
              });
            } catch (restoreErr) {
              steps.push({
                name: 'zero-trust-access-app-revert',
                status: 'warning',
                message: `Failed to restore previous Access application ${updatedApp.appId}: ${redactLocalText(restoreErr instanceof Error ? restoreErr.message : String(restoreErr), currentDynamicSecrets())}`,
                resourceId: updatedApp.appId,
              });
            }
          }
          rollbackTracker.updatedAccessApps.length = 0;
        }
      }

      if (hostnamePublicationBlocked && rollbackTracker.createdAccessServiceToken?.tokenId) {
        const createdSt = rollbackTracker.createdAccessServiceToken;
        try {
          await client.deleteAccessServiceToken(createdSt.accountId, createdSt.tokenId);
          rollbackTracker.createdAccessServiceToken = undefined;
          abortedNewServiceToken = true;
          steps.push({
            name: 'zero-trust-access-service-token-revert',
            status: 'ok',
            message: `Deleted newly created Access service token ${createdSt.tokenId} because provisioning was blocked.`,
            resourceId: createdSt.tokenId,
          });
        } catch (delErr) {
          if (delErr instanceof CloudflareControlPlaneError && delErr.status === 404) {
            rollbackTracker.createdAccessServiceToken = undefined;
            abortedNewServiceToken = true;
            steps.push({
              name: 'zero-trust-access-service-token-revert',
              status: 'ok',
              message: `Newly created Access service token ${createdSt.tokenId} was already removed (404).`,
              resourceId: createdSt.tokenId,
            });
          } else {
            abortedServiceTokenIds.push(createdSt.tokenId);
            abortedNewServiceToken = true;
            steps.push({
              name: 'zero-trust-access-service-token-revert',
              status: 'warning',
              message: `Could not delete newly created Access service token ${createdSt.tokenId} after aborting provisioning; tracking it in retired service tokens for disable(): ${redactLocalText(delErr instanceof Error ? delErr.message : String(delErr), currentDynamicSecrets())}`,
              resourceId: createdSt.tokenId,
            });
          }
        }
      }

      let wroteTunnelToken = false;
      let wroteDefaultTunnelToken = false;
      let wroteAccessServiceToken = false;
      let wroteDefaultAccessToken = false;
      const abortedReplacementTunnelIds: string[] = [];
      const explicitInputTunnelTokenRef = cleanString(input.tunnelTokenRef);
      const prevTunnelId = sameAccountProvisioned?.tunnel?.id || sameAccountConfig?.tunnelId || '';
      if (hostnamePublicationBlocked && tunnelOutcome?.created && prevTunnelId && prevTunnelId !== tunnelOutcome.id) {
        // Avoid clobbering a working previous tunnel when a replacement tunnel cannot be activated:
        // delete the unused newly created tunnel and keep the previous tunnel config & vault token intact.
        try {
          await client.deleteTunnel(accountId, tunnelOutcome.id);
          rollbackTracker.createdTunnel = undefined;
          abortedNewTunnel = true;
          steps.push({
            name: 'zero-trust-tunnel-revert',
            status: 'ok',
            message: `Deleted newly created Zero Trust Tunnel ${tunnelOutcome.id} because provisioning was blocked; preserved previous tunnel ${prevTunnelId}.`,
            resourceId: tunnelOutcome.id,
          });
        } catch (delErr) {
          if (delErr instanceof CloudflareControlPlaneError && delErr.status === 404) {
            rollbackTracker.createdTunnel = undefined;
            abortedNewTunnel = true;
          } else {
            abortedReplacementTunnelIds.push(tunnelOutcome.id);
            abortedNewTunnel = true;
            steps.push({
              name: 'zero-trust-tunnel-revert',
              status: 'warning',
              message: `Could not delete newly created Zero Trust Tunnel ${tunnelOutcome.id} after aborting provisioning; tracking it in retired tunnels for disable(): ${redactLocalText(delErr instanceof Error ? delErr.message : String(delErr), currentDynamicSecrets())}`,
              resourceId: tunnelOutcome.id,
            });
          }
        }
      } else if (tunnelOutcome && !hostnamePublicationBlocked && tunnelOutcome.connectorToken) {
        // Never carry a previous tunnel's custom tunnelTokenRef into a different active tunnel
        // (including indirect switches by tunnelName without an explicit input.tunnelId).
        const tunnelTokenRefForPersist =
          prevTunnelId && tunnelOutcome.id !== prevTunnelId && !explicitInputTunnelTokenRef
            ? undefined
            : tunnelTokenRef;
        const tunnelPersistRes = await persistTunnelTokenToVault({
          token: tunnelOutcome.connectorToken,
          created: tunnelOutcome.created,
          tokenRef: tunnelTokenRefForPersist,
          persist,
          secretStore: this.secretStore,
          steps,
          rollback: rollbackTracker,
        });
        tunnelTokenRef = tunnelPersistRes.ref;
        wroteTunnelToken = tunnelPersistRes.wroteToVault;
        if (wroteTunnelToken && extractVaultSecretKey(tunnelTokenRef) === CLOUDFLARE_TUNNEL_TOKEN_KEY) {
          wroteDefaultTunnelToken = true;
        }
      }

      if (!hostnamePublicationBlocked && accessOutcome?.generatedCredentials) {
        const accessPersistRes = await persistAccessServiceTokenToVault({
          credentials: accessOutcome.generatedCredentials,
          serviceTokenRef: accessServiceTokenRef,
          persist,
          secretStore: this.secretStore,
          steps,
          rollback: rollbackTracker,
        });
        accessServiceTokenRef = accessPersistRes.ref;
        wroteAccessServiceToken = accessPersistRes.wroteToVault;
        if (wroteAccessServiceToken && extractVaultSecretKey(accessServiceTokenRef) === CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY) {
          wroteDefaultAccessToken = true;
        }
      }

      const tunnelChangedWithoutFreshVaultToken = Boolean(
        !hostnamePublicationBlocked
        && !abortedNewTunnel
        && prevTunnelId
        && tunnelOutcome
        && tunnelOutcome.id !== prevTunnelId
        && !wroteTunnelToken
        && !explicitInputTunnelTokenRef,
      );
      if (tunnelChangedWithoutFreshVaultToken) {
        tunnelTokenRef = undefined;
        if (sameAccountConfig?.tunnelTokenRef) {
          steps.push({
            name: 'zero-trust-tunnel-token-ref-cleared',
            status: 'warning',
            message: `Cleared previous Tunnel token vault reference because active tunnel changed from ${prevTunnelId} to ${tunnelOutcome!.id} without persisting a new tunnel token or an explicit tunnelTokenRef.`,
            resourceId: tunnelOutcome!.id,
          });
        }
      }

      let connectorStatus: CloudflareTunnelConnectorStatus | undefined;
      if (input.startConnector && tunnelOutcome) {
        if (accessBlocked) {
          steps.push({
            name: 'tunnel-connector',
            status: 'warning',
            message: `Withheld starting cloudflared tunnel connector because requested Zero Trust Access protection was not applied to ${daemonHostname || 'the daemon hostname'}.`,
          });
        } else if (tunnelIngressBlocked) {
          steps.push({
            name: 'tunnel-connector',
            status: 'warning',
            message: `Withheld starting cloudflared tunnel connector because existing Tunnel ingress rules for ${daemonHostname || 'the daemon hostname'} could not be read.`,
          });
        } else if (dnsBlocked) {
          steps.push({
            name: 'tunnel-connector',
            status: 'warning',
            message: `Withheld starting cloudflared tunnel connector because DNS CNAME publication for ${daemonHostname} was blocked by an existing conflicting record.`,
          });
        } else if (
          (accessConfiguredOrAttempted || components.zeroTrustAccess)
          && !((!abortedCreatedAccessApp && Boolean(accessOutcome?.appId)) || existingAccessProtectsTarget)
        ) {
          steps.push({
            name: 'tunnel-connector',
            status: 'warning',
            message: `Withheld starting cloudflared tunnel connector because no active Zero Trust Access application protects ${daemonHostname || 'the daemon hostname'}.`,
          });
        } else {
          if (this.disposed) {
            throw new CloudflareControlPlaneError(
              'Cannot start cloudflared connector after CloudflareControlPlaneManager has been disposed.',
              'CLOUDFLARE_MANAGER_DISPOSED',
              409,
            );
          }
          const tokenForConnector =
            tunnelOutcome.connectorToken
            ?? tunnelOutcome.token
            ?? (await resolveTunnelToken(this.tokenCtx(), tunnelTokenRef)).value;
          addDynamicSecret(tokenForConnector);
          if (tokenForConnector) {
            if (this.disposed) {
              throw new CloudflareControlPlaneError(
                'Cannot start cloudflared connector after CloudflareControlPlaneManager has been disposed.',
                'CLOUDFLARE_MANAGER_DISPOSED',
                409,
              );
            }
            connectorStatus = await this.connector.start({ tunnelId: tunnelOutcome.id, token: tokenForConnector });
            connectorStarted = true;
          }
        }
      }

      const prevAccessAppId = sameAccountProvisioned?.access?.appId || sameAccountConfig?.accessAppId || '';
      const prevAccessAppAdopted = Boolean(
        sameAccountProvisioned?.access?.appAdopted || !sameAccountProvisioned?.access?.appId,
      );
      const effectiveAccessAppId = abortedCreatedAccessApp ? undefined : accessOutcome?.appId;
      const effectiveAccessAud = abortedCreatedAccessApp ? undefined : accessOutcome?.aud;
      const effectiveServiceTokenId = abortedNewServiceToken ? undefined : accessOutcome?.serviceTokenId;
      const serviceTokenChanged = Boolean(
        priorConfiguredServiceTokenId
        && effectiveServiceTokenId
        && effectiveServiceTokenId !== priorConfiguredServiceTokenId,
      );
      const serviceTokenChangedWithoutFreshVaultToken = Boolean(
        !hostnamePublicationBlocked
        && !abortedNewServiceToken
        && serviceTokenChanged
        && !wroteAccessServiceToken
        && !explicitInputServiceTokenRef,
      );
      const effectiveServiceTokenRef =
        abortedNewServiceToken || serviceTokenChangedWithoutFreshVaultToken
          ? undefined
          : accessServiceTokenRef;
      if (serviceTokenChangedWithoutFreshVaultToken && sameAccountConfig?.accessServiceTokenRef) {
        steps.push({
          name: 'zero-trust-access-service-token-ref-cleared',
          status: 'warning',
          message: `Cleared previous Access service token vault reference because active service token changed from ${priorConfiguredServiceTokenId} to ${effectiveServiceTokenId} without persisting new credentials or an explicit accessServiceTokenRef.`,
          resourceId: effectiveServiceTokenId,
        });
      }
      const shouldRetirePrevAccessApp = Boolean(
        persist
          && hostnameChanged
          && !hostnamePublicationBlocked
          && prevAccessAppId
          && effectiveAccessAppId
          && prevAccessAppId !== effectiveAccessAppId,
      );
      const prevHostnameDnsRecords = (sameAccountProvisioned?.dns ?? []).filter(
        (r) => normalizeHostname(r.name) === prevDaemonHostname,
      );
      const prevTunnelIngressRetirementConfirmed = Boolean(
        !prevTunnelId
          || (components.zeroTrustTunnel
            && tunnelOutcome
            && tunnelOutcome.id === prevTunnelId
            && tunnelRetiredHostnameConfirmed),
      );
      const pendingRetiredAccessAppIds = [
        ...new Set([
          ...(sameAccountProvisioned?.access?.retiredAppIds ?? []).filter(
            (id) => Boolean(id) && id !== (hostnamePublicationBlocked ? prevAccessAppId : effectiveAccessAppId),
          ),
          ...(shouldRetirePrevAccessApp && !prevAccessAppAdopted ? [prevAccessAppId] : []),
          ...abortedRotationAccessAppIds,
        ]),
      ];

      const ok = problems.length === 0;
      if (!ok) {
        steps.push({
          name: 'switch-on',
          status: 'warning',
          message: `The Cloudflare integration was not enabled because: ${problems.join(' ')}`,
        });
      }

      const tunnelAdopted = Boolean(
        tunnelOutcome
          && !tunnelOutcome.created
          && !(sameAccountProvisioned?.tunnel?.id === tunnelOutcome.id && !sameAccountProvisioned.tunnel.adopted),
      );
      const accessAppAdopted = Boolean(
        effectiveAccessAppId
          && !accessOutcome?.appCreated
          && !(sameAccountProvisioned?.access?.appId === effectiveAccessAppId && !sameAccountProvisioned.access.appAdopted),
      );
      const accessServiceTokenAdopted = Boolean(
        effectiveServiceTokenId
          && !accessOutcome?.serviceTokenCreated
          && !(
            sameAccountProvisioned?.access?.serviceTokenId === effectiveServiceTokenId
            && !sameAccountProvisioned.access.serviceTokenAdopted
          ),
      );
      const effectiveTunnelToPersist = abortedNewTunnel ? undefined : tunnelOutcome;
      const accountChanged = Boolean(config.accountId && config.accountId !== accountId);

      if (persist) {
        if (accountChanged) {
          const preserveKeys = new Set<string>();
          if (wroteDefaultTunnelToken) preserveKeys.add(CLOUDFLARE_TUNNEL_TOKEN_KEY);
          if (!hostnamePublicationBlocked && tunnelTokenRef) {
            const k = extractVaultSecretKey(tunnelTokenRef);
            if (k) preserveKeys.add(k);
          }
          if (wroteDefaultAccessToken) preserveKeys.add(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY);
          if (!hostnamePublicationBlocked && effectiveServiceTokenRef) {
            const k = extractVaultSecretKey(effectiveServiceTokenRef);
            if (k) preserveKeys.add(k);
          }
          await this.clearStaleAccountVaultSecrets(config, {
            preserveKeys,
            rollback: rollbackTracker,
          });
        }

        const clearStaleOpTokenRef =
          accountChanged && extractVaultSecretKey(config.apiTokenRef) === CLOUDFLARE_OPERATIONAL_TOKEN_KEY;
        const effectiveTunnelServiceUrl = effectiveTunnelToPersist?.serviceUrl || validatedInputServiceUrl;
        const effectivePersistedHostname =
          daemonHostname && (!hostnamePublicationBlocked || !prevDaemonHostname)
            ? daemonHostname
            : sameAccountProvisioned?.tunnel?.hostname || prevDaemonHostname || '';
        const hasPersistedActiveTunnel = Boolean(sameAccountProvisioned?.tunnel?.id);
        const activePersistedTunnelId = hostnamePublicationBlocked && hasPersistedActiveTunnel
          ? sameAccountProvisioned!.tunnel!.id
          : (effectiveTunnelToPersist?.id ?? sameAccountProvisioned?.tunnel?.id ?? '');
        const prevTunnelOwned = Boolean(
          sameAccountProvisioned?.tunnel?.id && !sameAccountProvisioned.tunnel.adopted,
        );
        const replacedOwnedPrevTunnelId =
          !hostnamePublicationBlocked
          && prevTunnelOwned
          && prevTunnelId
          && effectiveTunnelToPersist
          && effectiveTunnelToPersist.id !== prevTunnelId
            ? prevTunnelId
            : '';
        if (replacedOwnedPrevTunnelId) {
          steps.push({
            name: 'zero-trust-tunnel-previous-retired',
            status: 'warning',
            message: `Previous owned Zero Trust Tunnel ${replacedOwnedPrevTunnelId} was replaced by ${effectiveTunnelToPersist!.id}; tracking it in retired tunnels for disable().`,
            resourceId: replacedOwnedPrevTunnelId,
          });
        }
        const pendingRetiredTunnelIds = [
          ...new Set([
            ...(sameAccountProvisioned?.tunnel?.retiredTunnelIds ?? []).filter(
              (id) => Boolean(id) && id !== activePersistedTunnelId,
            ),
            ...abortedReplacementTunnelIds.filter((id) => Boolean(id) && id !== activePersistedTunnelId),
            ...(replacedOwnedPrevTunnelId && replacedOwnedPrevTunnelId !== activePersistedTunnelId
              ? [replacedOwnedPrevTunnelId]
              : []),
          ]),
        ];
        const prevServiceTokenOwned = Boolean(
          sameAccountProvisioned?.access?.serviceTokenId
          && !sameAccountProvisioned.access.serviceTokenAdopted,
        );
        const replacedOwnedPrevServiceTokenId =
          !hostnamePublicationBlocked
          && prevServiceTokenOwned
          && sameAccountProvisioned?.access?.serviceTokenId
          && effectiveServiceTokenId
          && effectiveServiceTokenId !== sameAccountProvisioned.access.serviceTokenId
            ? sameAccountProvisioned.access.serviceTokenId
            : '';
        if (replacedOwnedPrevServiceTokenId) {
          steps.push({
            name: 'zero-trust-access-service-token-previous-retired',
            status: 'warning',
            message: `Previous owned Zero Trust Access service token ${replacedOwnedPrevServiceTokenId} was replaced by ${effectiveServiceTokenId}; tracking it in retired service tokens for disable().`,
            resourceId: replacedOwnedPrevServiceTokenId,
          });
        }
        const activePersistedServiceTokenId = hostnamePublicationBlocked
          ? (sameAccountProvisioned?.access?.serviceTokenId ?? '')
          : (effectiveServiceTokenId ?? sameAccountProvisioned?.access?.serviceTokenId ?? '');
        const pendingRetiredServiceTokenIds = [
          ...new Set([
            ...(sameAccountProvisioned?.access?.retiredServiceTokenIds ?? []).filter(
              (id) => Boolean(id) && id !== activePersistedServiceTokenId,
            ),
            ...abortedServiceTokenIds.filter(
              (id) => Boolean(id) && id !== activePersistedServiceTokenId,
            ),
            ...(replacedOwnedPrevServiceTokenId && replacedOwnedPrevServiceTokenId !== activePersistedServiceTokenId
              ? [replacedOwnedPrevServiceTokenId]
              : []),
          ]),
        ];
        const nextProvisionedTunnel = hostnamePublicationBlocked && hasPersistedActiveTunnel
          ? {
              ...sameAccountProvisioned!.tunnel!,
              ...(pendingRetiredTunnelIds.length > 0 ? { retiredTunnelIds: pendingRetiredTunnelIds } : {}),
            }
          : effectiveTunnelToPersist && (!hostnamePublicationBlocked || effectiveTunnelToPersist.created || !prevTunnelId)
            ? {
                id: effectiveTunnelToPersist.id,
                name: effectiveTunnelToPersist.name,
                ...(effectivePersistedHostname ? { hostname: effectivePersistedHostname } : {}),
                ...(!hostnamePublicationBlocked && effectiveTunnelServiceUrl
                  ? { serviceUrl: effectiveTunnelServiceUrl }
                  : effectiveTunnelToPersist.serviceUrl
                    ? { serviceUrl: effectiveTunnelToPersist.serviceUrl }
                    : {}),
                ...(tunnelAdopted ? { adopted: true } : {}),
                ...(pendingRetiredTunnelIds.length > 0 ? { retiredTunnelIds: pendingRetiredTunnelIds } : {}),
              }
            : pendingRetiredTunnelIds.length > 0
              ? {
                  id: sameAccountProvisioned?.tunnel?.id ?? '',
                  name: sameAccountProvisioned?.tunnel?.name ?? '',
                  ...(sameAccountProvisioned?.tunnel?.hostname
                    ? { hostname: sameAccountProvisioned.tunnel.hostname }
                    : {}),
                  ...(sameAccountProvisioned?.tunnel?.serviceUrl
                    ? { serviceUrl: sameAccountProvisioned.tunnel.serviceUrl }
                    : {}),
                  ...(sameAccountProvisioned?.tunnel?.adopted ? { adopted: true } : {}),
                  retiredTunnelIds: pendingRetiredTunnelIds,
                }
              : undefined;
        const nextProvisionedAccess = hostnamePublicationBlocked
          ? sameAccountProvisioned?.access
            ? {
                ...sameAccountProvisioned.access,
                ...(pendingRetiredAccessAppIds.length > 0 ? { retiredAppIds: pendingRetiredAccessAppIds } : {}),
                ...(pendingRetiredServiceTokenIds.length > 0
                  ? { retiredServiceTokenIds: pendingRetiredServiceTokenIds }
                  : {}),
              }
            : accessBlocked || abortedRotationAccessAppIds.length > 0 || abortedServiceTokenIds.length > 0 || effectiveServiceTokenId
              ? {
                  appId: '',
                  hostname: prevDaemonHostname || daemonHostname,
                  ...(teamDomain ? { teamDomain } : {}),
                  ...(effectiveServiceTokenId
                    ? {
                        serviceTokenId: effectiveServiceTokenId,
                        ...(accessServiceTokenAdopted ? { serviceTokenAdopted: true } : {}),
                      }
                    : {}),
                  ...(pendingRetiredAccessAppIds.length > 0 ? { retiredAppIds: pendingRetiredAccessAppIds } : {}),
                  ...(pendingRetiredServiceTokenIds.length > 0
                    ? { retiredServiceTokenIds: pendingRetiredServiceTokenIds }
                    : {}),
                }
              : undefined
          : effectiveAccessAppId
            ? {
                appId: effectiveAccessAppId,
                hostname: daemonHostname,
                ...(accessAppAdopted ? { appAdopted: true } : {}),
                ...(effectiveAccessAud ? { aud: effectiveAccessAud } : {}),
                ...(teamDomain ? { teamDomain } : {}),
                ...(effectiveServiceTokenId
                  ? {
                      serviceTokenId: effectiveServiceTokenId,
                      ...(accessServiceTokenAdopted ? { serviceTokenAdopted: true } : {}),
                    }
                  : {}),
                policyIds: accessOutcome?.policyIds ?? [],
                ...(pendingRetiredAccessAppIds.length > 0 ? { retiredAppIds: pendingRetiredAccessAppIds } : {}),
                ...(pendingRetiredServiceTokenIds.length > 0
                  ? { retiredServiceTokenIds: pendingRetiredServiceTokenIds }
                  : {}),
              }
            : effectiveServiceTokenId
              ? sameAccountProvisioned?.access?.appId
                ? {
                    ...sameAccountProvisioned.access,
                    serviceTokenId: effectiveServiceTokenId,
                    ...(accessServiceTokenAdopted ? { serviceTokenAdopted: true } : {}),
                    ...(pendingRetiredServiceTokenIds.length > 0
                      ? { retiredServiceTokenIds: pendingRetiredServiceTokenIds }
                      : {}),
                  }
                : {
                    appId: '',
                    hostname: daemonHostname,
                    ...(teamDomain ? { teamDomain } : {}),
                    serviceTokenId: effectiveServiceTokenId,
                    ...(accessServiceTokenAdopted ? { serviceTokenAdopted: true } : {}),
                    policyIds: accessOutcome?.policyIds ?? [],
                    ...(pendingRetiredServiceTokenIds.length > 0
                      ? { retiredServiceTokenIds: pendingRetiredServiceTokenIds }
                      : {}),
                  }
              : pendingRetiredServiceTokenIds.length > 0
                ? {
                    ...(sameAccountProvisioned?.access ?? { appId: '', hostname: daemonHostname }),
                    retiredServiceTokenIds: pendingRetiredServiceTokenIds,
                  }
                : undefined;
        // Retain previous hostname DNS records inside the DB transaction until AFTER commit;
        // retiring previous DNS records happens post-commit so a DB rollback never leaves a
        // recreated DNS record with a stale deleted record ID in SQLite.
        const mergedDns =
          dnsRecords.length > 0 && zone
            ? [
                ...(sameAccountProvisioned?.dns ?? []).filter(
                  (prevRec) =>
                    !dnsRecords.some((r) => normalizeHostname(r.name) === normalizeHostname(prevRec.name)),
                ),
                ...dnsRecords.map((r) => {
                  const normName = normalizeHostname(r.name);
                  const prevMatch = sameAccountProvisioned?.dns?.find(
                    (p) => (p.id && p.id === r.id) || normalizeHostname(p.name) === normName,
                  );
                  const isAdopted = Boolean(
                    adoptedDnsHostnames.has(normName)
                    || (r.comment !== DNS_RECORD_COMMENT && prevMatch?.adopted),
                  );
                  return {
                    id: r.id,
                    zoneId: zone.id,
                    name: r.name,
                    target: r.content,
                    ...(isAdopted ? { adopted: true } : {}),
                  };
                }),
              ]
            : undefined;
        this.state.runInTransaction(() => {
          this.state.updateConfig({
            ...(accountChanged ? ACCOUNT_SCOPED_CONFIG_RESET : {}),
            ...(clearStaleOpTokenRef ? { apiTokenRef: '' } : {}),
            ...(ok ? { enabled: true } : accountChanged ? { enabled: false } : {}),
            accountId,
            ...(zone && (!hostnamePublicationBlocked || !sameAccountConfig?.zoneId)
              ? { zoneId: zone.id, zoneName: zone.name }
              : {}),
            ...(daemonHostname && (!hostnamePublicationBlocked || !prevDaemonHostname) ? { daemonHostname } : {}),
            ...(workerHostname ? { workerHostname } : {}),
            ...(validatedInputServiceUrl && (!hostnamePublicationBlocked || !sameAccountConfig?.daemonBaseUrl)
              ? { daemonBaseUrl: validatedInputServiceUrl }
              : {}),
            ...(queuesOutcome
              ? {
                  queueName: queuesOutcome.queueName,
                  deadLetterQueueName: queuesOutcome.deadLetterQueueName,
                }
              : {}),
            ...(kvOutcome
              ? {
                  kvNamespaceName: kvOutcome.title,
                  kvNamespaceId: kvOutcome.namespaceId,
                }
              : {}),
            ...(r2Outcome ? { r2BucketName: r2Outcome.bucketName } : {}),
            ...(secretsStoreOutcome
              ? {
                  secretsStoreName: secretsStoreOutcome.storeName,
                  secretsStoreId: secretsStoreOutcome.storeId,
                }
              : {}),
            ...(effectiveTunnelToPersist && !hostnamePublicationBlocked
              ? {
                  tunnelId: effectiveTunnelToPersist.id,
                  tunnelName: effectiveTunnelToPersist.name,
                  ...(tunnelTokenRef
                    ? { tunnelTokenRef }
                    : prevTunnelId && effectiveTunnelToPersist.id !== prevTunnelId
                      ? { tunnelTokenRef: '' }
                      : {}),
                }
              : {}),
            ...(!hostnamePublicationBlocked && effectiveAccessAppId ? { accessAppId: effectiveAccessAppId } : {}),
            ...(!hostnamePublicationBlocked && effectiveAccessAud ? { accessAppAud: effectiveAccessAud } : {}),
            ...(teamDomain && (!hostnamePublicationBlocked || !sameAccountConfig?.accessTeamDomain)
              ? { accessTeamDomain: teamDomain }
              : {}),
            ...(!hostnamePublicationBlocked && effectiveServiceTokenId
              ? {
                  accessServiceTokenId: effectiveServiceTokenId,
                  ...(effectiveServiceTokenRef
                    ? { accessServiceTokenRef: effectiveServiceTokenRef }
                    : serviceTokenChanged
                      ? { accessServiceTokenRef: '' }
                      : {}),
                }
              : {}),
          });

          this.state.mergeProvisioned({
            accountId,
            ...(queuesOutcome ? { queues: queuesOutcome } : {}),
            ...(kvOutcome ? { kv: kvOutcome } : {}),
            ...(r2Outcome ? { r2: r2Outcome } : {}),
            ...(secretsStoreOutcome
              ? {
                  secretsStore: {
                    storeId: secretsStoreOutcome.storeId,
                    storeName: secretsStoreOutcome.storeName,
                    ...(secretsStoreOutcome.adopted ? { adopted: true } : {}),
                    secrets:
                      sameAccountProvisioned?.secretsStore?.storeId === secretsStoreOutcome.storeId
                        ? sameAccountProvisioned.secretsStore.secrets
                        : [],
                  },
                }
              : {}),
            ...(nextProvisionedTunnel ? { tunnel: nextProvisionedTunnel } : {}),
            ...(nextProvisionedAccess ? { access: nextProvisionedAccess } : {}),
            ...(mergedDns ? { dns: mergedDns } : {}),
          });

          if (effectiveTunnelToPersist && !hostnamePublicationBlocked) {
            this.state.upsertTunnel({
              id: effectiveTunnelToPersist.id,
              accountId,
              name: effectiveTunnelToPersist.name,
              ...(effectivePersistedHostname ? { hostname: effectivePersistedHostname } : {}),
              ...(effectiveTunnelServiceUrl ? { serviceUrl: effectiveTunnelServiceUrl } : {}),
              cnameTarget: effectiveTunnelToPersist.cnameTarget,
              status: connectorStatus?.state ?? 'provisioned',
              updatedAt: this.nowFn(),
            });
          }
        });
        transactionCommitted = true;

        if (accountChanged && !connectorStarted) {
          await this.connector.stop().catch(() => {});
        }
      }

      // Retire previous hostname's DNS CNAME strictly AFTER DB transaction commits so a failed DB
      // transaction never deletes a live DNS record or leaves SQLite holding a stale deleted record ID.
      const retiredDnsIds = new Set<string>();
      if (
        persist
        && components.dns
        && zone
        && daemonHostname
        && tunnelOutcome
        && !accessBlocked
        && !tunnelIngressBlocked
        && hostnameChanged
        && sameAccountProvisioned?.dns
        && sameAccountProvisioned.dns.length > 0
      ) {
        if (!newDaemonDnsRecord) {
          steps.push({
            name: 'dns-previous-daemon-cname-retired',
            status: 'warning',
            message: `Retained previous daemon DNS CNAME for ${prevDaemonHostname} because the replacement DNS CNAME for ${daemonHostname} was not published.`,
          });
        } else {
          for (const prevRec of sameAccountProvisioned.dns) {
            if (normalizeHostname(prevRec.name) !== prevDaemonHostname) continue;
            const prevRecId = prevRec.id;
            if (!prevRecId) continue;
            if (prevRec.adopted) {
              steps.push({
                name: 'dns-previous-daemon-cname-retired',
                status: 'warning',
                message: `Skipped deleting previous daemon DNS CNAME ${prevRec.name} because it was pre-existing (not created by GoodVibes).`,
                resourceId: prevRecId,
              });
              continue;
            }
            try {
              await client.deleteDnsRecord(prevRec.zoneId, prevRecId);
              retiredDnsIds.add(prevRecId);
              steps.push({
                name: 'dns-previous-daemon-cname-retired',
                status: 'ok',
                message: `Deleted previous daemon DNS CNAME ${prevRec.name} after rotating to ${daemonHostname}.`,
                resourceId: prevRecId,
              });
            } catch (delErr) {
              if (delErr instanceof CloudflareControlPlaneError && delErr.status === 404) {
                retiredDnsIds.add(prevRecId);
              } else {
                steps.push({
                  name: 'dns-previous-daemon-cname-retired',
                  status: 'warning',
                  message: `Could not delete previous daemon DNS CNAME ${prevRec.name}; retaining it in tracked DNS records for disable(): ${redactLocalText(delErr instanceof Error ? delErr.message : String(delErr), currentDynamicSecrets())}`,
                  resourceId: prevRecId,
                });
              }
            }
          }
          if (persist && retiredDnsIds.size > 0) {
            try {
              const latest = this.state.readProvisioned();
              if (latest && latest.accountId === accountId && latest.dns) {
                const remainingDns = latest.dns.filter((r) => !r.id || !retiredDnsIds.has(r.id));
                this.state.mergeProvisioned({
                  accountId,
                  dns: remainingDns,
                });
              }
            } catch (mergeErr) {
              steps.push({
                name: 'dns-previous-daemon-cname-retired',
                status: 'warning',
                message: `Deleted previous daemon DNS CNAME(s) but could not prune retired record IDs from local state: ${redactLocalText(mergeErr instanceof Error ? mergeErr.message : String(mergeErr), currentDynamicSecrets())}`,
              });
            }
          }
        }
      }

      const prevHostnameHasLiveDns = prevHostnameDnsRecords.some(
        (r) => !r.id || !retiredDnsIds.has(r.id),
      );
      const prevDnsRetirementConfirmed = Boolean(
        components.dns && zone && prevHostnameDnsRecords.length > 0 && !prevHostnameHasLiveDns,
      );

      if (shouldRetirePrevAccessApp) {
        const clearRetiredAppId = (): void => {
          if (!persist) return;
          try {
            const latest = this.state.readProvisioned();
            if (latest && latest.accountId === accountId && latest.access?.retiredAppIds?.includes(prevAccessAppId)) {
              const remainingRetired = latest.access.retiredAppIds.filter((id) => id !== prevAccessAppId);
              const { retiredAppIds: _oldRetired, ...restAccess } = latest.access;
              void _oldRetired;
              this.state.mergeProvisioned({
                accountId,
                access: {
                  ...restAccess,
                  ...(remainingRetired.length > 0 ? { retiredAppIds: remainingRetired } : {}),
                },
              });
            }
          } catch (mergeErr) {
            steps.push({
              name: 'zero-trust-access-previous-app-retired',
              status: 'warning',
              message: `Retired previous Access application ${prevAccessAppId} remotely but could not prune its ID from local state: ${redactLocalText(mergeErr instanceof Error ? mergeErr.message : String(mergeErr), currentDynamicSecrets())}`,
              resourceId: prevAccessAppId,
            });
          }
        };
        if (prevAccessAppAdopted) {
          steps.push({
            name: 'zero-trust-access-previous-app-retired',
            status: 'warning',
            message: `Skipped deleting previous Access application ${prevAccessAppId} for ${prevDaemonHostname} because it was pre-existing (not created by GoodVibes).`,
            resourceId: prevAccessAppId,
          });
        } else if (!prevDnsRetirementConfirmed) {
          steps.push({
            name: 'zero-trust-access-previous-app-retired',
            status: 'warning',
            message: !components.dns || prevHostnameDnsRecords.length === 0
              ? `Retained previous Access application ${prevAccessAppId} for ${prevDaemonHostname} because DNS for the previous hostname is externally managed; remove external DNS and delete the app via disable().`
              : `Retained previous Access application ${prevAccessAppId} for ${prevDaemonHostname} because its DNS CNAME is still live; it remains tracked for disable().`,
            resourceId: prevAccessAppId,
          });
        } else if (!prevTunnelIngressRetirementConfirmed) {
          steps.push({
            name: 'zero-trust-access-previous-app-retired',
            status: 'warning',
            message: `Retained previous Access application ${prevAccessAppId} for ${prevDaemonHostname} because removal of ${prevDaemonHostname} from Tunnel ingress could not be confirmed; it remains tracked for disable().`,
            resourceId: prevAccessAppId,
          });
        } else {
          try {
            await client.deleteAccessApplication(accountId, prevAccessAppId);
            clearRetiredAppId();
            steps.push({
              name: 'zero-trust-access-previous-app-retired',
              status: 'ok',
              message: `Deleted previous Access application ${prevAccessAppId} after rotating from ${prevDaemonHostname} to ${daemonHostname}.`,
              resourceId: prevAccessAppId,
            });
          } catch (delErr) {
            if (delErr instanceof CloudflareControlPlaneError && delErr.status === 404) {
              clearRetiredAppId();
              steps.push({
                name: 'zero-trust-access-previous-app-retired',
                status: 'ok',
                message: `Previous Access application ${prevAccessAppId} was already removed (404).`,
                resourceId: prevAccessAppId,
              });
            } else {
              steps.push({
                name: 'zero-trust-access-previous-app-retired',
                status: 'warning',
                message: `Could not delete previous Access application ${prevAccessAppId}; retaining it in tracked state for disable(): ${redactLocalText(delErr instanceof Error ? delErr.message : String(delErr), currentDynamicSecrets())}`,
                resourceId: prevAccessAppId,
              });
            }
          }
        }
      }

      return {
        ok,
        accountId,
        ...(zone ? { zoneId: zone.id, zoneName: zone.name } : {}),
        ...(daemonHostname ? { daemonHostname } : {}),
        ...(workerHostname ? { workerHostname } : {}),
        ...(queuesOutcome
          ? {
              queues: {
                queueId: queuesOutcome.queueId,
                queueName: queuesOutcome.queueName,
                deadLetterQueueId: queuesOutcome.deadLetterQueueId,
                deadLetterQueueName: queuesOutcome.deadLetterQueueName,
              },
            }
          : {}),
        ...(kvOutcome
          ? {
              kv: {
                namespaceId: kvOutcome.namespaceId,
                title: kvOutcome.title,
              },
            }
          : {}),
        ...(r2Outcome
          ? {
              r2: {
                bucketName: r2Outcome.bucketName,
              },
            }
          : {}),
        ...(secretsStoreOutcome
          ? {
              secretsStore: {
                storeId: secretsStoreOutcome.storeId,
                storeName: secretsStoreOutcome.storeName,
              },
            }
          : {}),
        ...(effectiveTunnelToPersist
          ? {
              tunnel: {
                id: effectiveTunnelToPersist.id,
                name: effectiveTunnelToPersist.name,
                cnameTarget: effectiveTunnelToPersist.cnameTarget,
                ...(tunnelTokenRef ? { tokenRef: tunnelTokenRef } : {}),
                ...(input.returnGeneratedSecrets && effectiveTunnelToPersist.token
                  ? { token: effectiveTunnelToPersist.token }
                  : {}),
              },
            }
          : {}),
        dnsRecords,
        ...(accessOutcome
          ? {
              access: {
                ...(effectiveAccessAppId ? { appId: effectiveAccessAppId } : {}),
                ...(effectiveAccessAud ? { aud: effectiveAccessAud } : {}),
                ...(teamDomain ? { teamDomain } : {}),
                ...(effectiveServiceTokenId ? { serviceTokenId: effectiveServiceTokenId } : {}),
                ...(effectiveServiceTokenRef ? { serviceTokenRef: effectiveServiceTokenRef } : {}),
                policyIds: abortedCreatedAccessApp ? [] : accessOutcome.policyIds,
                ...(input.returnGeneratedSecrets && !hostnamePublicationBlocked && !abortedNewServiceToken && accessOutcome.credentials
                  ? { credentials: accessOutcome.credentials }
                  : {}),
              },
            }
          : {}),
        steps,
        ...(connectorStatus ? { connector: connectorStatus } : {}),
      };
    } catch (err) {
      const secretsToRedact = currentDynamicSecrets();
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactLocalText(rawMsg, secretsToRedact);
      if (!transactionCommitted && input.rollbackOnFailure !== false) {
        if (connectorStarted) {
          await this.connector.stop().catch(() => {});
        }
        const rollbackSteps = await rollbackProvisionedResources(client, rollbackTracker, this.secretStore);
        const rolledSummary = rollbackSteps.map((s) => `${s.name}:${s.status}`).join(', ');
        throw new CloudflareControlPlaneError(
          redactLocalText(
            `Cloudflare provisioning failed (${safeMsg}); rollback executed [${rolledSummary || 'none'}]`,
            secretsToRedact,
          ),
          err instanceof CloudflareControlPlaneError ? err.code : 'CLOUDFLARE_PROVISION_FAILED',
          err instanceof CloudflareControlPlaneError ? err.status : 502,
        );
      }
      if (err instanceof CloudflareControlPlaneError) {
        throw new CloudflareControlPlaneError(safeMsg, err.code, err.status);
      }
      throw new Error(safeMsg);
    }
  }

  /** Clean deprovisioning & teardown: stops connector, optionally removes Access/DNS/Tunnel/Operational Token & vault secrets. */
  async disable(input: CloudflareDisableInput = {}): Promise<CloudflareDisableResult> {
    return this.enqueueWrite(async () => {
      const steps: CloudflareProvisionStep[] = [];
      await this.connector.stop();
      steps.push({ name: 'tunnel-connector-stop', status: 'ok', message: 'Stopped cloudflared tunnel connector.' });

      const config = this.state.readConfig();
      const provisioned = this.state.readProvisioned();
      const accountId = cleanString(input.accountId) || provisioned?.accountId || config.accountId;
      const sameAccountProvisioned = provisioned && provisioned.accountId === accountId ? provisioned : null;
      const sameAccountConfig = config.accountId === accountId ? config : null;

      let client: CloudflareApiClient | undefined;
      let cachedDisableSecrets: readonly string[] | undefined;
      const ensureClient = async (): Promise<CloudflareApiClient> => {
        if (!client) {
          const created = await this.createClientWithSecrets({
            ...input,
            accountId: accountId || undefined,
          });
          client = created.client;
          cachedDisableSecrets = created.baseSecrets;
        }
        return client;
      };
      const formatDisableErr = async (err: unknown): Promise<string> => {
        if (!cachedDisableSecrets) {
          try {
            cachedDisableSecrets = await collectExtraCloudflareSecrets(this.tokenCtx(), [
              cleanString(input.apiToken),
              cleanString(input.bootstrapToken),
            ]);
          } catch {
            cachedDisableSecrets = [cleanString(input.apiToken), cleanString(input.bootstrapToken)].filter(Boolean);
          }
        }
        const extra = [
          ...cachedDisableSecrets,
          ...(cleanString(input.apiToken) ? [cleanString(input.apiToken)] : []),
          ...(cleanString(input.bootstrapToken) ? [cleanString(input.bootstrapToken)] : []),
          ...(this.getExtraSecrets ? this.getExtraSecrets() : []),
        ];
        return redactLocalText(err instanceof Error ? err.message : String(err), extra);
      };

      const ignoreNotFound = async (op: () => Promise<unknown>): Promise<'deleted' | 'already-missing'> => {
        try {
          await op();
          return 'deleted';
        } catch (err) {
          if (err instanceof CloudflareControlPlaneError && err.status === 404) {
            return 'already-missing';
          }
          throw err;
        }
      };

      let nextProvisioned = sameAccountProvisioned ? { ...sameAccountProvisioned } : provisioned;

      // Strict reverse creation order after stopping the connector:
      // 1. Delete public DNS CNAME records FIRST in reverse creation order (before stripping Zero Trust Access)
      let dnsStillPresent = Boolean(sameAccountProvisioned?.dns && sameAccountProvisioned.dns.length > 0);
      if (input.deleteDns && sameAccountProvisioned?.dns && sameAccountProvisioned.dns.length > 0) {
        const remainingDns: NonNullable<typeof sameAccountProvisioned.dns>[number][] = [];
        for (const entry of [...sameAccountProvisioned.dns].reverse()) {
          if (!entry.id) {
            remainingDns.unshift(entry);
            continue;
          }
          if (entry.adopted) {
            remainingDns.unshift(entry);
            steps.push({
              name: 'delete-dns-record',
              status: 'warning',
              message: `Skipped deleting adopted DNS record ${entry.name} because it was pre-existing and not created by GoodVibes.`,
              resourceId: entry.id,
            });
            continue;
          }
          try {
            const api = await ensureClient();
            const dnsRes = await ignoreNotFound(() => api.deleteDnsRecord(entry.zoneId, entry.id!));
            steps.push({
              name: 'delete-dns-record',
              status: 'ok',
              message:
                dnsRes === 'deleted'
                  ? `Deleted DNS record ${entry.name}.`
                  : `DNS record ${entry.name} was already removed (404).`,
              resourceId: entry.id,
            });
          } catch (err) {
            remainingDns.unshift(entry);
            steps.push({
              name: 'delete-dns-record',
              status: 'warning',
              message: `Failed to delete DNS record ${entry.name}: ${await formatDisableErr(err)}`,
              resourceId: entry.id,
            });
          }
        }
        dnsStillPresent = remainingDns.length > 0;
        if (nextProvisioned) {
          if (remainingDns.length === 0) {
            const { dns: _removed, ...rest } = nextProvisioned;
            void _removed;
            nextProvisioned = rest;
          } else {
            nextProvisioned = { ...nextProvisioned, dns: remainingDns };
          }
        }
      }

      // 2. Remove Tunnel ingress / delete Zero Trust Tunnel STRICTLY BEFORE stripping Zero Trust Access
      //    so external or cached DNS and tunnel ingress NEVER remain live without edge Access protection.
      const accessAppId = sameAccountProvisioned?.access?.appId || sameAccountConfig?.accessAppId || '';
      const accessAppAdopted = Boolean(
        sameAccountProvisioned?.access?.appAdopted || !sameAccountProvisioned?.access?.appId,
      );
      const retiredAccessAppIds = (sameAccountProvisioned?.access?.retiredAppIds ?? []).filter(
        (id) => Boolean(id) && id !== accessAppId,
      );
      const accessServiceTokenId = sameAccountProvisioned?.access?.serviceTokenId || sameAccountConfig?.accessServiceTokenId || '';
      const accessServiceTokenAdopted = Boolean(
        sameAccountProvisioned?.access?.serviceTokenAdopted || !sameAccountProvisioned?.access?.serviceTokenId,
      );
      const retiredServiceTokenIds = (sameAccountProvisioned?.access?.retiredServiceTokenIds ?? []).filter(
        (id) => Boolean(id) && id !== accessServiceTokenId,
      );

      let tunnelDeleted = false;
      let deletedTunnelId: string | undefined;
      const targetTunnelId = sameAccountProvisioned?.tunnel?.id || sameAccountConfig?.tunnelId || '';
      const retiredTunnelIds = (sameAccountProvisioned?.tunnel?.retiredTunnelIds ?? []).filter(
        (id) => Boolean(id) && id !== targetTunnelId,
      );
      const remainingRetiredTunnelIds: string[] = [];
      const deletedRetiredTunnelIds: string[] = [];
      const tunnelAdopted = Boolean(
        sameAccountProvisioned?.tunnel?.adopted || !sameAccountProvisioned?.tunnel?.id,
      );
      let targetTunnelIngressStillLive = Boolean(targetTunnelId);
      let retiredTunnelsIngressStillLive = retiredTunnelIds.length > 0;
      const retiredAppsBlockedByTunnel = new Set<string>();

      const hostsToStrip = new Set<string>();
      const managedTunnelHost = normalizeHostname(
        sameAccountProvisioned?.tunnel?.hostname || sameAccountConfig?.daemonHostname || '',
      );
      const managedAccessHost = normalizeHostname(sameAccountProvisioned?.access?.hostname || '');
      if (managedTunnelHost) hostsToStrip.add(managedTunnelHost);
      if (managedAccessHost) hostsToStrip.add(managedAccessHost);
      for (const dnsEntry of sameAccountProvisioned?.dns ?? []) {
        const normalizedDnsHost = normalizeHostname(dnsEntry.name);
        if (normalizedDnsHost) hostsToStrip.add(normalizedDnsHost);
      }

      if (input.deleteTunnel && accountId && targetTunnelId) {
        const tunnelId = targetTunnelId;

        if (tunnelAdopted) {
          if (input.deleteAccess && retiredAccessAppIds.length > 0) {
            for (const retiredId of retiredAccessAppIds) {
              try {
                const api = await ensureClient();
                const retiredApp = await api.getAccessApplication(accountId, retiredId);
                const retiredHost = normalizeHostname(retiredApp.domain);
                if (retiredApp.name === ACCESS_APP_NAME && retiredHost) {
                  hostsToStrip.add(retiredHost);
                } else {
                  retiredAppsBlockedByTunnel.add(retiredId);
                }
              } catch (err) {
                if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) {
                  retiredAppsBlockedByTunnel.add(retiredId);
                }
              }
            }
          }
          if (hostsToStrip.size > 0) {
            try {
              const api = await ensureClient();
              const currentCfg = await api.getTunnelConfiguration(accountId, tunnelId);
              const filteredIngress = currentCfg.ingress.filter(
                (r) => !hostsToStrip.has(normalizeHostname(r.hostname)),
              );
              if (filteredIngress.length !== currentCfg.ingress.length) {
                await api.updateTunnelConfiguration(accountId, tunnelId, {
                  ingress: normalizeTunnelIngressForRestore(filteredIngress),
                  ...(currentCfg.warpRouting ? { warpRouting: currentCfg.warpRouting } : {}),
                });
                steps.push({
                  name: 'delete-tunnel-ingress',
                  status: 'ok',
                  message: `Removed GoodVibes ingress rule for ${[...hostsToStrip].join(', ')} from adopted shared Zero Trust Tunnel ${tunnelId}.`,
                  resourceId: tunnelId,
                });
              }
              targetTunnelIngressStillLive = false;
            } catch (err) {
              if (err instanceof CloudflareControlPlaneError && err.status === 404) {
                targetTunnelIngressStillLive = false;
              } else {
                targetTunnelIngressStillLive = true;
                steps.push({
                  name: 'delete-tunnel-ingress',
                  status: 'warning',
                  message: `Could not strip GoodVibes ingress rule for ${[...hostsToStrip].join(', ')} from adopted Zero Trust Tunnel ${tunnelId}: ${await formatDisableErr(err)}`,
                  resourceId: tunnelId,
                });
              }
            }
          } else {
            targetTunnelIngressStillLive = true;
          }
          steps.push({
            name: 'delete-tunnel',
            status: 'warning',
            message: `Skipped deleting adopted Zero Trust Tunnel ${tunnelId} because it was pre-existing and not created by GoodVibes.`,
            resourceId: tunnelId,
          });
        } else {
          // Best-effort strip of GoodVibes ingress rules on owned tunnel prior to deletion so even if
          // deleteTunnel fails (e.g. HTTP 400 active edge connection), the hostname is unrouted if possible.
          if (hostsToStrip.size > 0) {
            try {
              const api = await ensureClient();
              const currentCfg = await api.getTunnelConfiguration(accountId, tunnelId);
              const filteredIngress = currentCfg.ingress.filter(
                (r) => !hostsToStrip.has(normalizeHostname(r.hostname)),
              );
              if (filteredIngress.length !== currentCfg.ingress.length) {
                await api.updateTunnelConfiguration(accountId, tunnelId, {
                  ingress: normalizeTunnelIngressForRestore(filteredIngress),
                  ...(currentCfg.warpRouting ? { warpRouting: currentCfg.warpRouting } : {}),
                });
                steps.push({
                  name: 'delete-tunnel-ingress',
                  status: 'ok',
                  message: `Removed GoodVibes ingress rule for ${[...hostsToStrip].join(', ')} from Zero Trust Tunnel ${tunnelId} prior to deletion.`,
                  resourceId: tunnelId,
                });
              }
            } catch (err) {
              if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) {
                steps.push({
                  name: 'delete-tunnel-ingress',
                  status: 'warning',
                  message: `Could not strip GoodVibes ingress rule for ${[...hostsToStrip].join(', ')} from Zero Trust Tunnel ${tunnelId} prior to deletion: ${await formatDisableErr(err)}`,
                  resourceId: tunnelId,
                });
              }
            }
          }
          try {
            const api = await ensureClient();
            const tunRes = await ignoreNotFound(() => api.deleteTunnel(accountId, tunnelId));
            tunnelDeleted = true;
            deletedTunnelId = tunnelId;
            targetTunnelIngressStillLive = false;
            steps.push({
              name: 'delete-tunnel',
              status: 'ok',
              message:
                tunRes === 'deleted'
                  ? `Deleted Zero Trust Tunnel ${tunnelId}.`
                  : `Zero Trust Tunnel ${tunnelId} was already removed (404).`,
              resourceId: tunnelId,
            });
            if (sameAccountProvisioned && nextProvisioned) {
              const { tunnel: _removed, ...rest } = nextProvisioned;
              void _removed;
              nextProvisioned = rest;
            }
          } catch (err) {
            targetTunnelIngressStillLive = true;
            steps.push({
              name: 'delete-tunnel',
              status: 'warning',
              message: `Failed to delete Zero Trust Tunnel ${tunnelId}: ${await formatDisableErr(err)}`,
              resourceId: tunnelId,
            });
          }
        }
      }

      if (input.deleteTunnel && accountId && retiredTunnelIds.length > 0) {
        for (const retiredTid of retiredTunnelIds) {
          // Best-effort strip of GoodVibes ingress rules on retired owned tunnel prior to deletion
          if (hostsToStrip.size > 0) {
            try {
              const api = await ensureClient();
              const currentCfg = await api.getTunnelConfiguration(accountId, retiredTid);
              const filteredIngress = currentCfg.ingress.filter(
                (r) => !hostsToStrip.has(normalizeHostname(r.hostname)),
              );
              if (filteredIngress.length !== currentCfg.ingress.length) {
                await api.updateTunnelConfiguration(accountId, retiredTid, {
                  ingress: normalizeTunnelIngressForRestore(filteredIngress),
                  ...(currentCfg.warpRouting ? { warpRouting: currentCfg.warpRouting } : {}),
                });
                steps.push({
                  name: 'delete-retired-tunnel-ingress',
                  status: 'ok',
                  message: `Removed GoodVibes ingress rule for ${[...hostsToStrip].join(', ')} from retired Zero Trust Tunnel ${retiredTid} prior to deletion.`,
                  resourceId: retiredTid,
                });
              }
            } catch (err) {
              if (!(err instanceof CloudflareControlPlaneError && err.status === 404)) {
                steps.push({
                  name: 'delete-retired-tunnel-ingress',
                  status: 'warning',
                  message: `Could not strip GoodVibes ingress rule for ${[...hostsToStrip].join(', ')} from retired Zero Trust Tunnel ${retiredTid} prior to deletion: ${await formatDisableErr(err)}`,
                  resourceId: retiredTid,
                });
              }
            }
          }
          try {
            const api = await ensureClient();
            const tunRes = await ignoreNotFound(() => api.deleteTunnel(accountId, retiredTid));
            deletedRetiredTunnelIds.push(retiredTid);
            steps.push({
              name: 'delete-retired-tunnel',
              status: 'ok',
              message:
                tunRes === 'deleted'
                  ? `Deleted retired Zero Trust Tunnel ${retiredTid}.`
                  : `Retired Zero Trust Tunnel ${retiredTid} was already removed (404).`,
              resourceId: retiredTid,
            });
          } catch (err) {
            remainingRetiredTunnelIds.push(retiredTid);
            steps.push({
              name: 'delete-retired-tunnel',
              status: 'warning',
              message: `Failed to delete retired Zero Trust Tunnel ${retiredTid}: ${await formatDisableErr(err)}`,
              resourceId: retiredTid,
            });
          }
        }
        retiredTunnelsIngressStillLive = remainingRetiredTunnelIds.length > 0;
        if (sameAccountProvisioned && nextProvisioned) {
          if (remainingRetiredTunnelIds.length === 0) {
            if (nextProvisioned.tunnel) {
              if (!nextProvisioned.tunnel.id) {
                const { tunnel: _removed, ...rest } = nextProvisioned;
                void _removed;
                nextProvisioned = rest;
              } else {
                const { retiredTunnelIds: _removedRetired, ...baseTunnel } = nextProvisioned.tunnel;
                void _removedRetired;
                nextProvisioned = { ...nextProvisioned, tunnel: baseTunnel };
              }
            }
          } else if (nextProvisioned.tunnel) {
            nextProvisioned = {
              ...nextProvisioned,
              tunnel: {
                ...nextProvisioned.tunnel,
                retiredTunnelIds: remainingRetiredTunnelIds,
              },
            };
          } else {
            nextProvisioned = {
              ...nextProvisioned,
              tunnel: {
                id: '',
                name: '',
                retiredTunnelIds: remainingRetiredTunnelIds,
              },
            };
          }
        }
      }

      // Fail closed: Access edge protection MUST NOT be stripped while either the active tunnel
      // or any tracked retired tunnel remains live.
      const tunnelIngressStillLive = targetTunnelIngressStillLive || retiredTunnelsIngressStillLive;

      // 3. Delete Zero Trust Access ONLY AFTER both DNS deletion AND Tunnel ingress removal / Tunnel deletion
      //    succeeded (fail closed if DNS or Tunnel ingress remains live, or if adopted/pre-existing).
      let accessAppDeleted = false;
      const remainingRetiredAccessAppIds: string[] = [];
      let accessServiceTokenDeleted = false;
      const remainingRetiredServiceTokenIds: string[] = [];

      const accessWithholdReason = (): string => {
        const reasons: string[] = [];
        if (dnsStillPresent) reasons.push('one or more DNS records could not be deleted');
        if (tunnelIngressStillLive) {
          reasons.push(
            input.deleteTunnel
              ? 'Zero Trust Tunnel ingress removal or tunnel deletion did not succeed'
              : 'Zero Trust Tunnel remains active (deleteTunnel was not requested)',
          );
        }
        return reasons.join(' and ');
      };

      if (input.deleteAccess && accountId) {
        if (accessAppId) {
          if (accessAppAdopted) {
            steps.push({
              name: 'delete-access-app',
              status: 'warning',
              message: `Skipped deleting adopted Access application ${accessAppId} because it was pre-existing and not created by GoodVibes.`,
              resourceId: accessAppId,
            });
          } else if (dnsStillPresent || tunnelIngressStillLive) {
            steps.push({
              name: 'delete-access-app',
              status: 'warning',
              message: `Withheld deleting Access application ${accessAppId} because ${accessWithholdReason()}.`,
              resourceId: accessAppId,
            });
          } else {
            try {
              const api = await ensureClient();
              const appRes = await ignoreNotFound(() => api.deleteAccessApplication(accountId, accessAppId));
              accessAppDeleted = true;
              steps.push({
                name: 'delete-access-app',
                status: 'ok',
                message:
                  appRes === 'deleted'
                    ? `Deleted Access application ${accessAppId}.`
                    : `Access application ${accessAppId} was already removed (404).`,
                resourceId: accessAppId,
              });
            } catch (err) {
              steps.push({
                name: 'delete-access-app',
                status: 'warning',
                message: `Failed to delete Access application ${accessAppId}: ${await formatDisableErr(err)}`,
                resourceId: accessAppId,
              });
            }
          }
        }
        for (const retiredId of retiredAccessAppIds) {
          if (dnsStillPresent || tunnelIngressStillLive || retiredAppsBlockedByTunnel.has(retiredId)) {
            remainingRetiredAccessAppIds.push(retiredId);
            const reason =
              dnsStillPresent || tunnelIngressStillLive
                ? accessWithholdReason()
                : 'removal of its hostname from the adopted Zero Trust Tunnel ingress could not be verified';
            steps.push({
              name: 'delete-retired-access-app',
              status: 'warning',
              message: `Withheld deleting retired Access application ${retiredId} because ${reason}.`,
              resourceId: retiredId,
            });
          } else {
            try {
              const api = await ensureClient();
              const appRes = await ignoreNotFound(() => api.deleteAccessApplication(accountId, retiredId));
              steps.push({
                name: 'delete-retired-access-app',
                status: 'ok',
                message:
                  appRes === 'deleted'
                    ? `Deleted retired Access application ${retiredId}.`
                    : `Retired Access application ${retiredId} was already removed (404).`,
                resourceId: retiredId,
              });
            } catch (err) {
              remainingRetiredAccessAppIds.push(retiredId);
              steps.push({
                name: 'delete-retired-access-app',
                status: 'warning',
                message: `Failed to delete retired Access application ${retiredId}: ${await formatDisableErr(err)}`,
                resourceId: retiredId,
              });
            }
          }
        }
        if (accessServiceTokenId) {
          if (accessServiceTokenAdopted) {
            steps.push({
              name: 'delete-access-service-token',
              status: 'warning',
              message: `Skipped deleting adopted Access service token ${accessServiceTokenId} because it was pre-existing and not created by GoodVibes.`,
              resourceId: accessServiceTokenId,
            });
          } else {
            try {
              const api = await ensureClient();
              const stRes = await ignoreNotFound(() => api.deleteAccessServiceToken(accountId, accessServiceTokenId));
              accessServiceTokenDeleted = true;
              steps.push({
                name: 'delete-access-service-token',
                status: 'ok',
                message:
                  stRes === 'deleted'
                    ? `Deleted Access service token ${accessServiceTokenId}.`
                    : `Access service token ${accessServiceTokenId} was already removed (404).`,
                resourceId: accessServiceTokenId,
              });
            } catch (err) {
              steps.push({
                name: 'delete-access-service-token',
                status: 'warning',
                message: `Failed to delete Access service token ${accessServiceTokenId}: ${await formatDisableErr(err)}`,
                resourceId: accessServiceTokenId,
              });
            }
          }
        }
        for (const retiredStId of retiredServiceTokenIds) {
          try {
            const api = await ensureClient();
            const stRes = await ignoreNotFound(() => api.deleteAccessServiceToken(accountId, retiredStId));
            steps.push({
              name: 'delete-retired-access-service-token',
              status: 'ok',
              message:
                stRes === 'deleted'
                  ? `Deleted retired Access service token ${retiredStId}.`
                  : `Retired Access service token ${retiredStId} was already removed (404).`,
              resourceId: retiredStId,
            });
          } catch (err) {
            remainingRetiredServiceTokenIds.push(retiredStId);
            steps.push({
              name: 'delete-retired-access-service-token',
              status: 'warning',
              message: `Failed to delete retired Access service token ${retiredStId}: ${await formatDisableErr(err)}`,
              resourceId: retiredStId,
            });
          }
        }
        if (sameAccountProvisioned && nextProvisioned?.access) {
          const appGone = !accessAppId || accessAppDeleted;
          const retiredGone = remainingRetiredAccessAppIds.length === 0;
          const stGone = !accessServiceTokenId || accessServiceTokenDeleted;
          const retiredStGone = remainingRetiredServiceTokenIds.length === 0;
          if (appGone && retiredGone && stGone && retiredStGone) {
            const { access: _removed, ...rest } = nextProvisioned;
            void _removed;
            nextProvisioned = rest;
          } else {
            const {
              serviceTokenId: _removedSt,
              retiredAppIds: _removedRetired,
              retiredServiceTokenIds: _removedRetiredSt,
              ...baseAccess
            } = nextProvisioned.access;
            void _removedSt;
            void _removedRetired;
            void _removedRetiredSt;
            nextProvisioned = {
              ...nextProvisioned,
              access: {
                ...baseAccess,
                ...(appGone ? { appId: '' } : {}),
                ...(!stGone && nextProvisioned.access.serviceTokenId
                  ? { serviceTokenId: nextProvisioned.access.serviceTokenId }
                  : {}),
                ...(!retiredGone ? { retiredAppIds: remainingRetiredAccessAppIds } : {}),
                ...(!retiredStGone ? { retiredServiceTokenIds: remainingRetiredServiceTokenIds } : {}),
              },
            };
          }
        }
      }

      // 4. Delete data-plane resources in strict reverse creation order (matching rollbackProvisionedResources):
      //    Secrets Store -> R2 -> KV -> Queues (main queue BEFORE DLQ)
      let secretsStoreDeleted = false;
      const targetSecretsStoreId = sameAccountProvisioned?.secretsStore?.storeId || sameAccountConfig?.secretsStoreId || '';
      const secretsStoreAdopted = Boolean(
        sameAccountProvisioned?.secretsStore?.adopted || !sameAccountProvisioned?.secretsStore?.storeId,
      );
      if (input.deleteSecretsStore && accountId && targetSecretsStoreId) {
        const storeId = targetSecretsStoreId;
        if (secretsStoreAdopted) {
          steps.push({
            name: 'delete-secrets-store',
            status: 'warning',
            message: `Skipped deleting adopted Cloudflare Secrets Store ${sameAccountProvisioned?.secretsStore?.storeName || storeId} (${storeId}) because it was pre-existing and not created by GoodVibes.`,
            resourceId: storeId,
          });
        } else {
          try {
            const api = await ensureClient();
            const ssRes = await ignoreNotFound(() => api.deleteSecretsStore(accountId, storeId));
            secretsStoreDeleted = true;
            steps.push({
              name: 'delete-secrets-store',
              status: 'ok',
              message:
                ssRes === 'deleted'
                  ? `Deleted Secrets Store ${storeId}.`
                  : `Secrets Store ${storeId} was already removed (404).`,
              resourceId: storeId,
            });
            if (sameAccountProvisioned && nextProvisioned) {
              const { secretsStore: _removed, ...rest } = nextProvisioned;
              void _removed;
              nextProvisioned = rest;
            }
          } catch (err) {
            steps.push({
              name: 'delete-secrets-store',
              status: 'warning',
              message: `Failed to delete Secrets Store ${storeId}: ${await formatDisableErr(err)}`,
              resourceId: storeId,
            });
          }
        }
      }

      if (input.deleteR2 && accountId && sameAccountProvisioned?.r2?.bucketName) {
        const bucketName = sameAccountProvisioned.r2.bucketName;
        if (sameAccountProvisioned.r2.adopted) {
          steps.push({
            name: 'delete-r2-bucket',
            status: 'warning',
            message: `Skipped deleting adopted R2 bucket ${bucketName} because it was pre-existing and not created by GoodVibes.`,
            resourceId: bucketName,
          });
        } else {
          try {
            const api = await ensureClient();
            const r2Res = await ignoreNotFound(() => api.deleteR2Bucket(accountId, bucketName));
            steps.push({
              name: 'delete-r2-bucket',
              status: 'ok',
              message:
                r2Res === 'deleted'
                  ? `Deleted R2 bucket ${bucketName}.`
                  : `R2 bucket ${bucketName} was already removed (404).`,
              resourceId: bucketName,
            });
            if (sameAccountProvisioned && nextProvisioned) {
              const { r2: _removed, ...rest } = nextProvisioned;
              void _removed;
              nextProvisioned = rest;
            }
          } catch (err) {
            steps.push({
              name: 'delete-r2-bucket',
              status: 'warning',
              message: `Failed to delete R2 bucket ${bucketName}: ${await formatDisableErr(err)}`,
              resourceId: bucketName,
            });
          }
        }
      }

      let kvDeleted = false;
      const targetKvId = sameAccountProvisioned?.kv?.namespaceId || sameAccountConfig?.kvNamespaceId || '';
      const kvAdopted = Boolean(
        sameAccountProvisioned?.kv?.adopted || !sameAccountProvisioned?.kv?.namespaceId,
      );
      if (input.deleteKv && accountId && targetKvId) {
        const nsId = targetKvId;
        if (kvAdopted) {
          steps.push({
            name: 'delete-kv-namespace',
            status: 'warning',
            message: `Skipped deleting adopted KV namespace ${nsId} because it was pre-existing and not created by GoodVibes.`,
            resourceId: nsId,
          });
        } else {
          try {
            const api = await ensureClient();
            const kvRes = await ignoreNotFound(() => api.deleteKvNamespace(accountId, nsId));
            kvDeleted = true;
            steps.push({
              name: 'delete-kv-namespace',
              status: 'ok',
              message:
                kvRes === 'deleted'
                  ? `Deleted KV namespace ${nsId}.`
                  : `KV namespace ${nsId} was already removed (404).`,
              resourceId: nsId,
            });
            if (sameAccountProvisioned && nextProvisioned) {
              const { kv: _removed, ...rest } = nextProvisioned;
              void _removed;
              nextProvisioned = rest;
            }
          } catch (err) {
            steps.push({
              name: 'delete-kv-namespace',
              status: 'warning',
              message: `Failed to delete KV namespace ${nsId}: ${await formatDisableErr(err)}`,
              resourceId: nsId,
            });
          }
        }
      }

      if (input.deleteQueues && accountId && sameAccountProvisioned?.queues) {
        const qInfo = sameAccountProvisioned.queues;
        let mainDeleted = !qInfo.queueId;
        let dlqDeleted = !qInfo.deadLetterQueueId;
        if (qInfo.queueId) {
          if (qInfo.queueAdopted) {
            steps.push({
              name: 'delete-queue',
              status: 'warning',
              message: `Skipped deleting adopted Queue ${qInfo.queueName} because it was pre-existing and not created by GoodVibes.`,
              resourceId: qInfo.queueId,
            });
          } else {
            try {
              const api = await ensureClient();
              const qRes = await ignoreNotFound(() => api.deleteQueue(accountId, qInfo.queueId));
              mainDeleted = true;
              steps.push({
                name: 'delete-queue',
                status: 'ok',
                message:
                  qRes === 'deleted'
                    ? `Deleted Queue ${qInfo.queueName}.`
                    : `Queue ${qInfo.queueName} was already removed (404).`,
                resourceId: qInfo.queueId,
              });
            } catch (err) {
              steps.push({
                name: 'delete-queue',
                status: 'warning',
                message: `Failed to delete Queue ${qInfo.queueName}: ${await formatDisableErr(err)}`,
                resourceId: qInfo.queueId,
              });
            }
          }
        }
        if (qInfo.deadLetterQueueId) {
          if (qInfo.deadLetterQueueAdopted) {
            steps.push({
              name: 'delete-dead-letter-queue',
              status: 'warning',
              message: `Skipped deleting adopted dead-letter Queue ${qInfo.deadLetterQueueName} because it was pre-existing and not created by GoodVibes.`,
              resourceId: qInfo.deadLetterQueueId,
            });
          } else {
            try {
              const api = await ensureClient();
              const dlqRes = await ignoreNotFound(() => api.deleteQueue(accountId, qInfo.deadLetterQueueId));
              dlqDeleted = true;
              steps.push({
                name: 'delete-dead-letter-queue',
                status: 'ok',
                message:
                  dlqRes === 'deleted'
                    ? `Deleted dead-letter Queue ${qInfo.deadLetterQueueName}.`
                    : `Dead-letter Queue ${qInfo.deadLetterQueueName} was already removed (404).`,
                resourceId: qInfo.deadLetterQueueId,
              });
            } catch (err) {
              steps.push({
                name: 'delete-dead-letter-queue',
                status: 'warning',
                message: `Failed to delete dead-letter Queue ${qInfo.deadLetterQueueName}: ${await formatDisableErr(err)}`,
                resourceId: qInfo.deadLetterQueueId,
              });
            }
          }
        }
        if (sameAccountProvisioned && nextProvisioned?.queues) {
          if (mainDeleted && dlqDeleted) {
            const { queues: _removed, ...rest } = nextProvisioned;
            void _removed;
            nextProvisioned = rest;
          } else {
            nextProvisioned = {
              ...nextProvisioned,
              queues: {
                ...nextProvisioned.queues,
                ...(mainDeleted ? { queueId: '' } : {}),
                ...(dlqDeleted ? { deadLetterQueueId: '' } : {}),
              },
            };
          }
        }
      }

      if (accountId && (input.disableCron || input.disableWorkerSubdomain)) {
        const workerName = cleanString(input.workerName) || sameAccountProvisioned?.worker?.name || sameAccountConfig?.workerName || '';
        const workerAdopted = Boolean(
          !sameAccountProvisioned?.worker?.name
            || sameAccountProvisioned.worker.adopted
            || sameAccountProvisioned.worker.name !== workerName,
        );
        if (workerAdopted && workerName) {
          steps.push({
            name: 'disable-worker',
            status: 'warning',
            message: `Skipped modifying adopted Worker ${workerName} because it was pre-existing and not created by GoodVibes.`,
            resourceId: workerName,
          });
        } else {
          if (input.disableCron && workerName) {
            try {
              const api = await ensureClient();
              await ignoreNotFound(() => api.updateWorkerSchedules(accountId, workerName, []));
              steps.push({ name: 'disable-worker-cron', status: 'ok', message: `Cleared cron schedules for ${workerName}.` });
            } catch (err) {
              steps.push({
                name: 'disable-worker-cron',
                status: 'warning',
                message: `Failed to clear cron schedules for ${workerName}: ${await formatDisableErr(err)}`,
              });
            }
          }
          if (input.disableWorkerSubdomain && workerName) {
            try {
              const api = await ensureClient();
              await ignoreNotFound(() => api.disableWorkerSubdomain(accountId, workerName));
              steps.push({ name: 'disable-worker-subdomain', status: 'ok', message: `Disabled workers.dev subdomain for ${workerName}.` });
            } catch (err) {
              steps.push({
                name: 'disable-worker-subdomain',
                status: 'warning',
                message: `Failed to disable workers.dev subdomain for ${workerName}: ${await formatDisableErr(err)}`,
              });
            }
          }
          if (workerName) {
            try {
              const api = await ensureClient();
              await ignoreNotFound(() => api.deleteWorkerSecret(accountId, workerName, WORKER_OPERATOR_TOKEN_SECRET));
            } catch (err) {
              steps.push({
                name: 'delete-worker-secret',
                status: 'warning',
                message: `Failed to delete worker secret for ${workerName}: ${await formatDisableErr(err)}`,
              });
            }
          }
        }
      }

      let opTokenRevoked = false;
      if (input.revokeOperationalToken) {
        const opRecord = this.operationalTokens.readRecord();
        if (opRecord && (!accountId || opRecord.accountId === accountId)) {
          try {
            const bootstrapToken = cleanString(input.bootstrapToken);
            let revClient: CloudflareApiClient;
            if (bootstrapToken) {
              const rev = await this.createClientForToken(bootstrapToken);
              revClient = rev.client;
              cachedDisableSecrets = rev.baseSecrets;
            } else {
              revClient = await ensureClient();
            }
            const revRes = await ignoreNotFound(() => revClient.revokeUserToken(opRecord.tokenId));
            this.operationalTokens.clearRecord();
            await this.operationalTokens.deleteSecret(CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
            opTokenRevoked = true;
            steps.push({
              name: 'revoke-operational-token',
              status: 'ok',
              message:
                revRes === 'deleted'
                  ? `Revoked operational token ${opRecord.tokenId}.`
                  : `Operational token ${opRecord.tokenId} was already revoked (404).`,
              resourceId: opRecord.tokenId,
            });
          } catch (err) {
            steps.push({
              name: 'revoke-operational-token',
              status: 'warning',
              message: `Failed to revoke operational token ${opRecord.tokenId}: ${await formatDisableErr(err)}`,
              resourceId: opRecord.tokenId,
            });
          }
        }
      }

      const clearedVaultKeys = new Set<string>();
      if (input.clearVaultSecrets) {
        if (!this.secretStore?.delete) {
          steps.push({
            name: 'clear-vault-secrets',
            status: 'warning',
            message: 'Secret vault does not support deletion; Cloudflare secrets were not cleared.',
          });
        } else {
          const keysToClear = new Set<string>(CLOUDFLARE_VAULT_SECRET_KEYS);
          for (const ref of [
            config.apiTokenRef,
            config.tunnelTokenRef,
            config.accessServiceTokenRef,
            config.workerTokenRef,
            config.workerClientTokenRef,
          ]) {
            const customKey = extractVaultSecretKey(ref);
            if (customKey) keysToClear.add(customKey);
          }
          const failedKeys: string[] = [];
          for (const key of keysToClear) {
            try {
              await this.secretStore.delete(key);
              clearedVaultKeys.add(key);
            } catch {
              failedKeys.push(key);
            }
          }
          const preserveOpRecordForRetry =
            Boolean(input.revokeOperationalToken) && !opTokenRevoked && this.operationalTokens.readRecord() !== null;
          if (clearedVaultKeys.has(CLOUDFLARE_OPERATIONAL_TOKEN_KEY) && !preserveOpRecordForRetry) {
            this.operationalTokens.clearRecord();
          }
          steps.push({
            name: 'clear-vault-secrets',
            status: failedKeys.length === 0 ? 'ok' : 'warning',
            message:
              failedKeys.length === 0
                ? 'Cleared Cloudflare secrets from vault.'
                : `Cleared Cloudflare secrets from vault except: ${failedKeys.join(', ')}.`,
          });
        }
      }

      if (input.persistConfig !== false) {
        const apiTokenVaultKey = extractVaultSecretKey(config.apiTokenRef);
        const shouldClearRef = (ref: string, defaultKeys: readonly string[]): boolean => {
          const refKey = extractVaultSecretKey(ref);
          if (refKey) return clearedVaultKeys.has(refKey);
          if (cleanString(ref).length > 0) return false;
          return defaultKeys.every((k) => clearedVaultKeys.has(k));
        };
        const shouldClearApiTokenRef = shouldClearRef(config.apiTokenRef, [
          CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
          CLOUDFLARE_API_TOKEN_KEY,
        ]);
        const shouldClearTunnelTokenRef = shouldClearRef(config.tunnelTokenRef, [CLOUDFLARE_TUNNEL_TOKEN_KEY]);
        const shouldClearAccessTokenRef = shouldClearRef(config.accessServiceTokenRef, [CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY]);
        const shouldClearWorkerOpRef = shouldClearRef(config.workerTokenRef, [CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY]);
        const shouldClearWorkerClientRef = shouldClearRef(config.workerClientTokenRef, [CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY]);

        const accessFullyCleared = Boolean(
          input.deleteAccess
            && (!accessAppId || accessAppDeleted)
            && remainingRetiredAccessAppIds.length === 0
            && (!accessServiceTokenId || accessServiceTokenDeleted)
            && remainingRetiredServiceTokenIds.length === 0
            && (!sameAccountProvisioned || !nextProvisioned?.access),
        );

        this.state.runInTransaction(() => {
          if (tunnelDeleted && deletedTunnelId) {
            this.state.deleteTunnel(deletedTunnelId, accountId || undefined);
          }
          for (const retiredTid of deletedRetiredTunnelIds) {
            this.state.deleteTunnel(retiredTid, accountId || undefined);
          }
          this.state.updateConfig({
            enabled: false,
            ...(sameAccountConfig && tunnelDeleted ? { tunnelId: '', tunnelTokenRef: '' } : {}),
            ...(sameAccountConfig && kvDeleted ? { kvNamespaceId: '' } : {}),
            ...(sameAccountConfig && secretsStoreDeleted ? { secretsStoreId: '' } : {}),
            ...(sameAccountConfig && input.deleteAccess && accessAppDeleted ? { accessAppId: '', accessAppAud: '' } : {}),
            ...(sameAccountConfig && input.deleteAccess && accessServiceTokenDeleted ? { accessServiceTokenId: '', accessServiceTokenRef: '' } : {}),
            ...(sameAccountConfig && accessFullyCleared ? { accessTeamDomain: '' } : {}),
            ...(sameAccountConfig
            && input.revokeOperationalToken
            && opTokenRevoked
            && apiTokenVaultKey === CLOUDFLARE_OPERATIONAL_TOKEN_KEY
              ? { apiTokenRef: '' }
              : {}),
            ...(input.clearVaultSecrets
              ? {
                  ...(shouldClearApiTokenRef ? { apiTokenRef: '' } : {}),
                  ...(shouldClearTunnelTokenRef ? { tunnelTokenRef: '' } : {}),
                  ...(shouldClearAccessTokenRef ? { accessServiceTokenRef: '' } : {}),
                  ...(shouldClearWorkerOpRef ? { workerTokenRef: '' } : {}),
                  ...(shouldClearWorkerClientRef ? { workerClientTokenRef: '' } : {}),
                }
              : {}),
          });
          if (sameAccountProvisioned !== null) {
            this.state.replaceProvisioned(nextProvisioned);
          }
        });
      }

      return {
        ok: true,
        steps,
        remainingDeployed: describeDeployedResources(nextProvisioned),
      };
    });
  }

  async verifyAccessJwt(
    jwt: string,
    options?: {
      readonly teamDomain?: string | undefined;
      readonly expectedAud?: string | undefined;
      readonly clockSkewSeconds?: number | undefined;
      readonly nowMs?: number | undefined;
    },
  ): Promise<CloudflareAccessJwtVerifyResult> {
    const config = this.state.readConfig();
    const teamDomain = cleanString(options?.teamDomain) || config.accessTeamDomain;
    const expectedAud = cleanString(options?.expectedAud) || config.accessAppAud;
    return this.jwtVerifier.verifyJwt(jwt, {
      teamDomain,
      expectedAud,
      clockSkewSeconds: options?.clockSkewSeconds,
      nowMs: options?.nowMs,
    });
  }

  async verify(input: CloudflareVerifyInput = {}): Promise<CloudflareVerifyResult> {
    const config = this.state.readConfig();
    const connectorStatus = this.connector.status();

    let workerHealth: CloudflareVerifyResult['workerHealth'];
    const targetWorkerBaseUrl = cleanString(input.workerBaseUrl) || cleanString(config.workerBaseUrl);
    if (targetWorkerBaseUrl) {
      let tokenToSend: string | null = cleanString(input.workerClientToken) || null;
      let resp: Response | undefined;
      try {
        const normalizedBase = assertSafeServiceBaseUrl(targetWorkerBaseUrl, 'Cloudflare Worker base URL');
        const parsedBase = assertSafePublicHttpsUrl(normalizedBase);
        const healthUrl = new URL(`${parsedBase.origin}${parsedBase.pathname.replace(/\/+$/, '')}/batch/health`);
        const verifiedHealthUrl = assertSafePublicHttpsUrl(healthUrl.toString());

        if (!tokenToSend && cleanString(config.workerBaseUrl)) {
          try {
            const configuredOrigin = new URL(
              assertSafeServiceBaseUrl(config.workerBaseUrl, 'Configured Cloudflare Worker base URL'),
            ).origin;
            if (configuredOrigin === verifiedHealthUrl.origin) {
              tokenToSend = (await resolveWorkerClientToken(this.tokenCtx())).value;
            }
          } catch {
            // Invalid configured URL -> never send stored token
          }
        }

        const headers: Record<string, string> = { accept: 'application/json' };
        if (tokenToSend) {
          headers['authorization'] = `Bearer ${tokenToSend}`;
        }
        const signal = AbortSignal.timeout(10_000);
        const usePinnedRealSocket = this.fetchImpl === fetch;
        if (usePinnedRealSocket || this.dnsLookupFn) {
          const dest = await resolveSafePublicDestination(verifiedHealthUrl.toString(), this.dnsLookupFn, {
            requireHttps: true,
          });
          if (usePinnedRealSocket) {
            resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
              method: 'GET',
              headers,
              signal,
            });
          } else {
            resp = await this.fetchImpl(dest.url.toString(), {
              method: 'GET',
              redirect: 'manual',
              headers,
              signal,
            });
          }
        } else {
          resp = await this.fetchImpl(verifiedHealthUrl.toString(), {
            method: 'GET',
            redirect: 'manual',
            headers,
            signal,
          });
        }

        if (resp.status >= 300 && resp.status < 400) {
          await resp.body?.cancel().catch(() => {});
          workerHealth = {
            ok: false,
            status: resp.status,
            error: `Cloudflare Worker health check refused HTTP ${resp.status} redirect`,
          };
        } else {
          await readBoundedTextStrict(resp, 64 * 1024, 'Cloudflare Worker health');
          workerHealth = resp.ok
            ? { ok: true, status: resp.status }
            : { ok: false, status: resp.status, error: `Cloudflare Worker health check failed: HTTP ${resp.status}` };
        }
      } catch (err) {
        if (resp) {
          await resp.body?.cancel().catch(() => {});
        }
        const extraSecrets = [
          ...(tokenToSend ? [tokenToSend] : []),
          ...(this.getExtraSecrets ? this.getExtraSecrets() : []),
        ];
        const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), extraSecrets);
        workerHealth = { ok: false, status: 0, error: safeMsg };
      }
    }

    let accessJwtResult: CloudflareVerifyResult['accessJwt'];
    if (cleanString(input.accessJwt)) {
      try {
        const res = await this.verifyAccessJwt(cleanString(input.accessJwt), {
          teamDomain: input.accessTeamDomain,
          expectedAud: input.accessAud,
        });
        accessJwtResult = { ok: true, identity: res.identity };
      } catch (err) {
        accessJwtResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    const ok = (workerHealth ? workerHealth.ok : true)
      && (accessJwtResult ? accessJwtResult.ok : true)
      && (connectorStatus.state === 'connected' || connectorStatus.state === 'not-configured');

    return {
      ok,
      ...(workerHealth ? { workerHealth } : {}),
      ...(accessJwtResult ? { accessJwt: accessJwtResult } : {}),
      tunnelConnector: connectorStatus,
    };
  }

  async startConnector(input?: { readonly tunnelId?: string | undefined; readonly token?: string | undefined }): Promise<CloudflareTunnelConnectorStatus> {
    return this.enqueueWrite(async () => {
      if (this.disposed) {
        throw new CloudflareControlPlaneError(
          'Cannot start cloudflared connector after CloudflareControlPlaneManager has been disposed.',
          'CLOUDFLARE_MANAGER_DISPOSED',
          409,
        );
      }
      const config = this.state.readConfig();
      const provisioned = this.state.readProvisioned();
      const sameAccountProvisioned =
        provisioned && (!config.accountId || provisioned.accountId === config.accountId) ? provisioned : null;
      const accessConfiguredOrAttempted = Boolean(
        sameAccountProvisioned?.access !== undefined
          || cleanString(config.accessAppId).length > 0
          || cleanString(config.accessServiceTokenId).length > 0
          || cleanString(config.accessTeamDomain).length > 0,
      );
      const accessAppReady = Boolean(
        cleanString(config.accessAppId).length > 0 || cleanString(sameAccountProvisioned?.access?.appId).length > 0,
      );
      const activeTunnelHost = normalizeHostname(sameAccountProvisioned?.tunnel?.hostname || '');
      const activeConfigHost = normalizeHostname(config.daemonHostname || '');
      const activeDaemonHostname = activeTunnelHost || activeConfigHost;
      const accessHostname = normalizeHostname(sameAccountProvisioned?.access?.hostname || '');
      const accessHostnameMismatch = Boolean(
        (activeDaemonHostname.length > 0 && sameAccountProvisioned?.access !== undefined && accessHostname !== activeDaemonHostname)
          || (activeTunnelHost.length > 0 && accessHostname.length > 0 && accessHostname !== activeTunnelHost)
          || (activeConfigHost.length > 0 && accessHostname.length > 0 && accessHostname !== activeConfigHost),
      );
      if (accessConfiguredOrAttempted && (!accessAppReady || accessHostnameMismatch)) {
        throw new CloudflareControlPlaneError(
          accessHostnameMismatch
            ? `Cannot start cloudflared connector: Zero Trust Access protects "${accessHostname || 'unknown'}" which does not match active daemon hostname "${activeDaemonHostname}".`
            : 'Cannot start cloudflared connector: Zero Trust Access is configured/requested but no Access application is active.',
          'CLOUDFLARE_ACCESS_NOT_READY',
          409,
        );
      }
      const tunnelId = cleanString(input?.tunnelId) || config.tunnelId;
      const token = cleanString(input?.token) || (await resolveTunnelToken(this.tokenCtx())).value || '';
      if (this.disposed) {
        throw new CloudflareControlPlaneError(
          'Cannot start cloudflared connector after CloudflareControlPlaneManager has been disposed.',
          'CLOUDFLARE_MANAGER_DISPOSED',
          409,
        );
      }
      if (!tunnelId || !token) {
        throw new CloudflareControlPlaneError(
          'Cannot start cloudflared connector: tunnelId and vault tunnel token are required.',
          'CLOUDFLARE_TUNNEL_NOT_CONFIGURED',
          400,
        );
      }
      return this.connector.start({ tunnelId, token });
    });
  }

  async stopConnector(): Promise<CloudflareTunnelConnectorStatus> {
    return this.enqueueWrite(async () => this.connector.stop());
  }

  async createAccessManager(input?: CloudflareValidateInput): Promise<CloudflareAccessManager> {
    const { client } = await this.createClient(input);
    return new CloudflareAccessManager(client);
  }

  /** Validate hostname via canonical validator for callers. */
  validateHostname(hostname: string): string {
    return assertValidHostname(hostname);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.connector.stop().catch(() => {});
    await this.enqueueWrite(async () => {
      await this.connector.dispose();
    });
    this.jwtVerifier.clearCache();
  }
}
