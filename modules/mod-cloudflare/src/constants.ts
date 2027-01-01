import type { CloudflareComponent, CloudflareControlPlaneConfig } from './types.ts';

/** Canonical pinned Cloudflare API v4 origin and base URL. */
export const CLOUDFLARE_API_HOST = 'api.cloudflare.com';
export const CLOUDFLARE_API_BASE_PATH = '/client/v4';
export const CLOUDFLARE_API_BASE_URL = `https://${CLOUDFLARE_API_HOST}${CLOUDFLARE_API_BASE_PATH}`;

/** Allowed suffix for Cloudflare Access team domains (`<team>.cloudflareaccess.com`). */
export const CLOUDFLARE_ACCESS_DOMAIN_SUFFIX = '.cloudflareaccess.com';

/** Default JWKS cache TTL for Cloudflare Access JWT verification (5 minutes). */
export const DEFAULT_ACCESS_JWKS_TTL_MS = 5 * 60 * 1_000;

/** Minimum interval between forced JWKS refreshes on unknown `kid` (15 seconds). */
export const DEFAULT_ACCESS_JWKS_MIN_REFRESH_INTERVAL_MS = 15_000;

/** Default clock skew tolerance for Cloudflare Access JWT `exp`/`nbf`/`iat` checks (60 seconds). */
export const DEFAULT_ACCESS_JWT_CLOCK_SKEW_SECONDS = 60;

/** Bounded maximum response body size for Cloudflare API v4 JSON responses (2 MiB). */
export const MAX_CLOUDFLARE_RESPONSE_BYTES = 2 * 1024 * 1024;

/** What the messages about an address call the one behind the tunnel. */
export const TUNNEL_TARGET = 'the address the tunnel leads to';

/** Bounded maximum response body size for Cloudflare Access JWKS documents (256 KiB). */
export const MAX_ACCESS_JWKS_BYTES = 256 * 1024;

/** The Durable Object class exported by the GoodVibes Worker module. */
export const COORDINATOR_CLASS_NAME = 'GoodVibesCoordinator';

/**
 * Vault-only secret keys (all classified `daemon-needed`).
 * Raw tokens and credentials MUST ONLY be stored in the encrypted vault `secretStore`,
 * NEVER in plaintext SQLite columns or config files.
 */
export const CLOUDFLARE_API_TOKEN_KEY = 'CLOUDFLARE_API_TOKEN';
export const CLOUDFLARE_OPERATIONAL_TOKEN_KEY = 'GOODVIBES_CLOUDFLARE_OPERATIONAL_TOKEN';
export const CLOUDFLARE_TUNNEL_TOKEN_KEY = 'GOODVIBES_CLOUDFLARE_TUNNEL_TOKEN';
export const CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY = 'GOODVIBES_CLOUDFLARE_ACCESS_SERVICE_TOKEN';
export const CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY = 'GOODVIBES_CLOUDFLARE_WORKER_TOKEN';
export const CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY = 'GOODVIBES_CLOUDFLARE_OPERATOR_TOKEN';

/** With Cloudflare's number for the key behind it: a former key of GoodVibes that could not be deleted at Cloudflare yet. */
export const CLOUDFLARE_EARLIER_KEY_PREFIX = 'GOODVIBES_CLOUDFLARE_EARLIER_KEY_';

/** The secret keys with a fixed name that `mod-cloudflare` writes to `secretStore` (`daemon-needed`). */
export const CLOUDFLARE_VAULT_SECRET_KEYS = [
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
] as const;

/** Worker secret and Secrets Store binding names. */
export const WORKER_OPERATOR_TOKEN_SECRET = 'GOODVIBES_OPERATOR_TOKEN';
export const WORKER_CLIENT_TOKEN_SECRET = 'GOODVIBES_WORKER_TOKEN';
export const WORKER_ACCESS_CLIENT_ID_SECRET = 'GOODVIBES_ACCESS_CLIENT_ID';
export const WORKER_ACCESS_CLIENT_SECRET_SECRET = 'GOODVIBES_ACCESS_CLIENT_SECRET';
export const WORKER_OPERATOR_TOKEN_STORE_BINDING = 'GOODVIBES_OPERATOR_TOKEN_STORE';
export const WORKER_ACCESS_CLIENT_SECRET_STORE_BINDING = 'GOODVIBES_ACCESS_CLIENT_SECRET_STORE';

export const ACCESS_APP_NAME = 'GoodVibes Daemon';
/** What every GoodVibes up to 4.7.1 called its service token and its tunnel, so that two with one account shared them. */
export const SHARED_SERVICE_TOKEN_NAME = 'GoodVibes Daemon';
export const SHARED_TUNNEL_NAME = 'goodvibes-daemon';

/** The Access policies GoodVibes makes for its app. */
export const ACCESS_SERVICE_TOKEN_POLICY_NAME = 'GoodVibes Service Token';
export const ACCESS_OPERATORS_POLICY_NAME = 'GoodVibes Authorized Operators';
export const GOODVIBES_POLICY_NAMES: ReadonlySet<string> = new Set([
  ACCESS_SERVICE_TOKEN_POLICY_NAME,
  ACCESS_OPERATORS_POLICY_NAME,
]);
export const DNS_RECORD_COMMENT = 'Managed by GoodVibes platform Cloudflare provisioning';

export const COMPONENT_ORDER: readonly CloudflareComponent[] = [
  'workers',
  'queues',
  'zeroTrustTunnel',
  'zeroTrustAccess',
  'dns',
  'kv',
  'durableObjects',
  'secretsStore',
  'r2',
];

export const DEFAULT_COMPONENTS: Readonly<Record<CloudflareComponent, boolean>> = {
  workers: true,
  queues: true,
  zeroTrustTunnel: false,
  zeroTrustAccess: false,
  dns: false,
  kv: false,
  durableObjects: false,
  secretsStore: false,
  r2: false,
};

export const DEFAULT_CLOUDFLARE_CONFIG: CloudflareControlPlaneConfig = {
  enabled: false,
  freeTierMode: true,
  accountId: '',
  apiTokenRef: '',
  zoneId: '',
  zoneName: '',
  workerName: 'goodvibes-control-plane',
  workerSubdomain: '',
  workerHostname: '',
  workerBaseUrl: '',
  daemonBaseUrl: '',
  isBaseUrlChosen: false,
  daemonHostname: '',
  workerTokenRef: '',
  workerClientTokenRef: '',
  workerCron: '*/5 * * * *',
  queueName: 'goodvibes-batch-jobs',
  deadLetterQueueName: 'goodvibes-batch-dlq',
  tunnelName: '',
  tunnelId: '',
  tunnelTokenRef: '',
  accessAppId: '',
  accessAppAud: '',
  accessTeamDomain: '',
  accessTeamFound: '',
  accessServiceTokenId: '',
  accessServiceTokenRef: '',
  kvNamespaceName: 'goodvibes-batch-state',
  kvNamespaceId: '',
  durableObjectNamespaceName: 'goodvibes-coordinator',
  durableObjectNamespaceId: '',
  r2BucketName: 'goodvibes-artifacts',
  secretsStoreName: 'goodvibes-secrets',
  secretsStoreId: '',
  maxQueueOpsPerDay: 10_000,
};
