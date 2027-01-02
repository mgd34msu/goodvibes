import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { DnsLookupFn } from '@goodvibes/sandbox';
import { CloudflareApiClient } from './client.ts';
import { type CloudflareDnsRecordInput, DNS_RECORD_TYPES, dnsContentKey, dnsRecordBody } from './dns-content.ts';
import { assertValidDnsRecordName, cleanString, normalizeHostname, shownHostname } from './hostnames.ts';
import { makeOnce, onlyNew } from './idempotent-create.ts';
import { CloudflareControlPlaneManager, type CloudflareManagerOptions } from './manager.ts';
import { WORKERS_READ } from './token-resolvers.ts';
import {
  CloudflareControlPlaneError,
  cloudflareIsOver,
  type CloudflareAccessPolicyChanges,
  type CloudflareAccessPolicyInput,
  type CloudflareDnsRecord,
  type CloudflareFetchLike,
  type CloudflareSecretStorePort,
  type CloudflareTunnelConfig,
  type CloudflareTunnelIngressRule,
  type CloudflareTunnelRecord,
  type CloudflareValidateInput,
  type CloudflareWorkerRecord,
} from './types.ts';
import type { CloudflareTunnelConnectorOptions } from './tunnel-connector.ts';

export * from './constants.ts';
export * from './types.ts';
export * from './hostnames.ts';
export * from './token-resolvers.ts';
export * from './operational-token-record.ts';
export * from './client.ts';
export * from './access-client.ts';
export * from './discovery.ts';
export * from './provisioned.ts';
export * from './resources.ts';
export * from './tunnel-connector.ts';
export * from './manager.ts';

export interface CloudflareServiceOptions {
  readonly db?: Database | undefined;
  readonly secretStore?: CloudflareSecretStorePort | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly baseUrl?: string | undefined;
  readonly allowEnvFallback?: boolean | undefined;
  readonly connectorOptions?: CloudflareTunnelConnectorOptions | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  /** Where GoodVibes is reached on its computer. */
  readonly getLocalUrl?: (() => string) | undefined;
  readonly nowFn?: (() => number) | undefined;
}

/**
 * Primary Cloudflare service surface exposing the full control plane: pinned Cloudflare API v4 client,
 * Access JWT verifier, Access apps/policies manager, operational token vault lifecycle, tunnel provisioning,
 * and contained `cloudflared` connector.
 */
export class CloudflareService {
  readonly manager: CloudflareControlPlaneManager;

  constructor(
    private readonly fetchImpl: CloudflareFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    options?: CloudflareServiceOptions,
  ) {
    const managerOpts: CloudflareManagerOptions = {
      fetchImpl: this.fetchImpl,
      env: this.env,
      baseUrl: options?.baseUrl ?? (this.env['CLOUDFLARE_API_BASE']?.trim() || undefined),
      db: options?.db,
      secretStore: options?.secretStore,
      dnsLookupFn: options?.dnsLookupFn,
      allowEnvFallback: options?.allowEnvFallback,
      connectorOptions: options?.connectorOptions,
      getExtraSecrets: options?.getExtraSecrets,
      getLocalUrl: options?.getLocalUrl,
      nowFn: options?.nowFn,
    };
    this.manager = new CloudflareControlPlaneManager(managerOpts);
  }

  async getApiClient(input?: CloudflareValidateInput): Promise<CloudflareApiClient> {
    const { client } = await this.manager.createClient(input);
    return client;
  }

  /** Cloudflare keeps the deleted ones, and lists them too unless it is told not to. */
  async listTunnels(accountId: string): Promise<CloudflareTunnelRecord[]> {
    const client = await this.getApiClient({ accountId });
    return client.listTunnels(accountId, { isDeleted: false });
  }

  async createTunnel(input: { readonly accountId: string; readonly name: string }): Promise<CloudflareTunnelRecord> {
    const client = await this.getApiClient({ accountId: input.accountId });
    const name = cleanString(input.name);
    const list = (): Promise<CloudflareTunnelRecord[]> => client.listTunnels(input.accountId, { name, isDeleted: false });
    const before = await list();
    return makeOnce({ what: `tunnel ${name}`, make: () => client.createTunnel(input), find: async () => onlyNew(await list(), before, name) });
  }

