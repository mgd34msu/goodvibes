import { revealOrNull } from '../security/secret.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { done, observe, refusal, unknownOutcome } from '@goodvibes/engine/errors';
import { effectKey, newOperationId } from '../state/operation.js';
import { openOperationLog, type OperationLog } from '../state/operation-log.js';
import type { ConfigKey } from '../config/schema.js';
import { DEFAULT_CONFIG } from '../config/schema.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { createCloudflareApiClient } from './client.js';
import { readCloudflareConfig } from './config.js';
import { parseAccessCredentials, type CloudflareAccessCredentials } from './access-client.js';
import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
  COORDINATOR_CLASS_NAME,
  WORKER_ACCESS_CLIENT_ID_SECRET,
  WORKER_ACCESS_CLIENT_SECRET_SECRET,
  WORKER_CLIENT_TOKEN_SECRET,
  WORKER_OPERATOR_TOKEN_SECRET,
} from './constants.js';
import { discoverZones, resolveZone, selectDiscoveredZone, truncationWarning, tryDiscover } from './discovery.js';
import { normalizeProvisionHostnames } from './hostnames.js';
import { describeDeployedResources, openProvisionedStore, type CloudflareProvisionedPatch, type CloudflareProvisionedStore } from './provisioned.js';
import { openOperationalTokenRecord, operationalTokenSignature, type CloudflareOperationalTokenRecordStore } from './operational-token-record.js';
import { buildCloudflareControlPlaneStatus } from './status.js';
import {
  configureDns,
  ensureAccess,
  ensureKvNamespace,
  ensureQueue,
  ensureQueueConsumer,
  ensureR2Bucket,
  ensureSecretsStore,
  ensureSecretsStoreSecret,
  ensureTunnel,
  findDurableObjectNamespace,
  type CloudflareAccessOutcome,
  type CloudflareProvisioningContext,
} from './resources.js';
import type { CloudflareTunnelConnectorStatus } from './tunnel-connector.js';
import type {
  CloudflareAccessApplicationLike,
  CloudflareApiClient,
  CloudflareControlPlaneConfig,
  CloudflareControlPlaneOptions,
  CloudflareControlPlaneStatus,
  CloudflareDiscoverInput,
  CloudflareDiscoverResult,
  CloudflareDisableInput,
  CloudflareDisableResult,
  CloudflareDurableObjectNamespaceLike,
  CloudflareKvNamespaceLike,
  CloudflareOperationalTokenInput,
  CloudflareOperationalTokenResult,
  CloudflareProvisionInput,
  CloudflareProvisionResult,
  CloudflareProvisionStep,
  CloudflareQueueLike,
  CloudflareR2BucketLike,
  CloudflareResolvedSecret,
  CloudflareSecretsStoreLike,
  CloudflareTokenCreateResponseLike,
  CloudflareTokenRequirementsInput,
  CloudflareTokenRequirementsResult,
  CloudflareTunnelLike,
  CloudflareValidateInput,
  CloudflareValidateResult,
  CloudflareVerifyInput,
  CloudflareVerifyResult,
} from './types.js';
import { CloudflareControlPlaneError } from './types.js';
import { unreadableSecretStore, type StoredSecretReader } from '../config/secret-store-unreadable.js';
import {
  buildTokenPolicies,
  buildTokenRequirements,
  clean,
  collectAsync,
  collectSingleAccount,
  hostnameFromUrl,
  normalizeHostname,
  requireKvNamespaceId,
  requireQueueId,
  resolveComponents,
  resolvePermissionGroups,
  safeResponseText,
  stripTrailingSlash,
  verifyCreatedTokenPolicies,
} from './utils.js';
import {
  configureWorkerSchedule,
  configureWorkerSubdomain,
  deleteWorkerSecret,
  describeWorkerUploadDurableObjectMigration,
  disableWorkerSchedule,
  disableWorkerSubdomain,
  uploadWorker,
  type WorkerUploadResult,
} from './worker-settings.js';
import { checkDestination, pinnedFetch } from '../runtime/network/destination.js';
import {
  resolveAccountId as _resolveAccountId,
  resolveWorkerName as _resolveWorkerName,
  resolveApiToken as _resolveApiToken,
  resolveOperatorToken as _resolveOperatorToken,
  resolveWorkerClientToken as _resolveWorkerClientToken,
  resolveSecretRef as _resolveSecretRef,
  type TokenResolverContext,
} from './cloudflare-token-resolvers.js';

const WORKER_FETCH_TIMEOUT_MS = 15_000;
/** How long provisioning waits for a freshly started tunnel connector before it checks the Worker. */
const TUNNEL_CONNECT_WAIT_MS = 15_000;
const DEFAULTS = DEFAULT_CONFIG.cloudflare;

type ProvisionRecordDraft = { -readonly [K in keyof CloudflareProvisionedPatch]?: CloudflareProvisionedPatch[K] };

/**
 * What every manager for one control-plane directory shares in this process:
 * the write chain that runs token creation, provision and disable one at a
 * time (each reads records and settings and writes them back), and the one
 * operation log over that directory's `operations.jsonl` (one fd, one
 * in-memory view, a compaction seen by every user). Keyed by that path; ''
 * when the daemon keeps no control-plane directory.
 */
interface CloudflareWriteState {
  readonly path: string;
  chain: Promise<unknown>;
  /** Opened by the first token create; null when there is no directory. */
  operations?: OperationLog<CloudflareTokenOperation> | null;
}

const writeStates = new Map<string, CloudflareWriteState>();

function writeStateFor(directory: string | undefined): CloudflareWriteState {
  const path = directory ? join(directory, 'operations.jsonl') : '';
  let state = writeStates.get(path);
  if (!state) {
    state = { path, chain: Promise.resolve() };
    writeStates.set(path, state);
  }
  return state;
}

function normalizeWorkerBaseUrl(value: string): { readonly baseUrl: string; readonly origin: string } | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
      return null;
    }
    let end = parsed.pathname.length;
    while (end > 0 && parsed.pathname.charCodeAt(end - 1) === 47 /* '/' */) end -= 1;
    const normalizedPath = end === parsed.pathname.length ? parsed.pathname : parsed.pathname.slice(0, end);
    return { baseUrl: `${parsed.origin}${normalizedPath}`, origin: parsed.origin };
  } catch {
    return null;
  }
}

export class CloudflareControlPlaneManager {
  private readonly createClient: (apiToken: string) => Promise<CloudflareApiClient>;
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetch: boolean;

  constructor(private readonly options: CloudflareControlPlaneOptions) {
    this.createClient = options.createClient ?? createCloudflareApiClient;
    this.fetchImpl = options.fetch ?? fetch;
    this.hasCustomFetch = options.fetch !== undefined;
  }

  async describeStatus(): Promise<CloudflareControlPlaneStatus> {
    const config = this.readConfig();
    const apiToken = await this.resolveApiToken({});
    const workerToken = await this.resolveOperatorToken({});
    const workerClientToken = await this.resolveWorkerClientToken({});
    const storeUnreadable = !apiToken.value || !workerToken.value ? await this.storeUnreadable('the Cloudflare tokens') : null;
    return buildCloudflareControlPlaneStatus({
      config,
      apiToken,
      workerToken,
      workerClientToken,
      storeUnreadable,
      provisioned: this.provisionedStore().read(),
      ...(this.options.tunnelConnector ? { tunnelConnector: this.options.tunnelConnector.status() } : {}),
    });
  }

  tokenRequirements(input: CloudflareTokenRequirementsInput = {}): CloudflareTokenRequirementsResult {
    const components = resolveComponents(input.components);
    return {
      ok: true,
      components,
      permissions: buildTokenRequirements(components, input.includeBootstrap === true),
      bootstrapToken: {
        requiredForPlatformCreation: true,
        storeInGoodVibes: false,
        instructions: [
          'Create a temporary user-owned Cloudflare API token from the Create additional tokens template, or grant the User > API Tokens Write permission.',
          'Pass that temporary token as bootstrapToken to POST /api/cloudflare/token/create.',
          'The platform uses Cloudflare user-token APIs to create a narrower operational token with the GoodVibes permissions listed here, stores only the operational token as a goodvibes:// secret when requested, and never persists the bootstrap token.',
        ],
      },
    };
  }

  private writeState(): CloudflareWriteState {
    const configManager = this.options.configManager;
    return writeStateFor(typeof configManager.getControlPlaneConfigDir === 'function' ? configManager.getControlPlaneConfigDir() : undefined);
  }

  /**
   * Token creation, provision and disable run one at a time per control-plane
   * directory, across every manager in the process: each reads the token
   * record, the provisioned record and the settings and writes them back, so
   * two at once would overwrite each other, and a provision finishing inside a
   * disable would switch the integration back on.
   */
  private serialized<T>(run: () => Promise<T>): Promise<T> {
    const state = this.writeState();
    const next = state.chain.then(run);
    state.chain = next.catch(() => undefined);
    return next;
  }

  /**
   * The daemon's operation log (`operations.jsonl` beside the token record):
   * a token create is accepted there before it is sent, its id noted as soon as
   * Cloudflare returns it, and settled once its value is stored. Null when the
   * daemon keeps no control-plane directory. Opened once per directory and
   * shared by every manager.
   */
  private operations(): OperationLog<CloudflareTokenOperation> | null {
    const state = this.writeState();
    if (state.operations === undefined) state.operations = state.path ? openOperationLog<CloudflareTokenOperation>(state.path) : null;
    return state.operations;
  }

  async createOperationalToken(input: CloudflareOperationalTokenInput): Promise<CloudflareOperationalTokenResult> {
    return this.serialized(() => this.createOperationalTokenNow(input));
  }

