import type { Database } from 'bun:sqlite';
import type { DnsLookupFn } from '@goodvibes/sandbox';
import { CloudflareAccessJwtVerifier, CloudflareAccessManager } from './access-client.ts';
import type { CloudflareApiClient } from './client.ts';
import { CLOUDFLARE_API_BASE_URL } from './constants.ts';
import { discoverAccountResources, discoverAccounts } from './discovery.ts';
import { assertValidHostname, cleanString } from './hostnames.ts';
import { disableOperation } from './manager-disable.ts';
import { provisionOperation } from './manager-provision.ts';
import {
  createClientWithSecrets,
  createOperationalTokenOperation,
  type CloudflareManagerRuntimeContext,
} from './manager-token-ops.ts';
import {
  leadToOwnPort,
  startConnectorOperation,
  statusOperation,
  switchOnAgain,
  verifyAccessJwtOperation,
  verifyOperation,
} from './manager-verify.ts';
import { OperationalTokenStore } from './operational-token-record.ts';
import { nameOfThisComputer } from './own-tunnel.ts';
import {
  keptPreviewNames,
  nameInUse,
  preparePreviewName,
  previewNames,
  removePreviewNames,
  untilPreviewNameIsKnown,
  type PreviewNames,
} from './preview-names.ts';
import { CloudflareStateStore } from './provisioned.ts';
import { RequestCutError } from './request.ts';
import { buildTokenRequirements, resolveComponents } from './token-resolvers.ts';
import { CloudflareTunnelConnector, type CloudflareTunnelConnectorOptions } from './tunnel-connector.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareAccessJwtVerifyResult,
  type CloudflareControlPlaneStatus,
  type CloudflareDisableInput,
  type CloudflareDisableResult,
  type CloudflareDiscoverInput,
  type CloudflareDiscoverResult,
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
  /** Where GoodVibes is reached on its computer. */
  readonly getLocalUrl?: (() => string) | undefined;
  /** What its computer is called. Missing: what the system says. */
  readonly computer?: string | undefined;
  readonly nowFn?: (() => number) | undefined;
}

export class CloudflareControlPlaneManager {
  readonly state: CloudflareStateStore;
  readonly operationalTokens: OperationalTokenStore;
  readonly jwtVerifier: CloudflareAccessJwtVerifier;
  readonly connector: CloudflareTunnelConnector;

  private readonly ctx: CloudflareManagerRuntimeContext;
  /** Why the name still leads to a port that GoodVibes had before. */
  private whyElsewhere: string | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly over = new AbortController();