  async deleteTunnel(accountId: string, tunnelId: string): Promise<void> {
    const client = await this.getApiClient({ accountId });
    await client.deleteTunnel(accountId, tunnelId);
  }

  async getTunnelConfiguration(accountId: string, tunnelId: string): Promise<CloudflareTunnelConfig> {
    const client = await this.getApiClient({ accountId });
    return client.getTunnelConfiguration(accountId, tunnelId);
  }

  async updateTunnelConfiguration(
    accountId: string,
    tunnelId: string,
    config: CloudflareTunnelConfig,
  ): Promise<CloudflareTunnelConfig> {
    const client = await this.getApiClient({ accountId });
    const current = await client.readTunnelConfiguration(accountId, tunnelId);
    return client.updateTunnelConfiguration(accountId, tunnelId, { ...current, ...config }, current.ingress);
  }

  async setTunnelIngressRule(
    accountId: string,
    tunnelId: string,
    rule: CloudflareTunnelIngressRule & { readonly hostname: string },
  ): Promise<CloudflareTunnelConfig> {
    const client = await this.getApiClient({ accountId });
    return client.setTunnelIngressRule(accountId, tunnelId, rule);
  }

  async removeTunnelIngressRule(
    accountId: string,
    tunnelId: string,
    rule: { readonly hostname: string; readonly path?: string | undefined },
  ): Promise<CloudflareTunnelConfig> {
    const client = await this.getApiClient({ accountId });
    return client.removeTunnelIngressRule(accountId, tunnelId, rule);
  }

  async listDnsRecords(zoneId: string): Promise<CloudflareDnsRecord[]> {
    const client = await this.getApiClient();
    return client.listDnsRecords(zoneId);
  }

  /**
   * Changes the record `recordId`. Without one it adds a record beside the others of its name. One that says the same
   * already gets what else was given, and as a name can have only one CNAME, that one is changed.
   */
  async upsertDnsRecord(
    input: CloudflareDnsRecordInput & { readonly zoneId: string; readonly recordId?: string | undefined },
  ): Promise<CloudflareDnsRecord> {
    const client = await this.getApiClient();
    const { zoneId, recordId, ...given } = input;
    const record = { ...given, name: assertValidDnsRecordName(input.name) };
    dnsRecordBody(record); // Refuses what can't be sent before anything is asked.
    if (recordId !== undefined) {
      // One of a type that can't be written here would become another record.
      const { type } = await client.getDnsRecord(zoneId, recordId);
      if (type && !DNS_RECORD_TYPES.some((known) => known === type.toUpperCase())) {
        throw new CloudflareControlPlaneError(`Records of the type ${type} can't be changed here, only deleted`, 'CLOUDFLARE_DNS_TYPE_NOT_WRITABLE', 400);
      }
      return client.updateDnsRecord(zoneId, recordId, record);
    }
    const key = dnsContentKey(input.type, input.content);
    const find = async (): Promise<CloudflareDnsRecord | undefined> =>
      (await client.listDnsRecords(zoneId, { type: input.type, name: record.name })).find((r) =>
        r.type.toUpperCase() === input.type
        && normalizeHostname(r.name) === record.name
        && (input.type === 'CNAME' || dnsContentKey(input.type, r.content) === key));
    const same = await find();
    if (same) return client.updateDnsRecord(zoneId, same.id, record);
    return makeOnce({ what: `DNS record ${shownHostname(record.name)}`, make: () => client.createDnsRecord({ ...record, zoneId }), find });
  }

  async deleteDnsRecord(zoneId: string, recordId: string): Promise<void> {
    // A name for previews is more than its record.
    if (await this.manager.removePreviewName(recordId)) return;
    const client = await this.getApiClient();
    await client.deleteDnsRecord(zoneId, recordId);
  }

  async listWorkers(accountId: string): Promise<CloudflareWorkerRecord[]> {
    const client = await this.getApiClient({ accountId });
    return client.listWorkers(accountId).catch(async (err: unknown) => {
      const isRefused = err instanceof CloudflareControlPlaneError && (err.status === 401 || err.status === 403);
      const isOnlyForThis = isRefused && await client.verifyToken().then(({ status }) => status === 'active', () => false);
      if (!isOnlyForThis) throw err;
      throw new CloudflareControlPlaneError(
        `GoodVibes' key for Cloudflare may not list them. Make a new one under Key for Cloudflare: the token you enter there needs the right "${WORKERS_READ}".`,
        'CLOUDFLARE_RIGHT_MISSING',
        403,
      );
    });
  }

