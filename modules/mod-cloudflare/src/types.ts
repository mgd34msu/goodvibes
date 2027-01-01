import type { DnsLookupFn } from '@goodvibes/sandbox';

export type CloudflareFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type CloudflareCredentialScope = 'daemon-needed' | 'surface-local';

export interface CloudflareSecretStorePort {
  get(key: string): Promise<string | undefined> | string | undefined;
  set(key: string, value: string, scope?: CloudflareCredentialScope): Promise<void> | void;
  delete?(key: string): Promise<boolean | void> | boolean | void;
  has?(key: string): Promise<boolean> | boolean;
}

export class CloudflareControlPlaneError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status = 400) {
    super(message);
    this.name = 'CloudflareControlPlaneError';
    this.code = code;
    this.status = status;
  }
}

/** Cloudflare was asked for a change and did not say whether it made it. `said` is without what the person is to do now. */
export class CloudflareUnansweredError extends CloudflareControlPlaneError {
  readonly said: string;

  constructor(message: string, said: string) {
    super(message, 'CLOUDFLARE_NO_ANSWER', 502);
    this.name = 'CloudflareUnansweredError';
    this.said = said;
  }
}

/** Nothing is begun any more once this is over, and what had been begun ends with it. */
export const cloudflareIsOver = (): CloudflareControlPlaneError => new CloudflareControlPlaneError(
  'This was not done, because Cloudflare was switched off in GoodVibes in the meantime, or GoodVibes is stopping.',
  'CLOUDFLARE_MANAGER_DISPOSED',
  409,
);

export type CloudflareProvisionStepStatus = 'ok' | 'skipped' | 'warning';

export interface CloudflareProvisionStep {
  readonly name: string;
  readonly status: CloudflareProvisionStepStatus;
  readonly message?: string | undefined;
  readonly resourceId?: string | undefined;
}

export type CloudflareComponent =
  | 'workers'
  | 'queues'
  | 'zeroTrustTunnel'
  | 'zeroTrustAccess'
  | 'dns'
  | 'kv'
  | 'durableObjects'
  | 'secretsStore'
  | 'r2';

export type CloudflareComponentSelection = Partial<Record<CloudflareComponent, boolean | undefined>>;

export type CloudflareCredentialTier = 'vault' | 'env' | 'inline' | 'missing';

export interface CloudflareResolvedSecret {
  readonly value: string | null;
  readonly tier: CloudflareCredentialTier;
  readonly key?: string | undefined;
}

export interface CloudflareControlPlaneConfig {
  readonly enabled: boolean;
  readonly freeTierMode: boolean;
  readonly accountId: string;
  readonly apiTokenRef: string;
  readonly zoneId: string;
  readonly zoneName: string;
  readonly workerName: string;
  readonly workerSubdomain: string;
  readonly workerHostname: string;
  readonly workerBaseUrl: string;
  /** Where the tunnel leads to when that is not where GoodVibes is. */
  readonly daemonBaseUrl: string;
  /** Only missing for an address that 4.7.1 kept, which also kept the one it had proposed itself. */
  readonly isBaseUrlChosen: boolean;
  readonly daemonHostname: string;
  readonly workerTokenRef: string;
  readonly workerClientTokenRef: string;
  readonly workerCron: string;
  readonly queueName: string;
  readonly deadLetterQueueName: string;
  /** Empty until there is a tunnel. */
  readonly tunnelName: string;
  readonly tunnelId: string;
  readonly tunnelTokenRef: string;
  readonly accessAppId: string;
  readonly accessAppAud: string;
  /** The team as it was given by hand. */
  readonly accessTeamDomain: string;
  /** The team as Cloudflare says it itself. */
  readonly accessTeamFound: string;
  readonly accessServiceTokenId: string;
  readonly accessServiceTokenRef: string;
  readonly kvNamespaceName: string;
  readonly kvNamespaceId: string;
  readonly durableObjectNamespaceName: string;
  readonly durableObjectNamespaceId: string;
  readonly r2BucketName: string;
  readonly secretsStoreName: string;
  readonly secretsStoreId: string;
  readonly maxQueueOpsPerDay: number;
}

export interface CloudflareAccountRecord {
  readonly id: string;
  readonly name: string;
  readonly type?: string | undefined;
}