  /**
   * Finishes token creates a crash or a failure left open: a token whose value
   * was never stored can never be used, so it is revoked (by the id noted at
   * create, or found by the name the create gave it). One that cannot be found
   * or revoked stays open and is reported.
   */
  private async settleOpenTokenCreates(tokenApi: NonNullable<CloudflareApiClient['user']>['tokens'], log: OperationLog<CloudflareTokenOperation>): Promise<string[]> {
    const residual: string[] = [];
    for (const line of log.open('cloudflare.token')) {
      const ids: string[] = line.external ? [line.external] : [];
      if (ids.length === 0 && line.payload?.tokenName && tokenApi.list) {
        try {
          for await (const token of tokenApi.list()) if (token.name === line.payload.tokenName && token.id) ids.push(token.id);
        } catch (error: unknown) {
          residual.push(`could not list API tokens to find ${line.payload.tokenName} (${summarizeError(error)})`);
          continue;
        }
        if (ids.length === 0) { log.cancel(line.op, 'no token with its name exists at Cloudflare'); continue; }
      }
      if (ids.length === 0) {
        residual.push(`a token create (${line.op}) may have made a token named ${line.payload?.tokenName ?? '(unknown)'}; delete it in the Cloudflare dashboard (My Profile > API Tokens) if it is there`);
        continue;
      }
      const outcomes = await Promise.all(ids.map((id) => this.revokeOperationalToken(tokenApi, id)));
      const failed = outcomes.filter((outcome) => !outcome.revoked);
      if (failed.length === 0) log.cancel(line.op, `its token (${ids.join(', ')}) was never stored, so it was revoked`);
      else residual.push(...failed.map((outcome) => `token ${outcome.tokenId} was made and never stored, and revoking it failed: ${outcome.reason ?? 'unknown reason'}`));
    }
    return residual;
  }

