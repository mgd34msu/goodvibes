import type { Database } from 'bun:sqlite';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_BASE_URL,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_VAULT_SECRET_KEYS,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
  DEFAULT_CLOUDFLARE_CONFIG,
  WORKER_OPERATOR_TOKEN_SECRET,
} from './constants.ts';
import { CloudflareAccessJwtVerifier, CloudflareAccessManager } from './access-client.ts';
import { CloudflareApiClient } from './client.ts';
import { discoverAccountResources, discoverAccounts, resolveZone } from './discovery.ts';
import {
  assertValidAccessTeamDomain,
  assertValidHostname,
  cleanString,
  normalizeProvisionHostnames,
} from './hostnames.ts';
import { OperationalTokenStore, operationalTokenSignature } from './operational-token-record.ts';
import { CloudflareStateStore, describeDeployedResources } from './provisioned.ts';
import {
  createRollbackTracker,
  ensureAccess,
  ensureCnameRecord,
  ensureKvNamespace,
  ensureQueue,
  ensureR2Bucket,
  ensureSecretsStore,
  ensureTunnel,
  rollbackProvisionedResources,
} from './resources.ts';
import {
  buildTokenPolicies,
  buildTokenRequirements,
  collectExtraCloudflareSecrets,
  extractVaultSecretKey,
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

    const configured = {
      accountId: config.accountId.length > 0,
      apiToken: apiToken.value !== null,
      operationalToken: opSecret !== null && opMatchesAccount,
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
    if (config.enabled && !configured.apiToken) {
      warnings.push('Cloudflare is enabled but no API token is configured.');
    }
    if (configured.tunnel && connectorStatus.state !== 'connected') {
      warnings.push(`Cloudflare Tunnel connector is ${connectorStatus.state}: ${connectorStatus.detail}`);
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
      const accountId = cleanString(input.accountId) || selectedAccount?.id || config.accountId;
      if (!accountId) {
        throw new CloudflareControlPlaneError(
          'Cloudflare accountId is required to create an operational token.',
          'CLOUDFLARE_ACCOUNT_REQUIRED',
          400,
        );
      }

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
      const existingExpiresMs = existingRecord?.expiresOn ? Date.parse(existingRecord.expiresOn) : Number.NaN;
      const existingExpired =
        existingRecord?.expiresOn !== undefined
        && Number.isFinite(existingExpiresMs)
        && existingExpiresMs <= this.nowFn();
      if (
        input.reuse !== false
        && input.storeApiToken !== false
        && existingRecord
        && !existingExpired
        && existingRecord.signature === signature
      ) {
        const existingSecret = await this.operationalTokens.readSecret();
        if (existingSecret) {
          if (input.persistConfig !== false) {
            this.persistOperationalTokenConfig(config, {
              accountId,
              zoneId,
              zoneName: zone?.name,
              apiTokenRef: existingRecord.apiTokenRef,
            });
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
      try {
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
      } catch (err) {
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

      const prevOpRecord = this.operationalTokens.readRecord();
      try {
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
        if (!this.hasDb) {
          if (prevOpRecord) {
            this.operationalTokens.writeRecord({ ...prevOpRecord });
          } else {
            this.operationalTokens.clearRecord();
          }
        }
        throw err;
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

    const rawTeamDomain = cleanString(input.accessTeamDomain) || sameAccountConfig?.accessTeamDomain || '';
    const teamDomain = rawTeamDomain ? assertValidAccessTeamDomain(rawTeamDomain) : '';

    const rawInputServiceUrl = cleanString(input.tunnelServiceUrl);
    let validatedInputServiceUrl = '';
    if (rawInputServiceUrl) {
      try {
        validatedInputServiceUrl = assertSafeServiceBaseUrl(rawInputServiceUrl, 'tunnelServiceUrl');
      } catch (err) {
        throw new CloudflareControlPlaneError(
          err instanceof Error ? err.message : String(err),
          'CLOUDFLARE_INVALID_SERVICE_URL',
          400,
        );
      }
    }

    const rollbackTracker = createRollbackTracker();
    const dnsRecords: CloudflareDnsRecord[] = [];
    let queuesOutcome:
      | {
          readonly queueId: string;
          readonly queueName: string;
          readonly deadLetterQueueId: string;
          readonly deadLetterQueueName: string;
        }
      | undefined;
    let kvOutcome: { readonly namespaceId: string; readonly title: string } | undefined;
    let r2Outcome: { readonly bucketName: string } | undefined;
    let secretsStoreOutcome: { readonly storeId: string; readonly storeName: string } | undefined;
    let tunnelOutcome: Awaited<ReturnType<typeof ensureTunnel>> | undefined;
    let accessOutcome: Awaited<ReturnType<typeof ensureAccess>> | undefined;
    let connectorStarted = false;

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
        queuesOutcome = {
          queueId: queue.queueId,
          queueName: queue.queueName || qName,
          deadLetterQueueId: dlq.queueId,
          deadLetterQueueName: dlq.queueName || dlqName,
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
        kvOutcome = { namespaceId: kv.id, title: kv.title || kvName };
      }

      if (components.r2) {
        const bucketName = cleanString(input.r2BucketName) || sameAccountConfig?.r2BucketName || DEFAULT_CLOUDFLARE_CONFIG.r2BucketName;
        const bucket = await ensureR2Bucket(client, {
          accountId,
          bucketName,
          steps,
          rollback: rollbackTracker,
        });
        r2Outcome = { bucketName: bucket.name };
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
        secretsStoreOutcome = { storeId: store.id, storeName: store.name || storeName };
      }

      if (components.zeroTrustTunnel) {
        tunnelOutcome = await ensureTunnel(client, {
          accountId,
          tunnelName: cleanString(input.tunnelName) || sameAccountConfig?.tunnelName || DEFAULT_CLOUDFLARE_CONFIG.tunnelName,
          tunnelId: cleanString(input.tunnelId) || sameAccountConfig?.tunnelId || undefined,
          daemonHostname: daemonHostname || undefined,
          tunnelServiceUrl: validatedInputServiceUrl || cleanString(config.daemonBaseUrl) || undefined,
          tokenRef: cleanString(input.tunnelTokenRef) || sameAccountConfig?.tunnelTokenRef || undefined,
          persist,
          returnGeneratedSecrets: input.returnGeneratedSecrets,
          secretStore: this.secretStore,
          steps,
          rollback: rollbackTracker,
          onSecret: addDynamicSecret,
        });
        addDynamicSecret(tunnelOutcome.connectorToken);
        addDynamicSecret(tunnelOutcome.token);
      }

      // Access runs BEFORE DNS publication and connector startup: the daemon hostname
      // must only be published and connected once requested Access protection is applied.
      if (components.zeroTrustAccess) {
        accessOutcome = await ensureAccess(client, {
          accountId,
          daemonHostname,
          accessAppId: cleanString(input.accessAppId) || sameAccountConfig?.accessAppId || undefined,
          accessServiceTokenId: cleanString(input.accessServiceTokenId) || sameAccountConfig?.accessServiceTokenId || undefined,
          accessServiceTokenRef: cleanString(input.accessServiceTokenRef) || sameAccountConfig?.accessServiceTokenRef || undefined,
          allowedEmails: input.accessAllowedEmails,
          allowedDomains: input.accessAllowedDomains,
          policies: input.accessPolicies,
          zone,
          persist,
          returnGeneratedSecrets: input.returnGeneratedSecrets,
          secretStore: this.secretStore,
          steps,
          rollback: rollbackTracker,
          onSecret: addDynamicSecret,
        });
        addDynamicSecret(accessOutcome.generatedClientSecret);
        addDynamicSecret(accessOutcome.credentials?.clientSecret);
      }

      const accessApplied = Boolean(accessOutcome?.appId);
      const accessBlocked = Boolean(components.zeroTrustAccess && !accessApplied);
      const problems: string[] = [];
      if (accessBlocked) {
        problems.push(
          `Zero Trust Access protection was requested and was not applied to ${daemonHostname || 'the daemon hostname'}, so DNS publication and connector startup were withheld.`,
        );
      }

      if (components.dns && zone) {
        if (daemonHostname && tunnelOutcome) {
          if (accessBlocked) {
            steps.push({
              name: 'dns-daemon-cname',
              status: 'warning',
              message: `Withheld publishing DNS CNAME for ${daemonHostname} because requested Zero Trust Access protection was not applied. Fix the Access step and provision again.`,
            });
          } else {
            const rec = await ensureCnameRecord(client, {
              zoneId: zone.id,
              hostname: daemonHostname,
              target: tunnelOutcome.cnameTarget,
              steps,
              stepName: 'dns-daemon-cname',
              rollback: rollbackTracker,
            });
            if (rec) dnsRecords.push(rec);
          }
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
            ?? (await resolveTunnelToken(this.tokenCtx(), tunnelOutcome.tokenRef)).value;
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

      const ok = problems.length === 0;
      if (!ok) {
        steps.push({
          name: 'switch-on',
          status: 'warning',
          message: `The Cloudflare integration was not enabled because: ${problems.join(' ')}`,
        });
      }

      if (persist) {
        const accountChanged = Boolean(config.accountId && config.accountId !== accountId);
        const clearStaleOpTokenRef =
          accountChanged && extractVaultSecretKey(config.apiTokenRef) === CLOUDFLARE_OPERATIONAL_TOKEN_KEY;
        const effectiveTunnelServiceUrl = tunnelOutcome?.serviceUrl || validatedInputServiceUrl;
        this.state.runInTransaction(() => {
          this.state.updateConfig({
            ...(accountChanged ? ACCOUNT_SCOPED_CONFIG_RESET : {}),
            ...(clearStaleOpTokenRef ? { apiTokenRef: '' } : {}),
            ...(ok ? { enabled: true } : accountChanged ? { enabled: false } : {}),
            accountId,
            ...(zone ? { zoneId: zone.id, zoneName: zone.name } : {}),
            ...(daemonHostname ? { daemonHostname } : {}),
            ...(workerHostname ? { workerHostname } : {}),
            ...(validatedInputServiceUrl ? { daemonBaseUrl: validatedInputServiceUrl } : {}),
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
            ...(tunnelOutcome
              ? {
                  tunnelId: tunnelOutcome.id,
                  tunnelName: tunnelOutcome.name,
                  ...(tunnelOutcome.tokenRef ? { tunnelTokenRef: tunnelOutcome.tokenRef } : {}),
                }
              : {}),
            ...(accessOutcome?.appId ? { accessAppId: accessOutcome.appId } : {}),
            ...(accessOutcome?.aud ? { accessAppAud: accessOutcome.aud } : {}),
            ...(teamDomain ? { accessTeamDomain: teamDomain } : {}),
            ...(accessOutcome?.serviceTokenId ? { accessServiceTokenId: accessOutcome.serviceTokenId } : {}),
            ...(accessOutcome?.serviceTokenRef ? { accessServiceTokenRef: accessOutcome.serviceTokenRef } : {}),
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
                    secrets: [],
                  },
                }
              : {}),
            ...(tunnelOutcome
              ? {
                  tunnel: {
                    id: tunnelOutcome.id,
                    name: tunnelOutcome.name,
                    ...(daemonHostname ? { hostname: daemonHostname } : {}),
                    ...(effectiveTunnelServiceUrl ? { serviceUrl: effectiveTunnelServiceUrl } : {}),
                  },
                }
              : {}),
            ...(accessOutcome?.appId || accessOutcome?.serviceTokenId
              ? {
                  access: {
                    appId: accessOutcome.appId ?? '',
                    hostname: daemonHostname,
                    ...(accessOutcome.aud ? { aud: accessOutcome.aud } : {}),
                    ...(teamDomain ? { teamDomain } : {}),
                    ...(accessOutcome.serviceTokenId ? { serviceTokenId: accessOutcome.serviceTokenId } : {}),
                    policyIds: accessOutcome.policyIds,
                  },
                }
              : {}),
            ...(dnsRecords.length > 0 && zone
              ? {
                  dns: dnsRecords.map((r) => ({
                    id: r.id,
                    zoneId: zone.id,
                    name: r.name,
                    target: r.content,
                  })),
                }
              : {}),
          });

          if (tunnelOutcome) {
            this.state.upsertTunnel({
              id: tunnelOutcome.id,
              accountId,
              name: tunnelOutcome.name,
              ...(daemonHostname ? { hostname: daemonHostname } : {}),
              ...(effectiveTunnelServiceUrl ? { serviceUrl: effectiveTunnelServiceUrl } : {}),
              cnameTarget: tunnelOutcome.cnameTarget,
              status: connectorStatus?.state ?? 'provisioned',
              updatedAt: this.nowFn(),
            });
          }
        });
      }

      return {
        ok,
        accountId,
        ...(zone ? { zoneId: zone.id, zoneName: zone.name } : {}),
        ...(daemonHostname ? { daemonHostname } : {}),
        ...(workerHostname ? { workerHostname } : {}),
        ...(queuesOutcome ? { queues: queuesOutcome } : {}),
        ...(kvOutcome ? { kv: kvOutcome } : {}),
        ...(r2Outcome ? { r2: r2Outcome } : {}),
        ...(secretsStoreOutcome ? { secretsStore: secretsStoreOutcome } : {}),
        ...(tunnelOutcome
          ? {
              tunnel: {
                id: tunnelOutcome.id,
                name: tunnelOutcome.name,
                cnameTarget: tunnelOutcome.cnameTarget,
                ...(tunnelOutcome.tokenRef ? { tokenRef: tunnelOutcome.tokenRef } : {}),
                ...(input.returnGeneratedSecrets && tunnelOutcome.token ? { token: tunnelOutcome.token } : {}),
              },
            }
          : {}),
        dnsRecords,
        ...(accessOutcome
          ? {
              access: {
                ...(accessOutcome.appId ? { appId: accessOutcome.appId } : {}),
                ...(accessOutcome.aud ? { aud: accessOutcome.aud } : {}),
                ...(teamDomain ? { teamDomain } : {}),
                ...(accessOutcome.serviceTokenId ? { serviceTokenId: accessOutcome.serviceTokenId } : {}),
                ...(accessOutcome.serviceTokenRef ? { serviceTokenRef: accessOutcome.serviceTokenRef } : {}),
                policyIds: accessOutcome.policyIds,
                ...(input.returnGeneratedSecrets && accessOutcome.credentials ? { credentials: accessOutcome.credentials } : {}),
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
      if (input.rollbackOnFailure !== false) {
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
      let dnsStillPresent = false;
      if (input.deleteDns && sameAccountProvisioned?.dns && sameAccountProvisioned.dns.length > 0) {
        const remainingDns: NonNullable<typeof sameAccountProvisioned.dns>[number][] = [];
        for (const entry of [...sameAccountProvisioned.dns].reverse()) {
          if (!entry.id) {
            remainingDns.unshift(entry);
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
        if (remainingDns.length > 0) {
          dnsStillPresent = true;
        }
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

      // 2. Delete Zero Trust Access (App withheld if DNS deletion failed so DNS never points at tunnel without Access)
      const accessAppId = sameAccountProvisioned?.access?.appId || sameAccountConfig?.accessAppId || '';
      const accessServiceTokenId = sameAccountProvisioned?.access?.serviceTokenId || sameAccountConfig?.accessServiceTokenId || '';
      let accessAppDeleted = false;
      let accessServiceTokenDeleted = false;

      if (input.deleteAccess && accountId) {
        if (accessAppId) {
          if (dnsStillPresent) {
            steps.push({
              name: 'delete-access-app',
              status: 'warning',
              message: `Withheld deleting Access application ${accessAppId} because one or more DNS records could not be deleted.`,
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
        if (accessServiceTokenId) {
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
        if (sameAccountProvisioned && nextProvisioned?.access) {
          const appGone = !accessAppId || accessAppDeleted;
          const stGone = !accessServiceTokenId || accessServiceTokenDeleted;
          if (appGone && stGone) {
            const { access: _removed, ...rest } = nextProvisioned;
            void _removed;
            nextProvisioned = rest;
          } else if (stGone && !appGone) {
            const { serviceTokenId: _removedSt, ...restAccess } = nextProvisioned.access;
            void _removedSt;
            nextProvisioned = { ...nextProvisioned, access: restAccess };
          } else if (appGone && !stGone) {
            nextProvisioned = {
              ...nextProvisioned,
              access: { ...nextProvisioned.access, appId: '' },
            };
          }
        }
      }

      // 3. Delete Zero Trust Tunnel
      let tunnelDeleted = false;
      let deletedTunnelId: string | undefined;
      const targetTunnelId = sameAccountProvisioned?.tunnel?.id || sameAccountConfig?.tunnelId || '';
      if (input.deleteTunnel && accountId && targetTunnelId) {
        const tunnelId = targetTunnelId;
        try {
          const api = await ensureClient();
          const tunRes = await ignoreNotFound(() => api.deleteTunnel(accountId, tunnelId));
          tunnelDeleted = true;
          deletedTunnelId = tunnelId;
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
          steps.push({
            name: 'delete-tunnel',
            status: 'warning',
            message: `Failed to delete Zero Trust Tunnel ${tunnelId}: ${await formatDisableErr(err)}`,
            resourceId: tunnelId,
          });
        }
      }

      // 4. Delete data-plane resources in strict reverse creation order (matching rollbackProvisionedResources):
      //    Secrets Store -> R2 -> KV -> Queues (main queue BEFORE DLQ)
      let secretsStoreDeleted = false;
      const targetSecretsStoreId = sameAccountProvisioned?.secretsStore?.storeId || sameAccountConfig?.secretsStoreId || '';
      if (input.deleteSecretsStore && accountId && targetSecretsStoreId) {
        const storeId = targetSecretsStoreId;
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

      if (input.deleteR2 && accountId && sameAccountProvisioned?.r2?.bucketName) {
        const bucketName = sameAccountProvisioned.r2.bucketName;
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

      let kvDeleted = false;
      const targetKvId = sameAccountProvisioned?.kv?.namespaceId || sameAccountConfig?.kvNamespaceId || '';
      if (input.deleteKv && accountId && targetKvId) {
        const nsId = targetKvId;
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

      if (input.deleteQueues && accountId && sameAccountProvisioned?.queues) {
        const qInfo = sameAccountProvisioned.queues;
        let mainDeleted = !qInfo.queueId;
        let dlqDeleted = !qInfo.deadLetterQueueId;
        if (qInfo.queueId) {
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
        if (qInfo.deadLetterQueueId) {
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
          const failedKeys: string[] = [];
          for (const key of CLOUDFLARE_VAULT_SECRET_KEYS) {
            try {
              await this.secretStore.delete(key);
              clearedVaultKeys.add(key);
            } catch {
              failedKeys.push(key);
            }
          }
          if (clearedVaultKeys.has(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)) {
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
        const shouldClearApiTokenRef =
          apiTokenVaultKey === CLOUDFLARE_OPERATIONAL_TOKEN_KEY
            ? clearedVaultKeys.has(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)
            : apiTokenVaultKey === CLOUDFLARE_API_TOKEN_KEY
              ? clearedVaultKeys.has(CLOUDFLARE_API_TOKEN_KEY)
              : clearedVaultKeys.has(CLOUDFLARE_OPERATIONAL_TOKEN_KEY)
                && clearedVaultKeys.has(CLOUDFLARE_API_TOKEN_KEY);

        this.state.runInTransaction(() => {
          if (tunnelDeleted && deletedTunnelId) {
            this.state.deleteTunnel(deletedTunnelId, accountId || undefined);
          }
          this.state.updateConfig({
            enabled: false,
            ...(sameAccountConfig && tunnelDeleted ? { tunnelId: '', tunnelTokenRef: '' } : {}),
            ...(sameAccountConfig && kvDeleted ? { kvNamespaceId: '' } : {}),
            ...(sameAccountConfig && secretsStoreDeleted ? { secretsStoreId: '' } : {}),
            ...(sameAccountConfig && input.deleteAccess && accessAppDeleted ? { accessAppId: '', accessAppAud: '' } : {}),
            ...(sameAccountConfig && input.deleteAccess && accessServiceTokenDeleted ? { accessServiceTokenId: '', accessServiceTokenRef: '' } : {}),
            ...(sameAccountConfig
            && input.revokeOperationalToken
            && opTokenRevoked
            && apiTokenVaultKey === CLOUDFLARE_OPERATIONAL_TOKEN_KEY
              ? { apiTokenRef: '' }
              : {}),
            ...(input.clearVaultSecrets
              ? {
                  ...(shouldClearApiTokenRef ? { apiTokenRef: '' } : {}),
                  ...(clearedVaultKeys.has(CLOUDFLARE_TUNNEL_TOKEN_KEY) ? { tunnelTokenRef: '' } : {}),
                  ...(clearedVaultKeys.has(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY) ? { accessServiceTokenRef: '' } : {}),
                  ...(clearedVaultKeys.has(CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY) ? { workerTokenRef: '' } : {}),
                  ...(clearedVaultKeys.has(CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY) ? { workerClientTokenRef: '' } : {}),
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
    await this.enqueueWrite(async () => {
      await this.connector.dispose();
    });
    this.jwtVerifier.clearCache();
  }
}