export interface CloudflareZoneRecord {
  readonly id: string;
  readonly name: string;
  readonly status?: string | undefined;
  readonly accountId?: string | undefined;
  /** Where the names of the domain are kept. Only there when one domain is asked for. */
  readonly nameServers?: readonly string[] | undefined;
}

export interface CloudflareTunnelIngressRule {
  readonly hostname?: string | undefined;
  readonly path?: string | undefined;
  readonly service: string;
  readonly originRequest?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * Settings of a tunnel, Access app or Access policy that GoodVibes has no field of its own for, under Cloudflare's
 * names. Cloudflare replaces the whole object on every change, so they have to go back with it or they are gone.
 */
export type CloudflareOtherSettings = Readonly<Record<string, unknown>>;

export interface CloudflareTunnelConfig {
  readonly ingress: readonly CloudflareTunnelIngressRule[];
  readonly warpRouting?: { readonly enabled: boolean } | undefined;
  readonly otherSettings?: CloudflareOtherSettings | undefined;
}

export interface CloudflareTunnelRecord {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly createdAt?: string | undefined;
  readonly accountTag?: string | undefined;
  readonly deletedAt?: string | null | undefined;
}

export interface CloudflareDnsRecord {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly content: string;
  readonly proxied: boolean;
  readonly ttl?: number | undefined;
  readonly comment?: string | undefined;
}

export interface CloudflareWorkerRecord {
  readonly id: string;
  readonly modifiedOn?: string | undefined;
}

export interface CloudflareQueueRecord {
  readonly queueId: string;
  readonly queueName: string;
}

export interface CloudflareKvNamespaceRecord {
  readonly id: string;
  readonly title: string;
}

export interface CloudflareR2BucketRecord {
  readonly name: string;
  readonly creationDate?: string | undefined;
}

export interface CloudflareSecretsStoreRecord {
  readonly id: string;
  readonly name: string;
}

export interface CloudflareAccessPolicyRule {
  readonly email?: { readonly email: string } | undefined;
  readonly email_domain?: { readonly domain: string } | undefined;
  readonly service_token?: { readonly token_id: string } | undefined;
  readonly any_valid_service_token?: Record<string, never> | undefined;
  readonly everyone?: Record<string, never> | undefined;
}

export type CloudflareAccessPolicyDecision = 'allow' | 'deny' | 'non_identity' | 'bypass';

export interface CloudflareAccessPolicyInput {
  readonly name: string;
  readonly decision: CloudflareAccessPolicyDecision;
  readonly precedence?: number | undefined;
  readonly include: readonly CloudflareAccessPolicyRule[];
  readonly exclude?: readonly CloudflareAccessPolicyRule[] | undefined;
  readonly require?: readonly CloudflareAccessPolicyRule[] | undefined;
  readonly sessionDuration?: string | undefined;
  readonly otherSettings?: CloudflareOtherSettings | undefined;
}

/** What to change in an Access policy. What isn't named here stays as it is at Cloudflare. */
export type CloudflareAccessPolicyChanges = {
  readonly [K in keyof Omit<CloudflareAccessPolicyInput, 'otherSettings'>]?: CloudflareAccessPolicyInput[K] | undefined;
} & {
  /** Everyone the policy names by email address. They stand in place of the addresses and of "everyone" in it now. */
  readonly allowedEmails?: readonly string[] | undefined;
};

export interface CloudflareAccessPolicyRecord {
  readonly id: string;
  readonly name: string;
  readonly decision: CloudflareAccessPolicyDecision;
  readonly precedence?: number | undefined;
  readonly include: readonly CloudflareAccessPolicyRule[];
  readonly exclude?: readonly CloudflareAccessPolicyRule[] | undefined;
  readonly require?: readonly CloudflareAccessPolicyRule[] | undefined;
  readonly sessionDuration?: string | undefined;
  readonly otherSettings?: CloudflareOtherSettings | undefined;
  /** True: the policy belongs to the account and other apps can use it too. Missing: Cloudflare didn't say. */
  readonly reusable?: boolean | undefined;
}

export interface CloudflareAccessAppInput {
  readonly name: string;
  readonly domain: string;
  readonly type?: 'self_hosted' | 'saas' | 'ssh' | 'vnc' | 'app_launcher' | undefined;
  readonly sessionDuration?: string | undefined;
  readonly allowedIdps?: readonly string[] | undefined;
  readonly autoRedirectToIdentity?: boolean | undefined;
  readonly policies?: readonly CloudflareAccessPolicyInput[] | undefined;
  readonly otherSettings?: CloudflareOtherSettings | undefined;
}

/** What to change in an Access app. What isn't named here stays as it is at Cloudflare. */
export type CloudflareAccessAppChanges = {
  readonly [K in keyof Omit<CloudflareAccessAppInput, 'policies' | 'otherSettings'>]?: CloudflareAccessAppInput[K] | undefined;
};

export interface CloudflareAccessAppRecord {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly aud?: string | undefined;
  readonly type?: string | undefined;
  readonly sessionDuration?: string | undefined;
  readonly allowedIdps?: readonly string[] | undefined;
  readonly autoRedirectToIdentity?: boolean | undefined;
  readonly otherSettings?: CloudflareOtherSettings | undefined;
}

export interface CloudflareAccessServiceTokenRecord {
  readonly id: string;
  readonly name: string;
  readonly clientId?: string | undefined;
  readonly clientSecret?: string | undefined;
  readonly duration?: string | undefined;
  readonly expiresAt?: string | undefined;
}

export interface CloudflareAccessCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface CloudflareAccessIdentity {
  readonly sub: string;
  readonly email?: string | undefined;
  readonly commonName?: string | undefined;
  readonly iss: string;
  readonly aud: readonly string[];
  readonly exp: number;
  readonly iat?: number | undefined;
  readonly nbf?: number | undefined;
  readonly kid: string;
  readonly type?: string | undefined;
  readonly country?: string | undefined;
  readonly identityNonce?: string | undefined;
}

export interface CloudflareAccessJwtVerifyOptions {
  readonly teamDomain: string;
  readonly expectedAud: string;
  readonly clockSkewSeconds?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface CloudflareAccessJwtVerifyResult {
  readonly valid: true;
  readonly identity: CloudflareAccessIdentity;
}

export interface CloudflarePermissionGroupRecord {
  readonly id: string;
  readonly name: string;
  readonly scopes?: readonly string[] | undefined;
}

export interface CloudflareTokenPermissionRequirement {
  readonly component: CloudflareComponent | 'bootstrap';
  readonly scope: 'account' | 'zone' | 'user';
  readonly scopeAlternatives?: readonly string[] | undefined;
  readonly permission: string;
  readonly alternatives?: readonly string[] | undefined;
  readonly reason: string;
  /** Only something is missing without it, so a key is made without it where it can't be had. */
  readonly isOptional?: boolean | undefined;
}

export interface CloudflareTokenRequirementsInput {
  readonly components?: CloudflareComponentSelection | undefined;
  readonly includeBootstrap?: boolean | undefined;
}

export interface CloudflareTokenRequirementsResult {
  readonly components: Readonly<Record<CloudflareComponent, boolean>>;
  readonly requirements: readonly CloudflareTokenPermissionRequirement[];
}

export type CloudflareTokenResourceMap = Readonly<Record<string, string | Readonly<Record<string, string>>>>;

export interface CloudflareTokenPolicyParam {
  readonly effect: 'allow' | 'deny';
  readonly permission_groups: readonly { readonly id: string }[];
  readonly resources: CloudflareTokenResourceMap;
}

export interface CloudflareOperationalTokenRecord {
  readonly version: 1;
  readonly accountId: string;
  readonly tokenId: string;
  readonly tokenName: string;
  readonly apiTokenRef: string;
  readonly zoneId?: string | undefined;
  readonly signature: string;
  readonly createdAt: number;
  readonly expiresOn?: string | undefined;
}

export interface CloudflareOperationalTokenInput {
  readonly accountId?: string | undefined;
  readonly zoneId?: string | undefined;
  readonly zoneName?: string | undefined;
  readonly bootstrapToken?: string | undefined;
  readonly tokenName?: string | undefined;
  readonly expiresOn?: string | undefined;
  readonly components?: CloudflareComponentSelection | undefined;
  readonly persistConfig?: boolean | undefined;
  readonly storeApiToken?: boolean | undefined;
  readonly returnGeneratedToken?: boolean | undefined;
  readonly reuse?: boolean | undefined;
}

export interface CloudflareOperationalTokenResult {
  readonly reused: boolean;
  readonly tokenId: string;
  readonly tokenName: string;
  readonly accountId: string;
  readonly zoneId?: string | undefined;
  readonly apiTokenRef?: string | undefined;
  readonly storedInVault: boolean;
  readonly revokedPreviousTokenId?: string | undefined;
  readonly token?: string | undefined;
  readonly requirements: readonly CloudflareTokenPermissionRequirement[];
  readonly warnings: readonly string[];
}

export interface CloudflareProvisionedResources {
  readonly version: 1;
  readonly accountId: string;
  readonly updatedAt: number;
  readonly worker?: {
    readonly name: string;
    readonly baseUrl?: string | undefined;
    readonly workersDevRoute?: boolean | undefined;
    readonly cron?: string | undefined;
    readonly daemonCredential?: 'script-secret' | 'secrets-store' | 'removed' | undefined;
    readonly adopted?: boolean | undefined;
  } | undefined;
  readonly queues?: {
    readonly queueName: string;
    readonly queueId: string;
    readonly queueAdopted?: boolean | undefined;
    readonly deadLetterQueueName: string;
    readonly deadLetterQueueId: string;
    readonly deadLetterQueueAdopted?: boolean | undefined;
  } | undefined;
  readonly tunnel?: {
    readonly id: string;
    readonly name: string;
    readonly hostname?: string | undefined;
    readonly serviceUrl?: string | undefined;
    readonly retiredTunnelIds?: readonly string[] | undefined;
    readonly adopted?: boolean | undefined;
  } | undefined;
  readonly access?: {
    readonly appId: string;
    readonly hostname: string;
    readonly aud?: string | undefined;
    readonly teamDomain?: string | undefined;
    readonly serviceTokenId?: string | undefined;
    readonly policyIds?: readonly string[] | undefined;
    readonly retiredAppIds?: readonly string[] | undefined;
    readonly retiredServiceTokenIds?: readonly string[] | undefined;
    readonly appAdopted?: boolean | undefined;
    readonly serviceTokenAdopted?: boolean | undefined;
  } | undefined;
  readonly dns?: readonly {
    readonly id?: string | undefined;
    readonly zoneId: string;
    readonly name: string;
    readonly target: string;
    readonly adopted?: boolean | undefined;
    /** A name for the previews of dev servers, and the port here that the tunnel leads it to. */
    readonly preview?: { readonly port: number } | undefined;
  }[] | undefined;
  readonly kv?: {
    readonly namespaceId: string;
    readonly title: string;
    readonly adopted?: boolean | undefined;
  } | undefined;
  readonly durableObjects?: {
    readonly namespaceId?: string | undefined;
    readonly className: string;
  } | undefined;
  readonly r2?: {
    readonly bucketName: string;
    readonly adopted?: boolean | undefined;
  } | undefined;
  readonly secretsStore?: {
    readonly storeId: string;
    readonly storeName: string;
    readonly adopted?: boolean | undefined;
    readonly secrets: readonly { readonly name: string; readonly id: string }[];
  } | undefined;
}

export type CloudflareTunnelConnectorState =
  | 'not-configured'
  | 'not-installed'
  | 'starting'
  | 'connected'
  | 'failed'
  | 'stopped';

export interface CloudflareTunnelConnectorStatus {
  readonly state: CloudflareTunnelConnectorState;
  readonly tunnelId?: string | undefined;
  readonly pid?: number | undefined;
  readonly detail: string;
  /** While it starts: cloudflared got no connection to Cloudflare, or lost all it had, and goes on trying. */
  readonly isRetrying?: boolean | undefined;
  readonly restarts: number;
  readonly since: number;
  readonly next?: readonly string[] | undefined;
}

/** Something at Cloudflare that GoodVibes made or uses. */
export interface CloudflareDeployedThing {
  readonly kind: string;
  readonly id: string;
  /** For a person. */
  readonly message: string;
  /** False for what was there before. GoodVibes uses it and doesn't delete it. */
  readonly isMade?: false | undefined;
}

export interface CloudflareControlPlaneStatus {
  readonly enabled: boolean;
  readonly ready: boolean;
  readonly credentialTier: CloudflareCredentialTier;
  readonly configured: {
    readonly accountId: boolean;
    readonly apiToken: boolean;
    readonly operationalToken: boolean;
    readonly zone: boolean;
    readonly workerName: boolean;
    readonly daemonBaseUrl: boolean;
    readonly daemonHostname: boolean;
    readonly workerBaseUrl: boolean;
    readonly workerHostname: boolean;
    readonly queueName: boolean;
    readonly deadLetterQueueName: boolean;
    readonly workerToken: boolean;
    readonly workerClientToken: boolean;
    readonly tunnel: boolean;
    readonly access: boolean;
    readonly kv: boolean;
    readonly durableObjects: boolean;
    readonly r2: boolean;
    readonly secretsStore: boolean;
  };
  /** What Cloudflare calls the key that GoodVibes has made for itself. */
  readonly operationalTokenName?: string | undefined;
  readonly config: CloudflareControlPlaneConfig;
  /** Where the tunnel leads to after the next set-up when nothing else is given. */
  readonly tunnelTarget: string;
  readonly warnings: readonly string[];
  readonly deployed: readonly CloudflareDeployedThing[];
  readonly tunnelConnector?: CloudflareTunnelConnectorStatus | undefined;
}

export interface CloudflareValidateInput {
  readonly accountId?: string | undefined;
  readonly apiToken?: string | undefined;
  readonly apiTokenRef?: string | undefined;
}

export interface CloudflareValidateResult {
  readonly valid: boolean;
  readonly tokenStatus?: string | undefined;
  readonly credentialTier: CloudflareCredentialTier;
  readonly accounts: readonly CloudflareAccountRecord[];
  readonly selectedAccount?: CloudflareAccountRecord | undefined;
  readonly warnings: readonly string[];
}

export interface CloudflareDiscoverInput extends CloudflareValidateInput {
  readonly zoneId?: string | undefined;
  readonly zoneName?: string | undefined;
  readonly components?: CloudflareComponentSelection | undefined;
  readonly includeResources?: boolean | undefined;
}

export interface CloudflareDiscoverResult {
  readonly accounts: readonly CloudflareAccountRecord[];
  readonly selectedAccount?: CloudflareAccountRecord | undefined;
  readonly zones: readonly CloudflareZoneRecord[];
  readonly selectedZone?: CloudflareZoneRecord | undefined;
  readonly tunnels: readonly CloudflareTunnelRecord[];
  readonly dnsRecords: readonly CloudflareDnsRecord[];
  readonly accessApps: readonly CloudflareAccessAppRecord[];
  readonly workers: readonly CloudflareWorkerRecord[];
  readonly queues: readonly CloudflareQueueRecord[];
  readonly kvNamespaces: readonly CloudflareKvNamespaceRecord[];
  readonly r2Buckets: readonly CloudflareR2BucketRecord[];
  readonly warnings: readonly string[];
}

export interface CloudflareProvisionInput extends CloudflareValidateInput {
  readonly components?: CloudflareComponentSelection | undefined;
  readonly zoneId?: string | undefined;
  readonly zoneName?: string | undefined;
  readonly tunnelName?: string | undefined;
  readonly tunnelId?: string | undefined;
  readonly tunnelServiceUrl?: string | undefined;
  readonly tunnelTokenRef?: string | undefined;
  readonly daemonHostname?: string | undefined;
  readonly workerName?: string | undefined;
  readonly workerHostname?: string | undefined;
  readonly accessAppId?: string | undefined;
  readonly accessTeamDomain?: string | undefined;
  readonly accessServiceTokenId?: string | undefined;
  readonly accessServiceTokenRef?: string | undefined;
  readonly accessAllowedEmails?: readonly string[] | undefined;
  readonly accessAllowedDomains?: readonly string[] | undefined;
  readonly accessPolicies?: readonly CloudflareAccessPolicyInput[] | undefined;
  readonly queueName?: string | undefined;
  readonly deadLetterQueueName?: string | undefined;
  readonly kvNamespaceName?: string | undefined;
  readonly kvNamespaceId?: string | undefined;
  readonly r2BucketName?: string | undefined;
  readonly secretsStoreName?: string | undefined;
  readonly secretsStoreId?: string | undefined;
  readonly startConnector?: boolean | undefined;
  readonly persistConfig?: boolean | undefined;
  readonly returnGeneratedSecrets?: boolean | undefined;
  readonly rollbackOnFailure?: boolean | undefined;
}

export interface CloudflareProvisionResult {
  readonly ok: boolean;
  readonly accountId: string;
  readonly zoneId?: string | undefined;
  readonly zoneName?: string | undefined;
  readonly daemonHostname?: string | undefined;
  readonly workerHostname?: string | undefined;
  readonly tunnel?: {
    readonly id: string;
    readonly name: string;
    readonly cnameTarget: string;
    readonly tokenRef?: string | undefined;
    readonly token?: string | undefined;
  } | undefined;
  readonly dnsRecords: readonly CloudflareDnsRecord[];
  readonly access?: {
    readonly appId?: string | undefined;
    readonly aud?: string | undefined;
    readonly teamDomain?: string | undefined;
    readonly serviceTokenId?: string | undefined;
    readonly serviceTokenRef?: string | undefined;
    readonly policyIds?: readonly string[] | undefined;
    readonly credentials?: CloudflareAccessCredentials | undefined;
  } | undefined;
  readonly queues?: {
    readonly queueId: string;
    readonly queueName: string;
    readonly deadLetterQueueId: string;
    readonly deadLetterQueueName: string;
  } | undefined;
  readonly kv?: {
    readonly namespaceId: string;
    readonly title: string;
  } | undefined;
  readonly r2?: {
    readonly bucketName: string;
  } | undefined;
  readonly secretsStore?: {
    readonly storeId: string;
    readonly storeName: string;
  } | undefined;
  readonly steps: readonly CloudflareProvisionStep[];
  readonly rolledBack?: boolean | undefined;
  readonly rollbackSteps?: readonly CloudflareProvisionStep[] | undefined;
  readonly connector?: CloudflareTunnelConnectorStatus | undefined;
}

export interface CloudflareDisableInput extends CloudflareValidateInput {
  readonly deleteTunnel?: boolean | undefined;
  readonly deleteDns?: boolean | undefined;
  readonly deleteAccess?: boolean | undefined;
  readonly deleteQueues?: boolean | undefined;
  readonly deleteKv?: boolean | undefined;
  readonly deleteR2?: boolean | undefined;
  readonly deleteSecretsStore?: boolean | undefined;
  readonly revokeOperationalToken?: boolean | undefined;
  readonly bootstrapToken?: string | undefined;
  readonly clearVaultSecrets?: boolean | undefined;
  readonly disableWorkerSubdomain?: boolean | undefined;
  readonly disableCron?: boolean | undefined;
  readonly workerName?: string | undefined;
  readonly persistConfig?: boolean | undefined;
}

export interface CloudflareDisableResult {
  readonly ok: boolean;
  readonly steps: readonly CloudflareProvisionStep[];
  readonly remainingDeployed: readonly CloudflareDeployedThing[];
}

export interface CloudflareVerifyInput {
  readonly workerBaseUrl?: string | undefined;
  readonly workerClientToken?: string | undefined;
  readonly accessJwt?: string | undefined;
  readonly accessTeamDomain?: string | undefined;
  readonly accessAud?: string | undefined;
}

export interface CloudflareVerifyResult {
  readonly ok: boolean;
  readonly workerHealth?: { readonly ok: boolean; readonly status: number; readonly error?: string | undefined } | undefined;
  readonly accessJwt?: { readonly ok: boolean; readonly identity?: CloudflareAccessIdentity | undefined; readonly error?: string | undefined } | undefined;
  readonly tunnelConnector?: CloudflareTunnelConnectorStatus | undefined;
}

export interface CloudflareClientOptions {
  readonly fetchImpl?: CloudflareFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly baseUrl?: string | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  /** Ends every request, also those under way. */
  readonly stop?: AbortSignal | undefined;
  /** Told what each thing that is read or made is called. */
  readonly onName?: ((id: string, name: string) => void) | undefined;
}