  constructor(options: CloudflareManagerOptions = {}) {
    this.state = new CloudflareStateStore(options.db);
    this.operationalTokens = new OperationalTokenStore(options.db, options.secretStore);
    const fetchImpl = options.fetchImpl ?? fetch;
    const env = options.env ?? process.env;
    const baseUrl = options.baseUrl ?? env['CLOUDFLARE_API_BASE']?.trim() ?? CLOUDFLARE_API_BASE_URL;
    const nowFn = options.nowFn ?? (() => Date.now());
    this.jwtVerifier = new CloudflareAccessJwtVerifier({
      fetchImpl,
      dnsLookupFn: options.dnsLookupFn,
      nowFn,
      stop: this.over.signal,
    });
    this.connector = new CloudflareTunnelConnector({
      baseEnv: env,
      ...options.connectorOptions,
      onConnected: () => {
        void this.enqueueWrite(async () => { this.whyElsewhere = await leadToOwnPort(this.ctx); }).catch(() => {});
      },
    });
    this.ctx = {
      state: this.state,
      operationalTokens: this.operationalTokens,
      jwtVerifier: this.jwtVerifier,
      connector: this.connector,
      hasDb: options.db !== undefined,
      secretStore: options.secretStore,
      fetchImpl,
      dnsLookupFn: options.dnsLookupFn,
      env,
      baseUrl,
      allowEnvFallback: options.allowEnvFallback ?? true,
      getExtraSecrets: options.getExtraSecrets,
      getLocalUrl: options.getLocalUrl,
      computer: options.computer ?? nameOfThisComputer(),
      nowFn,
      isDisposed: () => this.over.signal.aborted,
      stop: this.over.signal,
    };
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Changes something at Cloudflare, one after the other. What it tells about has the names of things instead of their numbers. */
  private change<T extends { readonly steps?: readonly CloudflareProvisionStep[]; readonly warnings?: readonly string[] }>(work: () => Promise<T>): Promise<T> {
    return this.enqueueWrite(async () => {
      try {
        const done = await work();
        const steps = done.steps?.map((step) => (step.message ? { ...step, message: this.state.named(step.message) } : step));
        const warnings = done.warnings?.map((warning) => this.state.named(warning));
        return { ...done, ...(steps ? { steps } : {}), ...(warnings ? { warnings } : {}) };
      } catch (err) {
        if (err instanceof Error) err.message = this.state.named(err.message);
        throw err;
      } finally {
        this.state.keepNames();
      }
    });
  }

  async createClient(
    input?: CloudflareValidateInput,
    extraSecretsProvider?: () => readonly string[],
  ): Promise<{
    readonly client: CloudflareApiClient;
    readonly tier: 'vault' | 'env' | 'inline';
  }> {
    const { client, tier } = await createClientWithSecrets(this.ctx, input, extraSecretsProvider);
    return { client, tier };
  }

  getTokenRequirements(input?: CloudflareTokenRequirementsInput): CloudflareTokenRequirementsResult {
    const components = resolveComponents(input?.components);
    const requirements = buildTokenRequirements(components, Boolean(input?.includeBootstrap));
    return { components, requirements };
  }

  async status(): Promise<CloudflareControlPlaneStatus> {
    const status = await statusOperation(this.ctx);
    return this.whyElsewhere ? { ...status, warnings: [...status.warnings, this.whyElsewhere] } : status;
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
    const found = await discoverAccountResources(client, {
      accountId: input?.accountId,
      configuredAccountId: config.accountId,
      zoneId: input?.zoneId,
      zoneName: input?.zoneName,
      configuredZoneId: config.zoneId,
      configuredZoneName: config.zoneName,
      includeResources: input?.includeResources,
    });
    if (!this.over.signal.aborted) this.state.noteAccounts(found.accounts);
    return found;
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
    return this.change(() => createOperationalTokenOperation(this.ctx, input));
  }

  /**
   * Full idempotent Cloudflare provisioning workflow:
   * Tunnel -> Ingress Config -> Access Service Token + App + Policies -> DNS CNAME (`<tunnelId>.cfargotunnel.com`) -> Connector start.
   * When Zero Trust Access is requested and not applied, DNS publication, connector startup, and integration enablement are withheld.
   * Supports automatic rollback of newly created resources on failure (`rollbackOnFailure !== false`).
   */
  async provision(input: CloudflareProvisionInput): Promise<CloudflareProvisionResult> {
    return this.change(async () => {
      const done = await provisionOperation(this.ctx, input);
      if (input.persistConfig !== false) this.noteOpened(done.connector);
      if (done.ok) this.whyElsewhere = undefined;
      return done;
    });
  }

  /** Clean deprovisioning & teardown: stops connector, optionally removes Access/DNS/Tunnel/Operational Token & vault secrets. */
  async disable(input: CloudflareDisableInput = {}): Promise<CloudflareDisableResult> {
    return this.change(() => disableOperation(this.ctx, input));
  }

  previewNames(): PreviewNames {
    return previewNames(this.ctx);
  }

  nameInUse(): string | undefined {
    return nameInUse(this.ctx);
  }

  /** Has a name for the preview of a dev server lead to a port here, and waits until it can be asked for. */
  async preparePreviewName(input: { readonly port: number; readonly name?: string | undefined }): Promise<{ readonly name: string; readonly isNew: boolean }> {
    const prepared = await this.enqueueWrite(() => preparePreviewName(this.ctx, input));
    await untilPreviewNameIsKnown(prepared);
    return { name: prepared.name, isNew: prepared.isNew };
  }

  /** Takes the name with this record away whole. False when it is no name for a preview. */
  async removePreviewName(recordId: string): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const { accountId = '', tunnel, access } = this.state.readProvisioned() ?? {};
      const names = keptPreviewNames(this.ctx).filter(({ id }) => id === recordId);
      if (names.length === 0) return false;
      const { client } = await this.createClient({ accountId });
      const [stays] = await removePreviewNames(this.ctx, client, { accountId, tunnelId: tunnel?.id ?? '', appId: access?.appId ?? '' }, names);
      if (stays !== undefined) throw new CloudflareControlPlaneError(stays, 'CLOUDFLARE_PREVIEW_NAME_STAYS', 502);
      return true;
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
    return verifyAccessJwtOperation(this.ctx, jwt, options);
  }

  async verify(input: CloudflareVerifyInput = {}): Promise<CloudflareVerifyResult> {
    return verifyOperation(this.ctx, input);
  }

  /** Opens the tunnel, and has it opened again at each start of GoodVibes until it is closed. */
  async startConnector(input?: { readonly tunnelId?: string | undefined; readonly token?: string | undefined }): Promise<CloudflareTunnelConnectorStatus> {
    return this.enqueueWrite(async () => {
      const status = await startConnectorOperation(this.ctx, input);
      // A tunnel or a key that is only given for this once is not saved for the next time.
      if (!cleanString(input?.tunnelId) && !cleanString(input?.token) && this.noteOpened(status)) await switchOnAgain(this.ctx);
      return status;
    });
  }

  async stopConnector(): Promise<CloudflareTunnelConnectorStatus> {
    return this.enqueueWrite(() => {
      this.state.noteTunnel(false);
      return this.connector.stop();
    });
  }

  /** After a failure it is tried again by itself, until it is closed. */
  isTunnelOpen(status: CloudflareTunnelConnectorStatus = this.connector.status()): boolean {
    return ['starting', 'connected', 'failed'].includes(status.state);
  }

  private noteOpened(status: CloudflareTunnelConnectorStatus | undefined): boolean {
    const isOpened = status !== undefined && this.isTunnelOpen(status);
    if (isOpened) this.state.noteTunnel(true);
    return isOpened;
  }

  /** GoodVibes has started: opens the tunnel if it was open before, or if it `isAlways` to be open. */
  async openAtStart(isAlways: boolean): Promise<void> {
    if (isAlways || this.state.isTunnelWanted()) await this.enqueueWrite(() => startConnectorOperation(this.ctx));
  }

  /** Cloudflare is switched off, so the tunnel stays closed when it is switched on again. */
  forgetTunnel(): void {
    this.state.noteTunnel(false);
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
    if (!this.over.signal.aborted) this.over.abort(new RequestCutError());
    await this.connector.stop().catch(() => {});
    await this.enqueueWrite(async () => {
      await this.connector.dispose();
    });
    this.jwtVerifier.clearCache();
  }
}