  async dispose(): Promise<void> {
    await this.manager.dispose();
  }
}

// ---------------------------------------------------------------------------
// Strict Zod Schemas for RPC Surface
// ---------------------------------------------------------------------------

const ComponentsSchema = z
  .object({
    workers: z.boolean().optional(),
    queues: z.boolean().optional(),
    zeroTrustTunnel: z.boolean().optional(),
    zeroTrustAccess: z.boolean().optional(),
    dns: z.boolean().optional(),
    kv: z.boolean().optional(),
    durableObjects: z.boolean().optional(),
    secretsStore: z.boolean().optional(),
    r2: z.boolean().optional(),
  })
  .strict()
  .optional();

const AccessPolicyRuleSchema = z
  .object({
    email: z.object({ email: z.string().min(3) }).strict().optional(),
    email_domain: z.object({ domain: z.string().min(3) }).strict().optional(),
    service_token: z.object({ token_id: z.string().min(1) }).strict().optional(),
    any_valid_service_token: z.object({}).strict().optional(),
    everyone: z.object({}).strict().optional(),
  })
  .strict();

const AccessPolicyInputSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    decision: z.enum(['allow', 'deny', 'non_identity', 'bypass']),
    precedence: z.number().int().min(1).optional(),
    include: z.array(AccessPolicyRuleSchema).min(1),
    exclude: z.array(AccessPolicyRuleSchema).optional(),
    require: z.array(AccessPolicyRuleSchema).optional(),
    sessionDuration: z.string().min(1).optional(),
  })
  .strict();

const TunnelIngressRuleSchema = z
  .object({
    hostname: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
    service: z.string().min(1),
    originRequest: z.record(z.string(), z.unknown()).optional(),
  })
  // Cloudflare knows more settings than these; they go through as they are.
  .passthrough();

export interface CloudflareModuleOptions {
  readonly service?: CloudflareService | undefined;
  readonly managerOptions?: CloudflareManagerOptions | undefined;
}

/**
 * Strictly lazy `defineModule(...)` factory for `@goodvibes/mod-cloudflare`:
 * - Creates ZERO SQLite tables, timers, sockets, or subprocesses while disabled
 * - Classifies all status/token/provisioning/access/connector/mutating RPCs as `riskClass: 'admin'`
 * - Clean `async dispose()` tears down any running `cloudflared` connector and clears caches
 */