  private async createOperationalTokenNow(input: CloudflareOperationalTokenInput): Promise<CloudflareOperationalTokenResult> {
    const bootstrapToken = clean(input.bootstrapToken);
    if (!bootstrapToken) {
      throw new CloudflareControlPlaneError(
        'bootstrapToken is required to create a Cloudflare operational token. The bootstrap token is used once and is not stored.',
        'CLOUDFLARE_BOOTSTRAP_TOKEN_REQUIRED',
        400,
      );
    }
    if (input.storeApiToken === false && !input.returnGeneratedToken) {
      // Cloudflare shows a token's value once. With nowhere to keep it and no
      // way to hand it back, the token would exist with broad rights and
      // nobody could ever use or find it.
      throw new CloudflareControlPlaneError(
        'storeApiToken is false and returnGeneratedToken is not set, so the new token value would be discarded. Set returnGeneratedToken to receive it, or leave storeApiToken on to store it in the GoodVibes secret store.',
        'CLOUDFLARE_TOKEN_UNRECOVERABLE',
        400,
      );
    }
    const persist = input.persistConfig !== false;
    const config = this.readConfig();
    const accountId = this.resolveAccountId(input.accountId);
    const components = resolveComponents(input.components);
    const requirements = buildTokenRequirements(components, false);
    const client = await this.createClient(bootstrapToken);
    // A zone the request names is looked up as named (an id wins over a name)
    // and never paired with the configured one; the configured id and name are
    // used together only when the request names no zone.
    const requestedZoneId = clean(input.zoneId);
    const requestedZoneName = clean(input.zoneName);
    let zone: { readonly id: string; readonly name: string } | undefined;
    if (!requestedZoneId && !requestedZoneName && config.zoneId) {
      zone = { id: config.zoneId, name: config.zoneName };
    } else if (requestedZoneId || requestedZoneName || config.zoneName) {
      const named = requestedZoneId || requestedZoneName || config.zoneName;
      zone = await resolveZone(client, {
        accountId,
        zoneId: requestedZoneId,
        zoneName: requestedZoneName,
        configuredZoneId: '',
        configuredZoneName: config.zoneName,
        required: true,
      });
      if (!zone) {
        // Without a zone the DNS permission falls back to every zone in the
        // account, which is never what a named zone asked for.
        throw new CloudflareControlPlaneError(
          `No Cloudflare zone named ${named} was found in account ${accountId}. Check the spelling, or omit zoneName to create a token without a DNS component.`,
          'CLOUDFLARE_ZONE_NOT_FOUND',
          400,
        );
      }
    }
    if (components.dns && !zone) {
      throw new CloudflareControlPlaneError(
        'The dns component needs a zone. Pass zoneId or zoneName (or configure cloudflare.zoneId), so the token is limited to that zone instead of every zone in the account.',
        'CLOUDFLARE_ZONE_REQUIRED',
        400,
      );
    }
    const tokenApi = this.requireUserTokens(client);
    const tokenRecord = this.operationalTokenRecord();
    const previous = tokenRecord.read();
    const signature = operationalTokenSignature(accountId, zone?.id, components);
    // A retry, a second Create or a provision after a restart for the same selection uses the
    // token already made: each new token is another live credential in the owner's account.
    // Reused only while Cloudflare still has it live: one read, on this path only.
    if (input.reuse !== false && input.storeApiToken !== false && !input.returnGeneratedToken
      && previous && previous.signature === signature && previous.apiTokenRef === config.apiTokenRef
      && (await this.resolveSecretRef(previous.apiTokenRef)).value
      && await this.operationalTokenIsLive(tokenApi, previous.tokenId)) {
      return {
        ok: true,
        tokenId: previous.tokenId,
        tokenName: previous.tokenName,
        tokenSource: 'bootstrap',
        reused: true,
        apiTokenRef: previous.apiTokenRef,
        accountId,
        ...(zone ? { zoneId: zone.id } : {}),
        permissions: requirements,
      };
    }
    const operations = this.operations();
    const residual = operations ? await this.settleOpenTokenCreates(tokenApi, operations) : [];
    const permissionGroups = await resolvePermissionGroups(requirements, (params) => tokenApi.permissionGroups.list(params));
    const policies = buildTokenPolicies(accountId, zone?.id, permissionGroups);
    // The token's name carries its operation, so a create whose answer was lost is found by name and never doubled.
    const op = newOperationId('cloudflare.token');
    const tokenName = `${clean(input.tokenName) || 'GoodVibes Cloudflare Operational'} ${op.slice(-12)}`;
    if (operations) await operations.accept({ op, kind: 'cloudflare.token', effect: effectKey(op, 'token'), payload: { accountId, signature, tokenName } });
    let token: CloudflareTokenCreateResponseLike;
    try {
      // Never repeated by the client: a second create after a lost answer is a second live credential.
      token = await tokenApi.create({
        name: tokenName,
        policies,
        ...(clean(input.expiresOn) ? { expires_on: clean(input.expiresOn) } : {}),
      }, { maxRetries: 0 });
    } catch (error: unknown) {
      const status = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'status')?.value : undefined;
      if (typeof status === 'number' && status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status)) {
        operations?.cancel(op, `Cloudflare refused the create (HTTP ${status})`);
        throw error;
      }
      throw new CloudflareControlPlaneError(
        `Cloudflare may have created the operational token "${tokenName}": its answer was not read (${summarizeError(error)}). Nothing was stored. Creating the token again first looks for "${tokenName}" and revokes it, since its value was never seen.`,
        'CLOUDFLARE_TOKEN_OUTCOME_UNKNOWN',
        502,
        { cause: error },
      );
    }
    if (operations && token.id) operations.note(op, token.id);
    await verifyCreatedTokenPolicies(token, permissionGroups, tokenApi.get ? (tokenId) => tokenApi.get!(tokenId) : undefined);
    if (!token.value) {
      throw new CloudflareControlPlaneError(`Cloudflare did not return a token value for the newly-created operational token${token.id ? ` (token id ${token.id})` : ''}. Creating the token again revokes that one first.`, 'CLOUDFLARE_TOKEN_VALUE_MISSING', 502);
    }

    let apiTokenRef: string | undefined;
    if (input.storeApiToken !== false) {
      try {
        await this.storeSecret(CLOUDFLARE_API_TOKEN_KEY, token.value);
        apiTokenRef = `goodvibes://secrets/goodvibes/${CLOUDFLARE_API_TOKEN_KEY}`;
        this.setConfig('cloudflare.apiTokenRef', apiTokenRef, persist);
        this.setConfig('cloudflare.accountId', accountId, persist);
        if (zone) {
          this.setConfig('cloudflare.zoneId', zone.id, persist);
          if (zone.name) this.setConfig('cloudflare.zoneName', zone.name, persist);
        }
      } catch (error: unknown) {
        throw new CloudflareControlPlaneError(
          `Cloudflare created the operational token${token.id ? ` (token id ${token.id})` : ''} but it could not be stored: ${summarizeError(error)}. The token value was not saved anywhere, so the token cannot be used: fix the storage problem, then create it again, which revokes this one first.`,
          'CLOUDFLARE_TOKEN_NOT_STORED',
          500,
          { cause: error },
        );
      }
    }

    // The stored token now holds the new value, so the one it replaced is of no use: revoke it.
    let replaced: CloudflareOperationalTokenResult['replaced'];
    if (apiTokenRef && token.id) {
      if (previous && previous.tokenId !== token.id) {
        replaced = await this.revokeOperationalToken(tokenApi, previous.tokenId);
      }
      try {
        tokenRecord.write({ version: 1, accountId, tokenId: token.id, tokenName, apiTokenRef, ...(zone ? { zoneId: zone.id } : {}), signature, createdAt: Date.now() });
      } catch (error: unknown) {
        logger.warn('cloudflare: the operational token was stored but its record was not; the next creation cannot reuse or revoke it', { tokenId: token.id, error: summarizeError(error) });
      }
    }
    // The value is where it was asked to go (stored, or handed back): the create is finished.
    if (operations) {
      const seen = await observe('Cloudflare returned the token and its value was kept', () => token.id ?? tokenName);
      operations.settle(op, seen ? done(seen) : unknownOutcome(refusal({ code: 'CLOUDFLARE_TOKEN_UNSEEN', state: 'not known', reason: 'no token id' })));
    }

    return {
      ok: true,
      ...(token.id ? { tokenId: token.id } : {}),
      tokenName,
      tokenSource: 'bootstrap',
      ...(replaced ? { replaced } : {}),
      ...(residual.length > 0 ? { residual } : {}),
      ...(apiTokenRef ? { apiTokenRef } : {}),
      ...(input.returnGeneratedToken ? { generatedToken: token.value } : {}),
      accountId,
      ...(zone ? { zoneId: zone.id } : {}),
      permissions: requirements,
    };
  }

  async discover(input: CloudflareDiscoverInput = {}): Promise<CloudflareDiscoverResult> {
    const apiToken = await this.resolveApiToken(input);
    if (!apiToken.value) {
      await this.refuseUnreadableStore('the Cloudflare API token');
      throw new CloudflareControlPlaneError(
        'Cloudflare API token is required. Set CLOUDFLARE_API_TOKEN, configure cloudflare.apiTokenRef, or pass apiToken.',
        'CLOUDFLARE_API_TOKEN_REQUIRED',
        400,
      );
    }
    const client = await this.createClient(apiToken.value);
    const config = this.readConfig();
    const warnings: string[] = [];
    const listed = <T>(label: string, items: AsyncIterable<T>): Promise<readonly T[]> =>
      collectAsync(items, undefined, () => truncationWarning(label, warnings));
    const accounts = client.accounts.list
      ? await listed('accounts', client.accounts.list())
      : await collectSingleAccount(client, clean(input.accountId) || config.accountId, warnings);
    const selectedAccountId = clean(input.accountId) || config.accountId || (accounts.length === 1 ? accounts[0]?.id ?? '' : '');
    const selectedAccount = selectedAccountId ? accounts.find((account) => account.id === selectedAccountId) ?? await client.accounts.get({ account_id: selectedAccountId }) : undefined;
    const zones = await discoverZones(client, {
      accountId: selectedAccount?.id ?? '',
      zoneName: input.zoneName,
      warnings,
    });
    const selectedZone = await selectDiscoveredZone(client, zones, {
      zoneId: input.zoneId,
      zoneName: input.zoneName,
      configuredZoneId: config.zoneId,
      configuredZoneName: config.zoneName,
      warnings,
    });

    let workerSubdomain: string | undefined;
    let queues: readonly CloudflareQueueLike[] | undefined;
    let kvNamespaces: readonly CloudflareKvNamespaceLike[] | undefined;
    let durableObjectNamespaces: readonly CloudflareDurableObjectNamespaceLike[] | undefined;
    let r2Buckets: readonly CloudflareR2BucketLike[] | undefined;
    let secretsStores: readonly CloudflareSecretsStoreLike[] | undefined;
    let tunnels: readonly CloudflareTunnelLike[] | undefined;
    let accessApplications: readonly CloudflareAccessApplicationLike[] | undefined;

    if (input.includeResources !== false && selectedAccount) {
      workerSubdomain = await tryDiscover('worker-subdomain', warnings, async () => (await client.workers.subdomains.get({ account_id: selectedAccount.id })).subdomain);
      queues = await tryDiscover('queues', warnings, async () => listed('queues', client.queues.list({ account_id: selectedAccount.id })));
      if (client.kv) kvNamespaces = await tryDiscover('kv-namespaces', warnings, async () => listed('KV namespaces', client.kv!.namespaces.list({ account_id: selectedAccount.id })));
      if (client.durableObjects) durableObjectNamespaces = await tryDiscover('durable-object-namespaces', warnings, async () => listed('Durable Object namespaces', client.durableObjects!.namespaces.list({ account_id: selectedAccount.id })));
      if (client.r2) r2Buckets = await tryDiscover('r2-buckets', warnings, async () => (await client.r2?.buckets.list({ account_id: selectedAccount.id }))?.buckets ?? []);
      if (client.secretsStore) secretsStores = await tryDiscover('secrets-stores', warnings, async () => listed('Secrets Stores', client.secretsStore!.stores.list({ account_id: selectedAccount.id })));
      if (client.zeroTrust?.tunnels) tunnels = await tryDiscover('zero-trust-tunnels', warnings, async () => listed('tunnels', client.zeroTrust!.tunnels!.cloudflared.list({ account_id: selectedAccount.id, is_deleted: false })));
      if (client.zeroTrust?.access) accessApplications = await tryDiscover('access-applications', warnings, async () => listed('Access applications', client.zeroTrust!.access!.applications.list({ account_id: selectedAccount.id })));
    } else if (!selectedAccount) {
      warnings.push('Select a Cloudflare account before discovering account-scoped resources.');
    }

    return {
      ok: true,
      tokenSource: apiToken.source,
      accounts,
      ...(selectedAccount ? { selectedAccount } : {}),
      zones,
      ...(selectedZone ? { selectedZone } : {}),
      ...(workerSubdomain ? { workerSubdomain } : {}),
      ...(queues ? { queues } : {}),
      ...(kvNamespaces ? { kvNamespaces } : {}),
      ...(durableObjectNamespaces ? { durableObjectNamespaces } : {}),
      ...(r2Buckets ? { r2Buckets } : {}),
      ...(secretsStores ? { secretsStores } : {}),
      ...(tunnels ? { tunnels } : {}),
      ...(accessApplications ? { accessApplications } : {}),
      warnings,
    };
  }

  async validate(input: CloudflareValidateInput): Promise<CloudflareValidateResult> {
    const accountId = this.resolveAccountId(input.accountId);
    const apiToken = await this.resolveApiToken(input);
    if (!apiToken.value) {
      await this.refuseUnreadableStore('the Cloudflare API token');
      throw new CloudflareControlPlaneError(
        'Cloudflare API token is required. Set CLOUDFLARE_API_TOKEN, configure cloudflare.apiTokenRef, or pass apiToken.',
        'CLOUDFLARE_API_TOKEN_REQUIRED',
        400,
      );
    }
    const client = await this.createClient(apiToken.value);
    const account = await client.accounts.get({ account_id: accountId });
    return {
      ok: true,
      account: {
        id: account.id,
        name: account.name,
        ...(account.type ? { type: account.type } : {}),
      },
      tokenSource: apiToken.source,
    };
  }

  async provision(input: CloudflareProvisionInput): Promise<CloudflareProvisionResult> {
    return this.serialized(() => this.provisionNow(input));
  }

  private async provisionNow(input: CloudflareProvisionInput): Promise<CloudflareProvisionResult> {
    const steps: CloudflareProvisionStep[] = [];
    const record: ProvisionRecordDraft = {};
    try {
      const result = await this.runProvision(input, steps, record);
      this.recordProvisioned(input, record, steps);
      return result;
    } catch (error: unknown) {
      this.recordProvisioned(input, record, steps);
      // Provisioning has no rollback. When it stops part-way the steps already
      // taken are the only record of what now exists at Cloudflare, so they
      // travel with the error (in its message, since a route may drop fields).
      if (steps.length === 0) throw error;
      const known = error instanceof CloudflareControlPlaneError ? error : null;
      const reason = error instanceof Error ? error.message : String(error);
      const done = steps.map((step) => `${step.name} (${step.status})`).join(', ');
      throw new CloudflareControlPlaneError(
        `${reason} Provisioning stopped part-way. Done before the failure: ${done}. Nothing was rolled back; running provision again is safe because existing resources are found by name and reused.`,
        known?.code ?? 'CLOUDFLARE_ERROR',
        known?.status ?? 500,
        { partial: { steps: [...steps] }, cause: error },
      );
    }
  }

  /** What exists at Cloudflare after a run, kept for status and disable; a run that persists nothing records nothing. */
  private recordProvisioned(input: CloudflareProvisionInput, record: ProvisionRecordDraft, steps: CloudflareProvisionStep[]): void {
    if (input.persistConfig === false || !record.accountId || Object.keys(record).length <= 1) return;
    try {
      this.provisionedStore().merge({ ...record, accountId: record.accountId });
    } catch (error: unknown) {
      steps.push({ name: 'record-resources', status: 'warning', message: `Could not record what was provisioned (${summarizeError(error)}); status may not list these components until provisioning runs again.` });
    }
  }

  private async runProvision(input: CloudflareProvisionInput, steps: CloudflareProvisionStep[], record: ProvisionRecordDraft): Promise<CloudflareProvisionResult> {
    const persist = input.persistConfig !== false;
    const config = this.readConfig();
    const components = resolveComponents(input.components);
    const accountId = this.resolveAccountId(input.accountId);
    const workerName = this.resolveWorkerName(input.workerName);
    const queueName = clean(input.queueName) || config.queueName || DEFAULTS.queueName;
    const deadLetterQueueName = clean(input.deadLetterQueueName) || config.deadLetterQueueName || DEFAULTS.deadLetterQueueName;
    const daemonBaseUrl = stripTrailingSlash(clean(input.daemonBaseUrl) || config.daemonBaseUrl);
    let daemonHostname = normalizeHostname(clean(input.daemonHostname) || config.daemonHostname || hostnameFromUrl(daemonBaseUrl));
    let workerHostname = normalizeHostname(clean(input.workerHostname) || config.workerHostname);
    const workerCron = clean(input.workerCron) || config.workerCron || DEFAULTS.workerCron;
    const queueJobPayloads = input.queueJobPayloads === true;

    if (components.workers && !daemonBaseUrl) {
      throw new CloudflareControlPlaneError(
        'cloudflare.daemonBaseUrl is required so the deployed Worker can reach the GoodVibes daemon.',
        'CLOUDFLARE_DAEMON_URL_REQUIRED',
        400,
      );
    }

    // Verification and the stored config both need an https Worker URL, so a
    // URL that can never work is refused before anything is written.
    const requestedWorkerBaseUrl = stripTrailingSlash(clean(input.workerBaseUrl) || config.workerBaseUrl);
    if (components.workers && requestedWorkerBaseUrl && (clean(input.workerBaseUrl) || input.verify !== false) && !normalizeWorkerBaseUrl(requestedWorkerBaseUrl)) {
      throw new CloudflareControlPlaneError(
        'cloudflare.workerBaseUrl must be a plain https URL without credentials, query parameters, or fragments.',
        'CLOUDFLARE_WORKER_URL_INVALID',
        400,
      );
    }

    const apiToken = await this.resolveApiToken(input);
    if (!apiToken.value) {
      await this.refuseUnreadableStore('the Cloudflare API token');
      throw new CloudflareControlPlaneError(
        'Cloudflare API token is required. Set CLOUDFLARE_API_TOKEN, configure cloudflare.apiTokenRef, or pass apiToken.',
        'CLOUDFLARE_API_TOKEN_REQUIRED',
        400,
      );
    }

    // A run that keeps nothing locally must hand back what Cloudflare or this
    // run generated and will not show again.
    const exposeGeneratedSecrets = input.returnGeneratedSecrets === true || !persist;

    // Everything that can be refused locally is refused before the first write
    // at Cloudflare, so a missing credential never leaves a half-built account.
    const operatorToken = components.workers ? await this.resolveOperatorToken(input) : undefined;
    if (operatorToken && !operatorToken.value) {
      await this.refuseUnreadableStore('the Worker-to-daemon operator token');
      throw new CloudflareControlPlaneError(
        'A Worker-to-daemon operator token is required. Pass operatorToken, configure cloudflare.workerTokenRef, or ensure the daemon has an operator token.',
        'CLOUDFLARE_OPERATOR_TOKEN_REQUIRED',
        400,
      );
    }

    const client = await this.createClient(apiToken.value);
    const resourceContext = this.createProvisioningContext();
    const account = await client.accounts.get({ account_id: accountId });
    steps.push({ name: 'validate-account', status: 'ok', message: `Validated Cloudflare account ${account.name}.`, resourceId: account.id });
    record.accountId = accountId;

    // Only a token the account accepted may replace the stored one.
    if (input.storeApiToken && input.apiToken) {
      if (persist) {
        await this.storeSecret(CLOUDFLARE_API_TOKEN_KEY, input.apiToken);
        this.setConfig('cloudflare.apiTokenRef', `goodvibes://secrets/goodvibes/${CLOUDFLARE_API_TOKEN_KEY}`, persist);
        steps.push({ name: 'store-api-token', status: 'ok', message: 'Stored Cloudflare API token in the GoodVibes secret store.' });
      } else {
        steps.push({ name: 'store-api-token', status: 'skipped', message: 'persistConfig is false, so the Cloudflare API token was not stored.' });
      }
    }

    const zone = await resolveZone(client, {
      accountId,
      zoneId: input.zoneId,
      zoneName: input.zoneName,
      configuredZoneId: config.zoneId,
      configuredZoneName: config.zoneName,
      required: components.dns,
    });
    if (zone) {
      this.setConfig('cloudflare.zoneId', zone.id, persist);
      this.setConfig('cloudflare.zoneName', zone.name, persist);
      steps.push({ name: 'zone', status: 'ok', message: `Using Cloudflare zone ${zone.name}.`, resourceId: zone.id });
    } else if (components.dns) {
      steps.push({ name: 'zone', status: 'warning', message: 'No Cloudflare zone was selected; DNS hostname automation was skipped.' });
    }
    const normalizedHostnames = normalizeProvisionHostnames({
      zoneName: zone?.name ?? '',
      workerName,
      daemonHostname,
      workerHostname,
      needsDaemonHostname: components.zeroTrustTunnel || components.zeroTrustAccess || components.dns,
      needsWorkerHostname: components.dns,
      steps,
    });
    daemonHostname = normalizedHostnames.daemonHostname;
    workerHostname = normalizedHostnames.workerHostname;

    let deadLetterQueue: CloudflareQueueLike | undefined;
    let queue: CloudflareQueueLike | undefined;
    let deadLetterQueueId = '';
    let queueId = '';
    if (components.queues) {
      deadLetterQueue = await ensureQueue(client, accountId, deadLetterQueueName, steps, 'dead-letter-queue');
      queue = await ensureQueue(client, accountId, queueName, steps, 'queue');
      deadLetterQueueId = requireQueueId(deadLetterQueue, deadLetterQueueName);
      queueId = requireQueueId(queue, queueName);
      record.queues = { queueName, queueId, deadLetterQueueName, deadLetterQueueId };
    }

    const kvName = clean(input.kvNamespaceName) || config.kvNamespaceName || DEFAULTS.kvNamespaceName;
    const kvId = clean(input.kvNamespaceId) || config.kvNamespaceId;
    const kv = components.kv ? await ensureKvNamespace(resourceContext, client, accountId, kvName, kvId, persist, steps) : undefined;
    if (kv) record.kv = { namespaceId: requireKvNamespaceId(kv), title: kv.title ?? kvName };
    const r2 = components.r2 ? await ensureR2Bucket(resourceContext, client, accountId, clean(input.r2BucketName) || config.r2BucketName || DEFAULTS.r2BucketName, persist, steps) : undefined;
    if (r2?.name) record.r2 = { bucketName: r2.name };
    const secretsStoreName = clean(input.secretsStoreName) || config.secretsStoreName || DEFAULTS.secretsStoreName;
    const secretsStoreId = clean(input.secretsStoreId) || config.secretsStoreId;
    const secretsStore = components.secretsStore ? await ensureSecretsStore(resourceContext, client, accountId, secretsStoreName, secretsStoreId, persist, steps) : undefined;
    if (secretsStore) record.secretsStore = { storeId: secretsStore.id, storeName: secretsStore.name, secrets: [] };
    const tunnel = components.zeroTrustTunnel
      ? await ensureTunnel(resourceContext, client, {
        accountId,
        tunnelName: clean(input.tunnelName) || config.tunnelName || DEFAULTS.tunnelName,
        tunnelId: clean(input.tunnelId) || config.tunnelId,
        daemonHostname,
        tunnelServiceUrl: stripTrailingSlash(clean(input.tunnelServiceUrl) || daemonBaseUrl),
        tokenRef: clean(input.tunnelTokenRef) || undefined,
        persist,
        returnGeneratedSecrets: input.returnGeneratedSecrets === true,
        steps,
      })
      : undefined;
    if (tunnel) record.tunnel = { id: tunnel.id, name: tunnel.name };

    // Access comes before the Worker and DNS: the Worker needs the service
    // token to get past it, and the daemon hostname is published only once the
    // application protects it.
    const problems: string[] = [];
    const access = components.zeroTrustAccess
      ? await ensureAccess(resourceContext, client, {
        accountId,
        daemonHostname,
        accessAppId: clean(input.accessAppId) || config.accessAppId,
        accessServiceTokenId: clean(input.accessServiceTokenId) || config.accessServiceTokenId,
        accessServiceTokenRef: clean(input.accessServiceTokenRef) || config.accessServiceTokenRef,
        ...(zone ? { zone } : {}),
        persist,
        steps,
      })
      : undefined;
    const accessApplied = Boolean(access?.appId);
    if (access?.appId) record.access = { appId: access.appId, serviceTokenId: access.serviceTokenId, hostname: daemonHostname };
    if (components.zeroTrustAccess && !accessApplied) {
      problems.push(`Access protection was asked for and is not applied to ${daemonHostname || 'the daemon hostname'}, so the hostname was not published.`);
    }
    const accessCredentials = access && accessApplied ? await this.accessCredentialsFor(access) : null;

    const freeTierMode = this.options.configManager.get('cloudflare.freeTierMode');
    const queueLimits = {
      freeTierMode,
      maxQueueOpsPerDay: this.options.configManager.get('cloudflare.maxQueueOpsPerDay'),
      maxQueueMessagesPerDay: this.options.configManager.get('batch.maxQueueMessagesPerDay'),
      maxQueuePayloadBytes: this.options.configManager.get('batch.maxQueuePayloadBytes'),
    };
    const budgeted = components.workers && components.queues && (queueLimits.maxQueueOpsPerDay > 0 || queueLimits.maxQueueMessagesPerDay > 0);
    // The daily queue budget is counted in the coordinator Durable Object. It is
    // part of the Worker script (no separate account resource, no extra token
    // permission), so a budgeted queue gets it unless the caller turned it off.
    const useCoordinator = components.durableObjects || (budgeted && input.components?.durableObjects !== false);
    if (budgeted && !useCoordinator) {
      steps.push({ name: 'queue-budget', status: 'warning', message: 'durableObjects was turned off, so nothing counts queue use and the daily queue budget (cloudflare.maxQueueOpsPerDay, batch.maxQueueMessagesPerDay) is not enforced.' });
    }

    let generatedWorkerClientToken: string | undefined;
    let effectiveWorkerClientToken = '';
    let subdomain = '';
    let workerBaseUrl = stripTrailingSlash(clean(input.workerBaseUrl) || config.workerBaseUrl);
    const workerOrigins: string[] = [config.workerBaseUrl];
    let workerUploaded: WorkerUploadResult | undefined;
    if (components.workers) {
      // Through a tunnel the daemon is reached at its public hostname; its base
      // URL is then the tunnel's local origin, which the Worker cannot reach.
      const workerDaemonUrl = tunnel && daemonHostname ? `https://${daemonHostname}` : daemonBaseUrl;
      const storeSecrets = secretsStore && this.secretsStoreSecretNames(workerName);
      const placedInStore: { name: string; id: string }[] = [];
      if (secretsStore && storeSecrets) {
        // Each secret is recorded as soon as it exists, so a later failure still leaves its id where status and disable find it.
        const place = async (name: string, value: string): Promise<void> => {
          placedInStore.push(await ensureSecretsStoreSecret(client, { accountId, storeId: secretsStore.id, name, value }));
          record.secretsStore = { storeId: secretsStore.id, storeName: secretsStore.name, secrets: placedInStore.map((secret) => ({ name: secret.name, id: secret.id })) };
        };
        await place(storeSecrets.operatorToken, operatorToken?.value ?? '');
        if (accessCredentials) await place(storeSecrets.accessClientSecret, accessCredentials.clientSecret);
        steps.push({ name: 'secrets-store-worker-credentials', status: 'ok', message: `Stored the Worker's daemon credential${accessCredentials ? ' and Access secret' : ''} in Secrets Store ${secretsStore.name}; the Worker reads them from there.`, resourceId: secretsStore.id });
      }
      workerUploaded = await uploadWorker(client, {
        accountId,
        workerName,
        queueName: components.queues ? queueName : '',
        daemonBaseUrl: workerDaemonUrl,
        queueJobPayloads,
        kvNamespaceId: kv?.id ?? '',
        r2BucketName: r2?.name ?? '',
        durableObject: useCoordinator,
        ...(components.queues ? { queueLimits } : {}),
        ...(secretsStore && storeSecrets ? {
          secretsStore: {
            storeId: secretsStore.id,
            operatorTokenSecretName: storeSecrets.operatorToken,
            ...(accessCredentials ? { accessClientSecretName: storeSecrets.accessClientSecret } : {}),
          },
        } : {}),
      });
      steps.push({ name: 'deploy-worker', status: 'ok', message: `Uploaded Worker ${workerName}${workerDaemonUrl !== daemonBaseUrl ? `; it reaches the daemon at ${workerDaemonUrl} through the tunnel` : ''}.`, resourceId: workerName });
      if (useCoordinator) {
        steps.push({
          name: 'durable-object-migration',
          status: workerUploaded.durableObjectMigration === 'recovered-existing-class' ? 'warning' : 'ok',
          message: `${describeWorkerUploadDurableObjectMigration(workerUploaded)}${components.durableObjects ? '' : ' Added because the coordinator counts the daily queue budget.'}`,
          resourceId: workerUploaded.namespaceId,
        });
      }
      const edgeJobs = [
        kv ? 'KV records each queued job\'s delivery state (GET /batch/queue/jobs/<id>)' : '',
        r2 ? 'R2 holds queued job bodies so the queue carries only their keys' : '',
        useCoordinator && budgeted ? 'the coordinator enforces the daily queue budget' : '',
      ].filter(Boolean);
      if (edgeJobs.length > 0) steps.push({ name: 'worker-edge-state', status: 'ok', message: `In the batch path, ${edgeJobs.join('; ')}.` });

      if (input.storeOperatorToken && input.operatorToken) {
        if (persist) {
          await this.storeSecret(CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY, input.operatorToken);
          this.setConfig('cloudflare.workerTokenRef', `goodvibes://secrets/goodvibes/${CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY}`, persist);
          steps.push({ name: 'store-worker-token', status: 'ok', message: 'Stored Worker-to-daemon token in the GoodVibes secret store.' });
        } else {
          steps.push({ name: 'store-worker-token', status: 'skipped', message: 'persistConfig is false, so the Worker-to-daemon token was not stored.' });
        }
      }
      if (secretsStore && storeSecrets) {
        // The credential now lives in the Secrets Store; a copy left on the script would outlive a rotation there.
        await deleteWorkerSecret(client, accountId, workerName, WORKER_OPERATOR_TOKEN_SECRET);
      } else {
        await client.workers.scripts.secrets.update(workerName, {
          account_id: accountId,
          name: WORKER_OPERATOR_TOKEN_SECRET,
          text: operatorToken?.value ?? '',
          type: 'secret_text',
        });
      }
      steps.push(operatorToken?.source === 'auth-token'
        ? {
            name: 'set-worker-daemon-secret',
            status: 'warning',
            message: "Configured the Worker-to-daemon bearer token from the daemon's own auth token. Anyone who can read this Worker's secrets can then call the daemon with its main credential; pass a dedicated operatorToken to avoid that.",
          }
        : { name: 'set-worker-daemon-secret', status: 'ok', message: 'Configured Worker-to-daemon bearer token secret.' });
      if (accessCredentials) {
        await client.workers.scripts.secrets.update(workerName, { account_id: accountId, name: WORKER_ACCESS_CLIENT_ID_SECRET, text: accessCredentials.clientId, type: 'secret_text' });
        if (secretsStore && storeSecrets) {
          await deleteWorkerSecret(client, accountId, workerName, WORKER_ACCESS_CLIENT_SECRET_SECRET);
        } else {
          await client.workers.scripts.secrets.update(workerName, { account_id: accountId, name: WORKER_ACCESS_CLIENT_SECRET_SECRET, text: accessCredentials.clientSecret, type: 'secret_text' });
        }
        steps.push({ name: 'set-worker-access-secret', status: 'ok', message: 'The Worker presents the Access service token to the daemon hostname.' });
      } else if (accessApplied) {
        problems.push('The Worker has no Access service token credential, so Access refuses its calls to the daemon.');
        steps.push({
          name: 'set-worker-access-secret',
          status: 'warning',
          message: 'Access protects the daemon hostname but the service token secret is not on record, so the Worker would be refused. Set cloudflare.accessServiceTokenRef, or delete the "GoodVibes Daemon" service token in Cloudflare and provision again.',
        });
      }

      const workerClientToken = await this.resolveWorkerClientToken(input);
      effectiveWorkerClientToken = workerClientToken.value ?? '';
      if (!effectiveWorkerClientToken) {
        effectiveWorkerClientToken = this.generateToken();
        generatedWorkerClientToken = effectiveWorkerClientToken;
        if (persist) {
          await this.storeSecret(CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY, effectiveWorkerClientToken);
          this.setConfig('cloudflare.workerClientTokenRef', `goodvibes://secrets/goodvibes/${CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY}`, persist);
          steps.push({ name: 'generate-worker-client-token', status: 'ok', message: 'Generated and stored Worker client bearer token.' });
        } else {
          steps.push({ name: 'generate-worker-client-token', status: 'skipped', message: 'persistConfig is false, so the generated Worker client token was not stored; it is returned in generatedSecrets.' });
        }
      } else if (input.storeWorkerClientToken && input.workerClientToken) {
        if (persist) {
          await this.storeSecret(CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY, input.workerClientToken);
          this.setConfig('cloudflare.workerClientTokenRef', `goodvibes://secrets/goodvibes/${CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY}`, persist);
          steps.push({ name: 'store-worker-client-token', status: 'ok', message: 'Stored Worker client bearer token in the GoodVibes secret store.' });
        } else {
          steps.push({ name: 'store-worker-client-token', status: 'skipped', message: 'persistConfig is false, so the Worker client token was not stored.' });
        }
      }
      await client.workers.scripts.secrets.update(workerName, {
        account_id: accountId,
        name: WORKER_CLIENT_TOKEN_SECRET,
        text: effectiveWorkerClientToken,
        type: 'secret_text',
      });
      steps.push({ name: 'set-worker-client-secret', status: 'ok', message: 'Configured Worker client bearer token secret.' });

      subdomain = await configureWorkerSubdomain(resourceContext, client, {
        accountId,
        workerName,
        requestedSubdomain: input.workerSubdomain,
        enableWorkersDev: input.enableWorkersDev !== false,
        steps,
        persist,
      });
      const inferredWorkerBaseUrl = subdomain ? `https://${workerName}.${subdomain}.workers.dev` : '';
      workerOrigins.push(inferredWorkerBaseUrl, workerHostname ? `https://${workerHostname}` : '');
      // A Worker URL typed into this request receives only a token this request
      // supplied or generated; a stored token still goes only to configured URLs.
      if (workerClientToken.source === 'body' || workerClientToken.source === 'missing') workerOrigins.push(clean(input.workerBaseUrl));
      workerBaseUrl = workerBaseUrl || inferredWorkerBaseUrl;
      if (workerBaseUrl) {
        this.setConfig('cloudflare.workerBaseUrl', workerBaseUrl, persist);
      } else {
        steps.push({
          name: 'worker-base-url',
          status: 'warning',
          message: 'Could not infer workerBaseUrl. Configure cloudflare.workerBaseUrl after assigning a custom route or workers.dev subdomain.',
        });
      }

      if (workerCron) {
        await configureWorkerSchedule(client, { accountId, workerName, workerCron, steps });
      } else {
        steps.push({ name: 'configure-cron', status: 'skipped', message: 'No Worker cron configured.' });
      }
      record.worker = {
        name: workerName,
        ...(workerBaseUrl ? { baseUrl: workerBaseUrl } : {}),
        workersDevRoute: input.enableWorkersDev !== false,
        ...(workerCron ? { cron: workerCron } : {}),
        daemonCredential: secretsStore && storeSecrets ? 'secrets-store' : 'script-secret',
      };
    }

    const consumer = components.queues && components.workers
      ? await ensureQueueConsumer(client, {
        accountId,
        queueId,
        workerName,
        deadLetterQueueName,
        steps,
      })
      : undefined;
    if (components.queues && !components.workers) {
      steps.push({ name: 'queue-consumer', status: 'warning', message: 'Cloudflare Queues were provisioned without a Worker consumer.' });
    }

    const durableObject = useCoordinator && components.workers
      ? await findDurableObjectNamespace(resourceContext, client, accountId, clean(input.durableObjectNamespaceName) || config.durableObjectNamespaceName || COORDINATOR_CLASS_NAME, persist, steps)
      : undefined;
    if (durableObject) {
      const namespaceId = durableObject.id ?? workerUploaded?.namespaceId;
      record.durableObjects = { className: COORDINATOR_CLASS_NAME, ...(namespaceId ? { namespaceId } : {}) };
    }

    const dnsRecords = await configureDns(client, {
      enabled: components.dns,
      zone,
      daemonHostname,
      tunnelId: tunnel?.id ?? '',
      ...(components.zeroTrustAccess && !accessApplied
        ? { withholdDaemonHostname: 'Access protection was asked for and is not applied, and the hostname would reach the daemon without it. Fix the Access step above and provision again.' }
        : {}),
      workerHostname,
      workerBaseUrl,
      steps,
    });
    if (dnsRecords.length > 0) record.dns = dnsRecords.map((entry) => ({ name: entry.name, ...(entry.id ? { id: entry.id } : {}) }));

    this.setConfig('cloudflare.accountId', accountId, persist);
    if (components.workers) {
      this.setConfig('cloudflare.workerName', workerName, persist);
      this.setConfig('cloudflare.daemonBaseUrl', daemonBaseUrl, persist);
      if (daemonHostname) this.setConfig('cloudflare.daemonHostname', daemonHostname, persist);
      if (workerHostname) this.setConfig('cloudflare.workerHostname', workerHostname, persist);
      this.setConfig('cloudflare.workerCron', workerCron, persist);
    }
    if (components.queues) {
      this.setConfig('cloudflare.queueName', queueName, persist);
      this.setConfig('cloudflare.deadLetterQueueName', deadLetterQueueName, persist);
    }
    if (input.batchMode) this.setConfig('batch.mode', input.batchMode, persist);

    // The connector has to be up before the Worker is checked through the tunnel.
    let connector = tunnel ? await this.startTunnelConnector(persist, steps) : undefined;
    const startedConnector = tunnel && persist ? this.options.tunnelConnector : undefined;

    const verifyRequested = components.workers && input.verify !== false;
    const verification = verifyRequested && workerBaseUrl
      ? await this.verifyWorker(workerBaseUrl, effectiveWorkerClientToken, workerOrigins)
      : undefined;
    if (verification) {
      if (verification.ok) {
        steps.push({ name: 'verify-worker', status: 'ok', message: 'Verified Worker health and daemon batch proxy.' });
      } else {
        const failures = [
          verification.workerHealth.ok ? '' : `health check answered ${verification.workerHealth.status}${verification.workerHealth.error ? ` (${verification.workerHealth.error.slice(0, 200)})` : ''}`,
          verification.daemonBatchProxy && !verification.daemonBatchProxy.ok ? `daemon proxy answered ${verification.daemonBatchProxy.status}${verification.daemonBatchProxy.error ? ` (${verification.daemonBatchProxy.error.slice(0, 200)})` : ''}` : '',
        ].filter(Boolean).join('; ');
        problems.push(`The Worker could not reach the daemon: ${failures}.`);
        steps.push({ name: 'verify-worker', status: 'warning', message: `Worker check failed: ${failures}. Fix the cause, then in Devices and network under Cloudflare check the worker and deploy again.` });
      }
    } else if (verifyRequested) {
      problems.push('No Worker URL is known, so the Worker was not checked.');
    } else if (components.workers) {
      steps.push({ name: 'verify-worker', status: 'skipped', message: 'Verification was turned off, so the integration was switched on without checking that the Worker reaches the daemon.' });
    }

    // The daemon starts using Cloudflare only when what was asked for works.
    if (problems.length === 0) {
      this.setConfig('cloudflare.enabled', true, persist);
      if (components.queues && components.workers) this.setConfig('batch.queueBackend', 'cloudflare', persist);
      steps.push({ name: 'switch-on', status: 'ok', message: components.queues && components.workers ? 'Turned the Cloudflare integration on and moved the batch queue backend to Cloudflare.' : 'Turned the Cloudflare integration on.' });
    } else {
      steps.push({ name: 'switch-on', status: 'warning', message: `The integration was not turned on and the batch queue backend was not changed, because: ${problems.join(' ')}` });
      if (startedConnector) {
        // The connector was started for the check regardless of the setting; now
        // the setting decides: off, it stops; already on from an earlier run, it stays.
        connector = await startedConnector.reconcile();
        const step = this.tunnelConnectorStep(connector);
        const at = steps.findIndex((entry) => entry.name === 'tunnel-connector');
        if (at >= 0) steps[at] = step;
        else steps.push(step);
      }
    }

    const generatedSecrets = {
      ...(generatedWorkerClientToken && exposeGeneratedSecrets ? { workerClientToken: generatedWorkerClientToken } : {}),
      ...(tunnel?.token && input.returnGeneratedSecrets ? { tunnelToken: tunnel.token } : {}),
      ...(access?.credentials && exposeGeneratedSecrets ? { accessServiceTokenClientId: access.credentials.clientId } : {}),
      ...(access?.credentials && exposeGeneratedSecrets ? { accessServiceTokenClientSecret: access.credentials.clientSecret } : {}),
    };

    return {
      ok: problems.length === 0,
      dryRun: false,
      steps,
      warnings: steps.filter((step) => step.status === 'warning').map((step) => step.message ?? step.name),
      account: { id: account.id, name: account.name },
      ...(components.queues ? {
        queues: {
          queueName,
          queueId,
          deadLetterQueueName,
          deadLetterQueueId,
          ...(consumer?.consumer_id ? { consumerId: consumer.consumer_id } : {}),
        },
      } : {}),
      ...(components.workers ? {
        worker: {
          name: workerName,
          ...(workerBaseUrl ? { baseUrl: workerBaseUrl } : {}),
          ...(subdomain ? { subdomain } : {}),
          ...(workerHostname ? { hostname: workerHostname } : {}),
          ...(workerCron ? { cron: workerCron } : {}),
        },
      } : {}),
      ...(tunnel ? {
        tunnel: {
          id: tunnel.id,
          name: tunnel.name,
          ...(daemonHostname ? { hostname: daemonHostname } : {}),
          ...(tunnel.tokenRef ? { tokenRef: tunnel.tokenRef } : {}),
          ...(connector ? { connector } : {}),
        },
      } : {}),
      ...(access ? {
        access: {
          ...(access.appId ? { appId: access.appId } : {}),
          ...(access.serviceTokenId ? { serviceTokenId: access.serviceTokenId } : {}),
          ...(access.serviceTokenRef ? { serviceTokenRef: access.serviceTokenRef } : {}),
        },
      } : {}),
      ...(dnsRecords.length > 0 && zone ? { dns: { zoneId: zone.id, zoneName: zone.name, records: dnsRecords } } : {}),
      ...(kv ? { kv: { namespaceName: kv.title ?? kvName, namespaceId: requireKvNamespaceId(kv) } } : {}),
      ...(durableObject ? { durableObjects: { namespaceName: durableObject.name ?? durableObject.class ?? COORDINATOR_CLASS_NAME, ...(durableObject.id ? { namespaceId: durableObject.id } : {}) } } : {}),
      ...(r2 ? { r2: { bucketName: r2.name ?? DEFAULTS.r2BucketName, storageClass: 'Standard' } } : {}),
      ...(secretsStore ? { secretsStore: { storeName: secretsStore.name, storeId: secretsStore.id } } : {}),
      ...(verification ? { verification } : {}),
      ...(Object.keys(generatedSecrets).length > 0 ? { generatedSecrets } : {}),
    };
  }

  /** Start the daemon's tunnel connector for a tunnel this run configured, and say where it stands. */
  private async startTunnelConnector(persist: boolean, steps: CloudflareProvisionStep[]): Promise<CloudflareTunnelConnectorStatus | undefined> {
    const connector = this.options.tunnelConnector;
    if (!connector) {
      steps.push({ name: 'tunnel-connector', status: 'warning', message: 'This process does not run the tunnel connector. The daemon runs it whenever cloudflare.enabled is on and a tunnel is recorded, and follows changes to those settings; the Cloudflare tab of Devices and network (the daemon\'s cloudflare.status) says whether it is connected.' });
      return undefined;
    }
    if (!persist) {
      steps.push({ name: 'tunnel-connector', status: 'skipped', message: 'persistConfig is false, so the daemon has no stored tunnel to connect and the connector was not started.' });
      return connector.status();
    }
    await connector.reconcile({ force: true });
    const status = await connector.waitUntilSettled(TUNNEL_CONNECT_WAIT_MS);
    steps.push(this.tunnelConnectorStep(status));
    return status;
  }

  private tunnelConnectorStep(status: CloudflareTunnelConnectorStatus): CloudflareProvisionStep {
    return {
      name: 'tunnel-connector',
      status: status.state === 'connected' ? 'ok' : 'warning',
      message: `Tunnel connector ${status.state}: ${status.detail}${status.next?.[0] ? ` Next: ${status.next[0]}.` : ''}`,
    };
  }

  private async accessCredentialsFor(access: CloudflareAccessOutcome): Promise<CloudflareAccessCredentials | null> {
    if (access.credentials) return access.credentials;
    if (access.serviceTokenRef) {
      const fromRef = parseAccessCredentials((await this.resolveSecretRef(access.serviceTokenRef)).value);
      if (fromRef) return fromRef;
    }
    return parseAccessCredentials(revealOrNull(await this.options.secretsManager?.get(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY), 'dispatch'));
  }

  /** Secrets Store names are account-wide, so they carry the Worker name. */
  private secretsStoreSecretNames(workerName: string): { readonly operatorToken: string; readonly accessClientSecret: string } {
    const prefix = workerName.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    return { operatorToken: `${prefix}_OPERATOR_TOKEN`, accessClientSecret: `${prefix}_ACCESS_CLIENT_SECRET` };
  }

  private provisionedStore(): CloudflareProvisionedStore {
    const configManager = this.options.configManager;
    return openProvisionedStore(typeof configManager.getControlPlaneConfigDir === 'function' ? configManager.getControlPlaneConfigDir() : undefined);
  }

  async verify(input: CloudflareVerifyInput = {}): Promise<CloudflareVerifyResult> {
    const config = this.readConfig();
    const workerBaseUrl = stripTrailingSlash(clean(input.workerBaseUrl) || config.workerBaseUrl);
    if (!workerBaseUrl) {
      throw new CloudflareControlPlaneError('cloudflare.workerBaseUrl is required for verification.', 'CLOUDFLARE_WORKER_URL_REQUIRED', 400);
    }
    const workerClientToken = await this.resolveWorkerClientToken(input);
    // A token the caller typed is theirs to send anywhere; a stored one only
    // goes to the Worker this daemon was configured with.
    const origins = workerClientToken.source === 'body' ? [workerBaseUrl] : [config.workerBaseUrl];
    return await this.verifyWorker(workerBaseUrl, workerClientToken.value ?? '', origins);
  }

  private async verifyWorker(workerBaseUrl: string, workerClientToken: string, trustedBaseUrls: readonly string[]): Promise<CloudflareVerifyResult> {
    const normalized = normalizeWorkerBaseUrl(workerBaseUrl);
    if (!normalized) {
      throw new CloudflareControlPlaneError(
        'cloudflare.workerBaseUrl must be a plain https URL without credentials, query parameters, or fragments.',
        'CLOUDFLARE_WORKER_URL_INVALID',
        400,
      );
    }
    const { baseUrl, origin } = normalized;
    const health = await this.fetchWorker(`${baseUrl}/batch/health`);
    const mayAuthenticate = trustedBaseUrls.some((trusted) => normalizeWorkerBaseUrl(trusted)?.origin === origin);
    const proxy = !workerClientToken
      ? await this.fetchWorker(`${baseUrl}/api/batch/config`)
      : mayAuthenticate
        ? await this.fetchWorker(`${baseUrl}/api/batch/config`, workerClientToken)
        : {
            ok: false,
            status: 0,
            error: `The stored Worker client token was not sent because ${origin} is not the configured cloudflare.workerBaseUrl. Configure that URL first, or pass workerClientToken in the request.`,
          };
    return {
      ok: health.ok && proxy.ok,
      workerHealth: health,
      daemonBatchProxy: proxy,
    };
  }

  async disable(input: CloudflareDisableInput = {}): Promise<CloudflareDisableResult> {
    return this.serialized(() => this.disableNow(input));
  }

  private async disableNow(input: CloudflareDisableInput): Promise<CloudflareDisableResult> {
    const steps: CloudflareProvisionStep[] = [];
    const persist = input.persistConfig !== false;
    const config = this.readConfig();
    const accountId = clean(input.accountId) || config.accountId;
    const workerName = clean(input.workerName) || config.workerName || DEFAULTS.workerName;
    const apiToken = await this.resolveApiToken(input);
    const store = this.provisionedStore();
    const record = store.read();
    const sameAccount = record && record.accountId === accountId ? record : null;

    let remote: 'disabled' | 'not-disabled' = 'disabled';
    let credentialRemoved = false;
    let cronRemoved = false;
    let routeRemoved = false;
    if (apiToken.value && accountId) {
      // A revoked token or a Cloudflare outage must not stop the operator from
      // switching the integration off here, so each remote step is isolated and
      // the local configuration is always written.
      const remoteStep = async (name: string, run: (client: CloudflareApiClient) => Promise<void>): Promise<boolean> => {
        try {
          await run(await this.createClient(apiToken.value!));
          return true;
        } catch (error: unknown) {
          remote = 'not-disabled';
          steps.push({ name, status: 'warning', message: `Could not reach Cloudflare to disable this: ${summarizeError(error)}. The deployed Worker may keep calling the daemon until it is disabled in the Cloudflare dashboard.` });
          return false;
        }
      };
      // Without the daemon credential the Worker cannot call the daemon at all,
      // whatever route or trigger still reaches it.
      let storeUnchecked = false;
      credentialRemoved = await remoteStep('remove-worker-daemon-credential', async (client) => {
        const removed = await deleteWorkerSecret(client, accountId, workerName, WORKER_OPERATOR_TOKEN_SECRET);
        // The Secrets Store copy is found by its name, which is fixed by the
        // Worker name, in the store the record names or else the configured
        // one: the record's list of placed secrets can be incomplete.
        const secretName = this.secretsStoreSecretNames(workerName).operatorToken;
        const storeId = sameAccount?.secretsStore?.storeId || config.secretsStoreId;
        let storeRemoved = 0;
        if (storeId) {
          const storeApi = client.secretsStore?.stores.secrets;
          try {
            if (!storeApi) throw new Error('this Cloudflare client has no Secrets Store API');
            const found: string[] = [];
            for await (const secret of storeApi.list(storeId, { account_id: accountId, search: secretName })) {
              if (secret.name === secretName) found.push(secret.id);
            }
            for (const id of found) await storeApi.delete(storeId, id, { account_id: accountId });
            storeRemoved = found.length;
          } catch (error: unknown) {
            storeUnchecked = true;
            remote = 'not-disabled';
            steps.push({
              name: 'remove-worker-daemon-credential',
              status: 'warning',
              message: `Could not remove the daemon credential ${secretName} from Secrets Store ${storeId}: ${summarizeError(error)}. ${removed === 'deleted' ? 'Its copy on the Worker script was removed, but ' : ''}Worker ${workerName} may still read it from the store and call the daemon; delete ${secretName} in the Cloudflare dashboard (Secrets Store), or disable again.`,
              resourceId: storeId,
            });
            return;
          }
        }
        steps.push({
          name: 'remove-worker-daemon-credential',
          status: 'ok',
          message: removed === 'deleted' || storeRemoved > 0
            ? `Removed the daemon credential from Worker ${workerName}; it can no longer call the daemon.`
            : `Worker ${workerName} held no daemon credential.`,
        });
      });
      if (storeUnchecked) credentialRemoved = false;
      if (input.disableCron !== false) {
        cronRemoved = await remoteStep('disable-cron', (client) => disableWorkerSchedule(client, accountId, workerName, steps));
      }
      if (input.disableWorkerSubdomain !== false) {
        routeRemoved = await remoteStep('disable-worker-subdomain', (client) => disableWorkerSubdomain(client, accountId, workerName, steps));
      }
    } else {
      remote = 'not-disabled';
      steps.push({ name: 'cloudflare-api', status: 'skipped', message: 'No Cloudflare API token/account configured; only local config was disabled. The deployed Worker still holds the daemon credential and may keep calling the daemon until it is disabled in the Cloudflare dashboard.' });
    }

    // The operational token this daemon made stays a live credential until it is revoked,
    // which takes a token allowed to edit API tokens.
    const tokenRecord = this.operationalTokenRecord();
    const madeToken = tokenRecord.read();
    if (madeToken) {
      const bootstrapToken = clean(input.bootstrapToken);
      const label = `operational token ${madeToken.tokenName} (${madeToken.tokenId})`;
      if (!bootstrapToken) {
        steps.push({ name: 'revoke-operational-token', status: 'skipped', message: `The ${label} is still live in Cloudflare. Turn Cloudflare off again with a bootstrap token to revoke it (Devices and network, Cloudflare, Turn off, Bootstrap token), or delete it in the Cloudflare dashboard (My Profile > API Tokens).`, resourceId: madeToken.tokenId });
      } else {
        let outcome: { readonly revoked: boolean; readonly reason?: string | undefined };
        try {
          outcome = await this.revokeOperationalToken(this.requireUserTokens(await this.createClient(bootstrapToken)), madeToken.tokenId);
        } catch (error: unknown) {
          outcome = { revoked: false, reason: summarizeError(error) };
        }
        if (outcome.revoked) {
          tokenRecord.clear();
          steps.push({
            name: 'revoke-operational-token',
            status: 'ok',
            message: outcome.reason
              ? `The ${label} was already gone at Cloudflare (${outcome.reason}); its record here is cleared.`
              : `Revoked the ${label}; it no longer works anywhere.`,
            resourceId: madeToken.tokenId,
          });
        } else {
          steps.push({ name: 'revoke-operational-token', status: 'warning', message: `Could not revoke the ${label}: ${outcome.reason ?? 'unknown reason'}. Delete it in the Cloudflare dashboard (My Profile > API Tokens).`, resourceId: madeToken.tokenId });
        }
      }
    }

    if (this.options.tunnelConnector) {
      await this.options.tunnelConnector.stop();
      steps.push({ name: 'stop-tunnel-connector', status: 'ok', message: 'Stopped the tunnel connector; the daemon hostname no longer reaches this daemon.' });
    }

    this.setConfig('cloudflare.enabled', false, persist);
    this.setConfig('batch.queueBackend', 'local', persist);

    if (persist && sameAccount?.worker && (credentialRemoved || cronRemoved || routeRemoved)) {
      try {
        store.replace({
          ...sameAccount,
          updatedAt: Date.now(),
          worker: {
            ...sameAccount.worker,
            ...(credentialRemoved ? { daemonCredential: 'removed' as const } : {}),
            ...(cronRemoved ? { cron: undefined } : {}),
            ...(routeRemoved ? { workersDevRoute: false } : {}),
          },
        });
      } catch (error: unknown) {
        steps.push({ name: 'record-resources', status: 'warning', message: `Could not record the disabled Worker state: ${summarizeError(error)}.` });
      }
    }
    // Disable stops the Worker reaching the daemon; it deletes nothing. Say what is left.
    for (const resource of describeDeployedResources(sameAccount)) {
      steps.push({ name: 'still-deployed', status: 'skipped', message: `${resource.message} is still deployed in Cloudflare account ${accountId}. Delete it in the Cloudflare dashboard if it is no longer wanted.`, resourceId: resource.id });
    }
    return { ok: true, steps, remote };
  }

  private readConfig(): CloudflareControlPlaneConfig {
    return readCloudflareConfig(this.options.configManager);
  }

  private _tokenResolverCtx(): TokenResolverContext {
    return {
      secretsManager: this.options.secretsManager,
      authToken: this.options.authToken,
      readConfig: () => this.readConfig(),
    };
  }

  private resolveAccountId(inputAccountId: string | undefined): string {
    return _resolveAccountId(this._tokenResolverCtx(), inputAccountId);
  }

  private resolveWorkerName(inputWorkerName: string | undefined): string {
    return _resolveWorkerName(this._tokenResolverCtx(), inputWorkerName, DEFAULTS.workerName);
  }

  /** The words for a secret store this computer could not read while looking for `what`, or null when it was read. */
  private async storeUnreadable(what: string): Promise<string | null> {
    return unreadableSecretStore(this.options.secretsManager as unknown as StoredSecretReader | undefined, 'CLOUDFLARE_API_TOKEN', what);
  }

  /** Refuses with CLOUDFLARE_CREDENTIALS_UNREADABLE (412) when a token read as absent because the store could not be read. */
  private async refuseUnreadableStore(what: string): Promise<void> {
    const words = await this.storeUnreadable(what);
    if (words) throw new CloudflareControlPlaneError(words, 'CLOUDFLARE_CREDENTIALS_UNREADABLE', 412);
  }

  private async resolveApiToken(input: CloudflareValidateInput): Promise<CloudflareResolvedSecret> {
    return _resolveApiToken(this._tokenResolverCtx(), input);
  }

  private async resolveOperatorToken(input: Pick<CloudflareProvisionInput, 'operatorToken' | 'operatorTokenRef'>): Promise<CloudflareResolvedSecret> {
    return _resolveOperatorToken(this._tokenResolverCtx(), input);
  }

  private async resolveWorkerClientToken(input: Pick<CloudflareProvisionInput, 'workerClientToken' | 'workerClientTokenRef'>): Promise<CloudflareResolvedSecret> {
    return _resolveWorkerClientToken(this._tokenResolverCtx(), input);
  }

  private async resolveSecretRef(ref: string): Promise<CloudflareResolvedSecret> {
    return _resolveSecretRef(this._tokenResolverCtx(), ref);
  }

  private async storeSecret(key: string, value: string): Promise<void> {
    if (!this.options.secretsManager?.set) {
      throw new CloudflareControlPlaneError('SecretsManager is required to store Cloudflare tokens.', 'SECRETS_MANAGER_REQUIRED', 500);
    }
    // Daemon tier. Every Cloudflare credential this stores exists so the DAEMON
    // is reachable, it provisions the tunnel, runs it, and authenticates to its
    // own edge worker with these. Filed at user scope they were readable only by
    // whichever client wrote them, and the onboarding wizard filed the same
    // `CLOUDFLARE_API_TOKEN` at project scope, so which copy the daemon found
    // depended on its working directory. See config/credential-scope-registry.ts.
    await this.options.secretsManager.set(key, value, { scope: 'daemon', medium: 'secure' });
  }

  private operationalTokenRecord(): CloudflareOperationalTokenRecordStore {
    const configManager = this.options.configManager;
    return openOperationalTokenRecord(typeof configManager.getControlPlaneConfigDir === 'function' ? configManager.getControlPlaneConfigDir() : undefined);
  }

  /** Revoke one API token this daemon made; a failure is reported, never thrown, since the caller's own work succeeded. */
  private async revokeOperationalToken(
    tokenApi: NonNullable<CloudflareApiClient['user']>['tokens'],
    tokenId: string,
  ): Promise<{ readonly tokenId: string; readonly revoked: boolean; readonly reason?: string | undefined }> {
    if (!tokenApi.delete) return { tokenId, revoked: false, reason: 'this Cloudflare client cannot delete API tokens' };
    try {
      await tokenApi.delete(tokenId);
      return { tokenId, revoked: true };
    } catch (error: unknown) {
      // A token Cloudflare no longer has is as revoked as it gets; a record kept for it would warn on every disable.
      const status = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'status')?.value : undefined;
      if (status === 404) return { tokenId, revoked: true, reason: 'Cloudflare has no token with that id' };
      return { tokenId, revoked: false, reason: summarizeError(error) };
    }
  }

  /**
   * Whether the token the daemon made still works at Cloudflare: not deleted
   * in the dashboard, not disabled, not past its expiry. A client that cannot
   * read tokens keeps the stored one. A read that fails for any other reason
   * is refused rather than guessed: reusing a dead token reports success for a
   * credential that does not work, and a new one is another live credential.
   */
  private async operationalTokenIsLive(tokenApi: NonNullable<CloudflareApiClient['user']>['tokens'], tokenId: string): Promise<boolean> {
    if (!tokenApi.get) return true;
    let token: CloudflareTokenCreateResponseLike;
    try {
      token = await tokenApi.get(tokenId);
    } catch (error: unknown) {
      const status = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'status')?.value : undefined;
      if (status === 404) return false;
      throw new CloudflareControlPlaneError(
        `Could not check at Cloudflare whether the operational token ${tokenId} made earlier still works: ${summarizeError(error)}. Nothing was created. Retry, or ask for a new token (reuse: false; in Devices and network, Cloudflare, Create the token, If one is held: Make a fresh one).`,
        'CLOUDFLARE_TOKEN_CHECK_FAILED',
        502,
        { cause: error },
      );
    }
    if (token.status !== undefined && token.status !== 'active') return false;
    const expiresAt = token.expires_on ? Date.parse(token.expires_on) : Number.NaN;
    return !(Number.isFinite(expiresAt) && expiresAt <= Date.now());
  }

  private requireUserTokens(client: CloudflareApiClient): NonNullable<CloudflareApiClient['user']>['tokens'] {
    if (!client.user?.tokens) {
      throw new CloudflareControlPlaneError('The Cloudflare client does not expose user token creation APIs.', 'CLOUDFLARE_TOKEN_API_UNAVAILABLE', 500);
    }
    return client.user.tokens;
  }

  private createProvisioningContext(): CloudflareProvisioningContext {
    return {
      readConfig: () => this.readConfig(),
      setConfig: (key, value, persist) => this.setConfig(key, value, persist),
      storeSecret: async (key, value) => await this.storeSecret(key, value),
    };
  }

  private async fetchWorker(url: string, bearerToken?: string): Promise<{ readonly ok: boolean; readonly status: number; readonly error?: string }> {
    try {
      const signal = AbortSignal.timeout(WORKER_FETCH_TIMEOUT_MS);
      const destination = await checkDestination(url, 'artifact-fetch', { signal });
      const headers = new Headers();
      if (bearerToken) headers.set('Authorization', `Bearer ${bearerToken}`);
      // Bounded, SSRF-checked, and no redirects: the Worker URL can come from a
      // request, and an internal, hung, or redirecting host must neither be
      // reached nor receive the bearer header at a different address.
      const init: RequestInit = { headers, redirect: 'manual', signal };
      const response = this.hasCustomFetch
        ? await this.fetchImpl(destination.url.href, init)
        : await pinnedFetch(destination.url.href, init, destination.addresses);
      if (response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: true, status: response.status };
      }
      return { ok: false, status: response.status, error: await safeResponseText(response) };
    } catch (error: unknown) {
      return { ok: false, status: 0, error: summarizeError(error) };
    }
  }

  private generateToken(): string {
    const id = this.options.randomUUID?.() ?? globalThis.crypto?.randomUUID?.() ?? randomUUID();
    return `gv-cf-${id.replace(/[^a-zA-Z0-9]/g, '')}`;
  }

  private setConfig(key: ConfigKey, value: unknown, persist: boolean): void {
    if (!persist) return;
    const set = this.options.configManager.set as unknown as (configKey: ConfigKey, configValue: unknown) => void;
    set.call(this.options.configManager, key, value);
  }
}

/** What a token create keeps in the operation log until it is settled: enough to find its token again. */
interface CloudflareTokenOperation {
  readonly accountId: string;
  readonly signature: string;
  readonly tokenName: string;
}