export function createCloudflareModule(
  serviceOrUndefined?: CloudflareService,
  options?: CloudflareModuleOptions,
): GoodVibesModule {
  let activeService: CloudflareService | null = serviceOrUndefined ?? options?.service ?? null;
  let pendingDispose: Promise<void> | null = null;
  let disposed = false;

  const getService = (): CloudflareService => {
    if (disposed) throw cloudflareIsOver();
    if (!activeService) {
      const mOpts = options?.managerOptions;
      activeService = new CloudflareService(mOpts?.fetchImpl ?? fetch, mOpts?.env ?? process.env, {
        db: mOpts?.db,
        secretStore: mOpts?.secretStore,
        dnsLookupFn: mOpts?.dnsLookupFn,
        baseUrl: mOpts?.baseUrl,
        allowEnvFallback: mOpts?.allowEnvFallback,
        connectorOptions: mOpts?.connectorOptions,
        getExtraSecrets: mOpts?.getExtraSecrets,
        nowFn: mOpts?.nowFn,
      });
    }
    return activeService;
  };

  return defineModule({
    manifest: {
      id: 'mod-cloudflare',
      name: 'Cloudflare',
      version: '4.7.2',
      kind: 'tool-pack',
      description: 'Manage Cloudflare Tunnels, Zero Trust Access (with cryptographic JWT verification), DNS, operational tokens, and contained cloudflared connectors via Cloudflare API v4',
      capabilities: [
        'cloudflare.status',
        'cloudflare.token.requirements.get',
        'cloudflare.token.create',
        'cloudflare.credentials.verify',
        'cloudflare.resources.list',
        'cloudflare.provision',
        'cloudflare.disable',
        'cloudflare.worker.verify',
        'cloudflare.tunnels.list',
        'cloudflare.tunnels.create',
        'cloudflare.tunnels.delete',
        'cloudflare.tunnels.config.get',
        'cloudflare.tunnels.config.update',
        'cloudflare.dns.list',
        'cloudflare.dns.upsert',
        'cloudflare.dns.delete',
        'cloudflare.workers.list',
        'cloudflare.access.apps.list',
        'cloudflare.access.apps.create',
        'cloudflare.access.apps.update',
        'cloudflare.access.apps.delete',
        'cloudflare.access.policies.list',
        'cloudflare.access.policies.create',
        'cloudflare.access.policies.update',
        'cloudflare.access.policies.delete',
        'cloudflare.access.jwt.verify',
        'cloudflare.connector.status',
        'cloudflare.connector.start',
        'cloudflare.connector.stop',
      ],
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables(['mod_cloudflare_state', 'mod_cloudflare_tunnels']);
      disposed = false;
      // Control-plane status, token & provisioning RPCs (all `riskClass: 'admin'`)
      ctx.registerRpc({
        method: 'cloudflare.status',
        riskClass: 'admin',
        description: 'Inspect Cloudflare control-plane readiness, deployed resources, credential tier, and tunnel connector status',
        inputSchema: z.object({}).strict(),
        handler: async () => getService().manager.status(),
      });

      ctx.registerRpc({
        method: 'cloudflare.token.requirements.get',
        riskClass: 'admin',
        description: 'Compute required narrow-scoped Cloudflare API token permissions for selected components',
        inputSchema: z
          .object({
            components: ComponentsSchema,
            includeBootstrap: z.boolean().optional(),
          })
          .strict(),
        handler: async (p) => getService().manager.getTokenRequirements(p),
      });

      ctx.registerRpc({
        method: 'cloudflare.token.create',
        riskClass: 'admin',
        description: 'Mint or reuse a narrow-scoped Cloudflare operational token stored exclusively in the vault',
        inputSchema: z
          .object({
            accountId: z.string().min(1).optional(),
            zoneId: z.string().min(1).optional(),
            zoneName: z.string().min(1).optional(),
            bootstrapToken: z.string().min(1).optional(),
            tokenName: z.string().min(1).max(120).optional(),
            expiresOn: z.string().min(1).optional(),
            components: ComponentsSchema,
            persistConfig: z.boolean().optional(),
            storeApiToken: z.boolean().optional(),
            returnGeneratedToken: z.boolean().optional(),
            reuse: z.boolean().optional(),
          })
          .strict(),
        handler: async (p) => getService().manager.createOperationalToken(p),
      });

      ctx.registerRpc({
        method: 'cloudflare.credentials.verify',
        riskClass: 'admin',
        description: 'Verify Cloudflare API token status and resolve target account',
        inputSchema: z
          .object({
            accountId: z.string().min(1).optional(),
            apiToken: z.string().min(1).optional(),
            apiTokenRef: z.string().min(1).optional(),
          })
          .strict(),
        handler: async (p) => getService().manager.validate(p),
      });

      ctx.registerRpc({
        method: 'cloudflare.resources.list',
        riskClass: 'admin',
        description: 'Discover Cloudflare accounts, zones, tunnels, DNS records, Access apps, workers, queues, KV, and R2 buckets',
        inputSchema: z
          .object({
            accountId: z.string().min(1).optional(),
            apiToken: z.string().min(1).optional(),
            apiTokenRef: z.string().min(1).optional(),
            zoneId: z.string().min(1).optional(),
            zoneName: z.string().min(1).optional(),
            components: ComponentsSchema,
            includeResources: z.boolean().optional(),
          })
          .strict(),
        handler: async (p) => getService().manager.discover(p),
      });

      ctx.registerRpc({
        method: 'cloudflare.provision',
        riskClass: 'admin',
        description: 'Provision Cloudflare Tunnel, ingress rules, DNS CNAME, Zero Trust Access app/policies, and optional connector startup',
        inputSchema: z
          .object({
            accountId: z.string().min(1).optional(),
            apiToken: z.string().min(1).optional(),
            apiTokenRef: z.string().min(1).optional(),
            components: ComponentsSchema,
            zoneId: z.string().min(1).optional(),
            zoneName: z.string().min(1).optional(),
            tunnelName: z.string().min(1).max(100).optional(),
            tunnelId: z.string().min(1).optional(),
            tunnelServiceUrl: z.string().min(1).optional(),
            tunnelTokenRef: z.string().min(1).optional(),
            daemonHostname: z.string().min(1).optional(),
            workerName: z.string().min(1).max(63).optional(),
            workerHostname: z.string().min(1).optional(),
            accessAppId: z.string().min(1).optional(),
            accessTeamDomain: z.string().min(1).optional(),
            accessServiceTokenId: z.string().min(1).optional(),
            accessServiceTokenRef: z.string().min(1).optional(),
            accessAllowedEmails: z.array(z.string().min(3)).optional(),
            accessAllowedDomains: z.array(z.string().min(3)).optional(),
            accessPolicies: z.array(AccessPolicyInputSchema).optional(),
            queueName: z.string().min(1).max(63).optional(),
            deadLetterQueueName: z.string().min(1).max(63).optional(),
            kvNamespaceName: z.string().min(1).max(128).optional(),
            kvNamespaceId: z.string().min(1).optional(),
            r2BucketName: z.string().min(1).max(63).optional(),
            secretsStoreName: z.string().min(1).max(128).optional(),
            secretsStoreId: z.string().min(1).optional(),
            startConnector: z.boolean().optional(),
            persistConfig: z.boolean().optional(),
            returnGeneratedSecrets: z.boolean().optional(),
            rollbackOnFailure: z.boolean().optional(),
          })
          .strict(),
        handler: async (p) => getService().manager.provision(p),
      });

      ctx.registerRpc({
        method: 'cloudflare.disable',
        riskClass: 'admin',
        description: 'Stop cloudflared connector and optionally tear down DNS, Access, Tunnel, operational token, and vault secrets',
        inputSchema: z
          .object({
            accountId: z.string().min(1).optional(),
            apiToken: z.string().min(1).optional(),
            apiTokenRef: z.string().min(1).optional(),
            deleteTunnel: z.boolean().optional(),
            deleteDns: z.boolean().optional(),
            deleteAccess: z.boolean().optional(),
            deleteQueues: z.boolean().optional(),
            deleteKv: z.boolean().optional(),
            deleteR2: z.boolean().optional(),
            deleteSecretsStore: z.boolean().optional(),
            revokeOperationalToken: z.boolean().optional(),
            bootstrapToken: z.string().min(1).optional(),
            clearVaultSecrets: z.boolean().optional(),
            disableWorkerSubdomain: z.boolean().optional(),
            disableCron: z.boolean().optional(),
            workerName: z.string().min(1).optional(),
            persistConfig: z.boolean().optional(),
          })
          .strict(),
        handler: async (p) => getService().manager.disable(p),
      });

      ctx.registerRpc({
        method: 'cloudflare.worker.verify',
        riskClass: 'admin',
        description: 'Verify Cloudflare tunnel connector health and optional Access JWT assertion',
        inputSchema: z
          .object({
            workerBaseUrl: z.string().min(1).optional(),
            workerClientToken: z.string().min(1).optional(),
            accessJwt: z.string().min(1).optional(),
            accessTeamDomain: z.string().min(1).optional(),
            accessAud: z.string().min(1).optional(),
          })
          .strict(),
        handler: async (p) => getService().manager.verify(p),
      });

      // Tunnels & ingress RPCs
      ctx.registerRpc({
        method: 'cloudflare.tunnels.list',
        riskClass: 'admin',
        description: 'List Cloudflare Tunnels in an account',
        inputSchema: z.object({ accountId: z.string().min(1) }).strict(),
        handler: async (p) => ({ tunnels: await getService().listTunnels(p.accountId) }),
      });

      ctx.registerRpc({
        method: 'cloudflare.tunnels.create',
        riskClass: 'admin',
        description: 'Create a Cloudflare Tunnel',
        inputSchema: z.object({ accountId: z.string().min(1), name: z.string().trim().min(1).max(100) }).strict(),
        handler: async (p) => getService().createTunnel(p),
      });

      ctx.registerRpc({
        method: 'cloudflare.tunnels.delete',
        riskClass: 'admin',
        description: 'Delete a Cloudflare Tunnel',
        inputSchema: z.object({ accountId: z.string().min(1), tunnelId: z.string().min(1) }).strict(),
        handler: async (p) => {
          await getService().deleteTunnel(p.accountId, p.tunnelId);
          return { ok: true };
        },
      });

      ctx.registerRpc({
        method: 'cloudflare.tunnels.config.get',
        riskClass: 'admin',
        description: 'Read Cloudflare Tunnel remote ingress configuration',
        inputSchema: z.object({ accountId: z.string().min(1), tunnelId: z.string().min(1) }).strict(),
        handler: async (p) => getService().getTunnelConfiguration(p.accountId, p.tunnelId),
      });

      ctx.registerRpc({
        method: 'cloudflare.tunnels.config.update',
        riskClass: 'admin',
        description: 'Point one hostname of a Cloudflare Tunnel at a service (rule), take one out (remove), or replace its whole list of ingress rules (ingress)',
        inputSchema: z
          .object({
            accountId: z.string().min(1),
            tunnelId: z.string().min(1),
            rule: TunnelIngressRuleSchema.extend({ hostname: z.string().min(1) }).optional(),
            remove: z.object({ hostname: z.string().min(1), path: z.string().min(1).optional() }).strict().optional(),
            ingress: z.array(TunnelIngressRuleSchema).min(1).optional(),
            warpRouting: z.object({ enabled: z.boolean() }).strict().optional(),
          })
          .strict()
          .refine((p) => [p.rule, p.remove, p.ingress].filter((given) => given !== undefined).length === 1, 'Give one of rule, remove and ingress')
          .refine((p) => p.ingress !== undefined || p.warpRouting === undefined, 'warpRouting goes with ingress'),
        handler: async (p) => {
          if (p.rule) return getService().setTunnelIngressRule(p.accountId, p.tunnelId, p.rule);
          if (p.remove) return getService().removeTunnelIngressRule(p.accountId, p.tunnelId, p.remove);
          return getService().updateTunnelConfiguration(p.accountId, p.tunnelId, {
            ingress: p.ingress ?? [],
            ...(p.warpRouting ? { warpRouting: p.warpRouting } : {}),
          });
        },
      });

      // DNS & Workers RPCs
      ctx.registerRpc({
        method: 'cloudflare.dns.list',
        riskClass: 'admin',
        description: 'List DNS records in a Cloudflare zone',
        inputSchema: z.object({ zoneId: z.string().min(1) }).strict(),
        handler: async (p) => ({ records: await getService().listDnsRecords(p.zoneId) }),
      });

      ctx.registerRpc({
        method: 'cloudflare.dns.upsert',
        riskClass: 'admin',
        description: 'Change the DNS record recordId, or without one: add a record beside the others of its name (upsert; a name has only one CNAME, which is changed). content is written as in a zone file, for example "10 mail.example.com" for MX, "10 5 5060 sip.example.com" for SRV, 0 issue "letsencrypt.org" for CAA',
        inputSchema: z
          .object({
            zoneId: z.string().min(1),
            recordId: z.string().min(1).optional(),
            type: z.enum(DNS_RECORD_TYPES),
            name: z.string().min(1),
            content: z.string().min(1),
            proxied: z.boolean().optional(),
            ttl: z.number().int().min(1).optional(),
            comment: z.string().max(500).optional(),
          })
          .strict(),
        handler: async (p) => getService().upsertDnsRecord(p),
      });

      ctx.registerRpc({
        method: 'cloudflare.dns.delete',
        riskClass: 'admin',
        description: 'Delete a DNS record in a Cloudflare zone',
        inputSchema: z.object({ zoneId: z.string().min(1), recordId: z.string().min(1) }).strict(),
        handler: async (p) => {
          await getService().deleteDnsRecord(p.zoneId, p.recordId);
          return { ok: true };
        },
      });

      ctx.registerRpc({
        method: 'cloudflare.workers.list',
        riskClass: 'admin',
        description: 'List Workers scripts in an account',
        inputSchema: z.object({ accountId: z.string().min(1) }).strict(),
        handler: async (p) => ({ workers: await getService().listWorkers(p.accountId) }),
      });

      // Cloudflare Access Apps, Policies & Cryptographic JWT Verification RPCs (all `riskClass: 'admin'`)
      ctx.registerRpc({
        method: 'cloudflare.access.apps.list',
        riskClass: 'admin',
        description: 'List Cloudflare Access applications in an account',
        inputSchema: z.object({ accountId: z.string().min(1), domain: z.string().min(1).optional() }).strict(),
        handler: async (p) => {
          const mgr = await getService().manager.createAccessManager({ accountId: p.accountId });
          return { apps: await mgr.listApps(p.accountId, p.domain) };
        },
      });

      ctx.registerRpc({
        method: 'cloudflare.access.apps.create',
        riskClass: 'admin',
        description: 'Create a Cloudflare Access application and optional policies',
        inputSchema: z
          .object({
            accountId: z.string().min(1),
            name: z.string().trim().min(1).max(128),
            domain: z.string().min(1),
            type: z.enum(['self_hosted', 'saas', 'ssh', 'vnc', 'app_launcher']).optional(),
            sessionDuration: z.string().min(1).optional(),
            policies: z.array(AccessPolicyInputSchema).optional(),
          })
          .strict(),
        handler: async (p) => {
          const mgr = await getService().manager.createAccessManager({ accountId: p.accountId });
          return mgr.createApp(p.accountId, {
            name: p.name,
            domain: p.domain,
            type: p.type,
            sessionDuration: p.sessionDuration,
            policies: p.policies as readonly CloudflareAccessPolicyInput[] | undefined,
          });
        },
      });

      ctx.registerRpc({
        method: 'cloudflare.access.apps.update',
        riskClass: 'admin',
        description: 'Change the given settings of a Cloudflare Access application and leave the others as they are',
        inputSchema: z
          .object({
            accountId: z.string().min(1),
            appId: z.string().min(1),
            name: z.string().trim().min(1).max(128).optional(),
            domain: z.string().min(1).optional(),
            type: z.enum(['self_hosted', 'saas', 'ssh', 'vnc', 'app_launcher']).optional(),
            sessionDuration: z.string().min(1).optional(),
          })
          .strict(),
        handler: async (p) => {
          const mgr = await getService().manager.createAccessManager({ accountId: p.accountId });
          return mgr.updateApp(p.accountId, p.appId, {
            name: p.name,
            domain: p.domain,
            type: p.type,
            sessionDuration: p.sessionDuration,
          });
        },
      });

      ctx.registerRpc({
        method: 'cloudflare.access.apps.delete',
        riskClass: 'admin',
        description: 'Delete a Cloudflare Access application',
        inputSchema: z.object({ accountId: z.string().min(1), appId: z.string().min(1) }).strict(),
        handler: async (p) => {
          const mgr = await getService().manager.createAccessManager({ accountId: p.accountId });
          await mgr.deleteApp(p.accountId, p.appId);
          return { ok: true };
        },
      });

      ctx.registerRpc({
        method: 'cloudflare.access.policies.list',
        riskClass: 'admin',
        description: 'List Cloudflare Access policies for an application',
        inputSchema: z.object({ accountId: z.string().min(1), appId: z.string().min(1) }).strict(),
        handler: async (p) => {
          const mgr = await getService().manager.createAccessManager({ accountId: p.accountId });
          return { policies: await mgr.listPolicies(p.accountId, p.appId) };
        },
      });

      ctx.registerRpc({
        method: 'cloudflare.access.policies.create',
        riskClass: 'admin',
        description: 'Create a Cloudflare Access policy for an application',
        inputSchema: z
          .object({
            accountId: z.string().min(1),
            appId: z.string().min(1),
            policy: AccessPolicyInputSchema,
          })
          .strict(),
        handler: async (p) => {
          const mgr = await getService().manager.createAccessManager({ accountId: p.accountId });
          return mgr.createPolicy(p.accountId, p.appId, p.policy as CloudflareAccessPolicyInput);
        },
      });

      ctx.registerRpc({
        method: 'cloudflare.access.policies.update',
        riskClass: 'admin',
        description: 'Change the given settings of a Cloudflare Access policy and leave the others as they are. allowedEmails replaces the email addresses and "everyone" in it, its other rules stay',
        inputSchema: z
          .object({
            accountId: z.string().min(1),
            appId: z.string().min(1),
            policyId: z.string().min(1),
            policy: AccessPolicyInputSchema.partial().extend({ allowedEmails: z.array(z.string().trim().min(3)).min(1).optional() }),
          })
          .strict(),
        handler: async (p) => {
          const mgr = await getService().manager.createAccessManager({ accountId: p.accountId });
          return mgr.updatePolicy(p.accountId, p.appId, p.policyId, p.policy as CloudflareAccessPolicyChanges);
        },
      });

      ctx.registerRpc({
        method: 'cloudflare.access.policies.delete',
        riskClass: 'admin',
        description:
          'Delete a Cloudflare Access policy. A reusable one is taken out of the application and deleted unless other applications use it (usedByOtherApps)',
        inputSchema: z.object({ accountId: z.string().min(1), appId: z.string().min(1), policyId: z.string().min(1) }).strict(),
        handler: async (p) => {
          const mgr = await getService().manager.createAccessManager({ accountId: p.accountId });
          return { ok: true, ...(await mgr.deletePolicy(p.accountId, p.appId, p.policyId)) };
        },
      });

      ctx.registerRpc({
        method: 'cloudflare.access.jwt.verify',
        riskClass: 'admin',
        description: 'Cryptographically verify a Cloudflare Access Cf-Access-Jwt-Assertion JWT against team JWKS',
        inputSchema: z
          .object({
            jwt: z.string().min(1),
            teamDomain: z.string().min(1).optional(),
            expectedAud: z.string().min(1).optional(),
            clockSkewSeconds: z.number().int().min(0).max(300).optional(),
          })
          .strict(),
        handler: async (p) =>
          getService().manager.verifyAccessJwt(p.jwt, {
            teamDomain: p.teamDomain,
            expectedAud: p.expectedAud,
            clockSkewSeconds: p.clockSkewSeconds,
          }),
      });

      // Contained `cloudflared` connector lifecycle RPCs (all `riskClass: 'admin'`)
      ctx.registerRpc({
        method: 'cloudflare.connector.status',
        riskClass: 'admin',
        description: 'Read managed cloudflared tunnel connector status',
        inputSchema: z.object({}).strict(),
        handler: async () => getService().manager.connector.status(),
      });

      ctx.registerRpc({
        method: 'cloudflare.connector.start',
        riskClass: 'admin',
        description: 'Start the contained cloudflared tunnel connector using vault tunnel token',
        inputSchema: z
          .object({
            tunnelId: z.string().min(1).optional(),
            token: z.string().min(1).optional(),
          })
          .strict(),
        handler: async (p) => getService().manager.startConnector(p),
      });

      ctx.registerRpc({
        method: 'cloudflare.connector.stop',
        riskClass: 'admin',
        description: 'Gracefully stop the managed cloudflared tunnel connector',
        inputSchema: z.object({}).strict(),
        handler: async () => getService().manager.stopConnector(),
      });

      ctx.registerTool?.({
        name: 'cloudflare_tunnels',
        description: 'List Cloudflare Tunnels in an account.',
        riskClass: 'admin',
        inputSchema: z.object({ accountId: z.string().min(1) }),
        activityLabel: () => 'Listing Cloudflare tunnels',
        execute: async (i) => {
          const p = i as { accountId: string };
          const tunnels = await getService().listTunnels(p.accountId);
          return {
            output: tunnels.map((t) => `- ${t.name} (${t.id}, ${t.status})`).join('\n') || '(no tunnels)',
            detail: `${tunnels.length} tunnels`,
          };
        },
      });
    },
    async dispose() {
      disposed = true;
      const current = activeService;
      activeService = null;
      if (current) {
        const prev = pendingDispose;
        const p = (async () => {
          const results = await Promise.allSettled([
            prev ?? Promise.resolve(),
            current.dispose(),
          ]);
          const firstFailure = results.find(
            (r): r is PromiseRejectedResult => r.status === 'rejected',
          );
          if (firstFailure) {
            throw firstFailure.reason;
          }
        })().finally(() => {
          if (pendingDispose === p) pendingDispose = null;
        });
        pendingDispose = p;
        await p;
      } else if (pendingDispose) {
        await pendingDispose;
      }
    },
  });
}
