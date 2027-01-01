import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_VAULT_SECRET_KEYS,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
  COMPONENT_ORDER,
  DEFAULT_COMPONENTS,
} from './constants.ts';
import { assertCloudflareSlug, cleanString } from './hostnames.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareAccessCredentials,
  type CloudflareComponent,
  type CloudflareComponentSelection,
  type CloudflareControlPlaneConfig,
  type CloudflareOperationalTokenRecord,
  type CloudflarePermissionGroupRecord,
  type CloudflareResolvedSecret,
  type CloudflareSecretStorePort,
  type CloudflareTokenPermissionRequirement,
  type CloudflareTokenPolicyParam,
  type CloudflareTokenResourceMap,
  type CloudflareValidateInput,
} from './types.ts';

export interface CloudflareTokenResolverContext {
  readonly secretStore?: CloudflareSecretStorePort | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly allowEnvFallback?: boolean | undefined;
  readonly readConfig: () => CloudflareControlPlaneConfig;
  readonly readOperationalTokenRecord?: (() => CloudflareOperationalTokenRecord | null) | undefined;
  readonly nowFn?: (() => number) | undefined;
}

/** Return true if the operational token metadata carries an `expiresOn` timestamp at or before `nowMs`. */
export function isOperationalTokenExpired(
  record: CloudflareOperationalTokenRecord | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!record?.expiresOn) return false;
  const expiresMs = Date.parse(record.expiresOn);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

const SECRET_URI_PREFIXES = [
  'goodvibes://secrets/goodvibes/',
  'goodvibes://secrets/',
  'secret://',
  'vault:',
] as const;

const CLOUDFLARE_VAULT_KEY_SET: ReadonlySet<string> = new Set(CLOUDFLARE_VAULT_SECRET_KEYS);
const ALLOWED_CLOUDFLARE_VAULT_KEY_SYNTAX_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const ALLOWED_CLOUDFLARE_VAULT_KEY_PREFIX_RE = /^(?:cloudflare\.|cloudflare_|cf_|goodvibes_cloudflare_|tunnel_token(?:$|[._-]))/i;

export function isAllowedCloudflareVaultKey(key: string): boolean {
  if (!ALLOWED_CLOUDFLARE_VAULT_KEY_SYNTAX_RE.test(key)) return false;
  if (CLOUDFLARE_VAULT_KEY_SET.has(key)) return true;
  return ALLOWED_CLOUDFLARE_VAULT_KEY_PREFIX_RE.test(key);
}

const UNRESOLVED_SECRET_REF_RE = /^(?:op|secret|goodvibes):\/\//i;

export function isUnresolvedSecretRef(value: string | null | undefined): boolean {
  const trimmed = cleanString(value);
  return trimmed.length > 0 && UNRESOLVED_SECRET_REF_RE.test(trimmed);
}

function cleanResolvedSecret(value: string | null | undefined): string {
  const cleaned = cleanString(value);
  if (!cleaned || UNRESOLVED_SECRET_REF_RE.test(cleaned)) return '';
  return cleaned;
}

export function formatVaultSecretRef(key: string): string {
  return `goodvibes://secrets/goodvibes/${key}`;
}

export function extractVaultSecretKey(ref: string | undefined | null): string | null {
  const trimmed = cleanString(ref);
  if (!trimmed) return null;
  let candidate = trimmed;
  for (const prefix of SECRET_URI_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      candidate = trimmed.slice(prefix.length).trim();
      break;
    }
  }
  if (!candidate || !isAllowedCloudflareVaultKey(candidate)) return null;
  return candidate;
}

export function assertAllowedCloudflareSecretRef(
  ref: string | undefined | null,
  label = 'secretRef',
): string | null {
  const trimmed = cleanString(ref);
  if (!trimmed) return null;
  const key = extractVaultSecretKey(trimmed);
  if (!key) {
    throw new CloudflareControlPlaneError(
      `Invalid Cloudflare ${label}: vault secret key must use a Cloudflare-owned prefix (cloudflare.*, CLOUDFLARE_*, CF_*, GOODVIBES_CLOUDFLARE_*, or TUNNEL_TOKEN).`,
      'CLOUDFLARE_INVALID_SECRET_REF',
      400,
    );
  }
  return key;
}

async function readVaultKey(
  secretStore: CloudflareSecretStorePort | undefined,
  key: string,
): Promise<string | null> {
  if (!secretStore || !key) return null;
  const raw = await secretStore.get(key);
  const cleaned = cleanResolvedSecret(raw);
  return cleaned || null;
}

/**
 * Resolve a Cloudflare API token with strict Vault-vs-Env tier separation:
 * 1. Explicit inline `input.apiToken` -> tier `'inline'`
 * 2. Explicit `input.apiTokenRef` or configured `apiTokenRef` in vault `secretStore` -> tier `'vault'`
 * 3. Vault operational token (`GOODVIBES_CLOUDFLARE_OPERATIONAL_TOKEN`) -> tier `'vault'`
 * 4. Vault API token (`CLOUDFLARE_API_TOKEN`) -> tier `'vault'`
 * 5. Ambient env `CLOUDFLARE_API_TOKEN` (only when `allowEnvFallback !== false`) -> tier `'env'`
 *
 * Vault ALWAYS takes precedence over ambient environment variables so an ambient env var
 * can never shadow or downgrade an operator-provisioned narrow operational token in the vault.
 */
export async function resolveApiToken(
  ctx: CloudflareTokenResolverContext,
  input?: CloudflareValidateInput,
): Promise<CloudflareResolvedSecret> {
  if (isUnresolvedSecretRef(input?.apiToken)) {
    return { value: null, tier: 'missing' };
  }
  const inline = cleanResolvedSecret(input?.apiToken);
  if (inline) {
    return { value: inline, tier: 'inline' };
  }

  const config = ctx.readConfig();
  const targetAccountId = cleanString(input?.accountId) || cleanString(config.accountId);
  const nowMs = ctx.nowFn ? ctx.nowFn() : Date.now();
  const opRecord = ctx.readOperationalTokenRecord?.() ?? null;
  const opExpired = isOperationalTokenExpired(opRecord, nowMs);
  const opMatchesTargetAccount = !opRecord || !targetAccountId || opRecord.accountId === targetAccountId;
  const opUsable = opMatchesTargetAccount && !opExpired;

  const explicitRef = cleanString(input?.apiTokenRef);
  if (explicitRef) {
    const explicitKey = assertAllowedCloudflareSecretRef(explicitRef, 'apiTokenRef');
    if (explicitKey) {
      if (explicitKey === CLOUDFLARE_OPERATIONAL_TOKEN_KEY && !opUsable) {
        return { value: null, tier: 'missing', key: explicitKey };
      }
      const fromRef = await readVaultKey(ctx.secretStore, explicitKey);
      if (fromRef) return { value: fromRef, tier: 'vault', key: explicitKey };
      return { value: null, tier: 'missing', key: explicitKey };
    }
    return { value: null, tier: 'missing' };
  }
  const configRef = cleanString(config.apiTokenRef);
  if (configRef) {
    const configRefKey = extractVaultSecretKey(configRef);
    if (!configRefKey) {
      return { value: null, tier: 'missing' };
    }
    const skipConfigRef = configRefKey === CLOUDFLARE_OPERATIONAL_TOKEN_KEY && !opUsable;
    if (!skipConfigRef) {
      const fromRef = await readVaultKey(ctx.secretStore, configRefKey);
      if (fromRef) return { value: fromRef, tier: 'vault', key: configRefKey };
      if (configRefKey !== CLOUDFLARE_OPERATIONAL_TOKEN_KEY && configRefKey !== CLOUDFLARE_API_TOKEN_KEY) {
        return { value: null, tier: 'missing', key: configRefKey };
      }
    }
  }

  if (opUsable) {
    const opToken = await readVaultKey(ctx.secretStore, CLOUDFLARE_OPERATIONAL_TOKEN_KEY);
    if (opToken) {
      return { value: opToken, tier: 'vault', key: CLOUDFLARE_OPERATIONAL_TOKEN_KEY };
    }
  }

  const vaultApiToken = await readVaultKey(ctx.secretStore, CLOUDFLARE_API_TOKEN_KEY);
  if (vaultApiToken) {
    return { value: vaultApiToken, tier: 'vault', key: CLOUDFLARE_API_TOKEN_KEY };
  }

  if (ctx.allowEnvFallback !== false) {
    const envToken = cleanResolvedSecret((ctx.env ?? process.env)['CLOUDFLARE_API_TOKEN']);
    if (envToken) {
      return { value: envToken, tier: 'env', key: CLOUDFLARE_API_TOKEN_KEY };
    }
  }

  return { value: null, tier: 'missing' };
}

/** Resolve the Cloudflare Tunnel connector token (vault-first, then optional env fallback). */
export async function resolveTunnelToken(
  ctx: CloudflareTokenResolverContext,
  overrideRef?: string,
): Promise<CloudflareResolvedSecret> {
  const explicitRef = cleanString(overrideRef);
  if (explicitRef) {
    const explicitKey = assertAllowedCloudflareSecretRef(explicitRef, 'tunnelTokenRef');
    if (explicitKey) {
      const fromRef = await readVaultKey(ctx.secretStore, explicitKey);
      if (fromRef) return { value: fromRef, tier: 'vault', key: explicitKey };
      return { value: null, tier: 'missing', key: explicitKey };
    }
    return { value: null, tier: 'missing' };
  }
  const configRef = cleanString(ctx.readConfig().tunnelTokenRef);
  if (configRef) {
    const configRefKey = extractVaultSecretKey(configRef);
    if (!configRefKey) {
      return { value: null, tier: 'missing' };
    }
    const fromRef = await readVaultKey(ctx.secretStore, configRefKey);
    if (fromRef) return { value: fromRef, tier: 'vault', key: configRefKey };
    if (configRefKey !== CLOUDFLARE_TUNNEL_TOKEN_KEY) {
      return { value: null, tier: 'missing', key: configRefKey };
    }
  }

  const vaultToken = await readVaultKey(ctx.secretStore, CLOUDFLARE_TUNNEL_TOKEN_KEY);
  if (vaultToken) {
    return { value: vaultToken, tier: 'vault', key: CLOUDFLARE_TUNNEL_TOKEN_KEY };
  }

  if (ctx.allowEnvFallback !== false) {
    const env = ctx.env ?? process.env;
    const envToken = cleanResolvedSecret(env[CLOUDFLARE_TUNNEL_TOKEN_KEY]) || cleanResolvedSecret(env['CLOUDFLARE_TUNNEL_TOKEN']);
    if (envToken) {
      return { value: envToken, tier: 'env', key: CLOUDFLARE_TUNNEL_TOKEN_KEY };
    }
  }

  return { value: null, tier: 'missing' };
}

/** Parse serialized Access service token JSON `{ clientId, clientSecret }`. */
export function parseAccessCredentials(value: string | null | undefined): CloudflareAccessCredentials | null {
  if (!value || isUnresolvedSecretRef(value)) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const clientId = typeof record['clientId'] === 'string' ? cleanResolvedSecret(record['clientId']) : '';
    const clientSecret = typeof record['clientSecret'] === 'string' ? cleanResolvedSecret(record['clientSecret']) : '';
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  } catch {
    return null;
  }
}

/** Resolve Cloudflare Access service token credentials from vault (never plaintext SQLite). */
export async function resolveAccessCredentials(
  ctx: CloudflareTokenResolverContext,
  overrideRef?: string,
): Promise<{ readonly credentials: CloudflareAccessCredentials | null; readonly tier: CloudflareResolvedSecret['tier'] }> {
  const explicitRef = cleanString(overrideRef);
  if (explicitRef) {
    const explicitKey = assertAllowedCloudflareSecretRef(explicitRef, 'accessServiceTokenRef');
    if (explicitKey) {
      const raw = await readVaultKey(ctx.secretStore, explicitKey);
      const parsed = parseAccessCredentials(raw);
      if (parsed) return { credentials: parsed, tier: 'vault' };
    }
    return { credentials: null, tier: 'missing' };
  }
  const configRef = cleanString(ctx.readConfig().accessServiceTokenRef);
  if (configRef) {
    const configRefKey = extractVaultSecretKey(configRef);
    if (!configRefKey) {
      return { credentials: null, tier: 'missing' };
    }
    const raw = await readVaultKey(ctx.secretStore, configRefKey);
    const parsed = parseAccessCredentials(raw);
    if (parsed) return { credentials: parsed, tier: 'vault' };
    if (configRefKey !== CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY) {
      return { credentials: null, tier: 'missing' };
    }
  }
  const stored = await readVaultKey(ctx.secretStore, CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY);
  const parsedStored = parseAccessCredentials(stored);
  if (parsedStored) return { credentials: parsedStored, tier: 'vault' };

  if (ctx.allowEnvFallback !== false) {
    const env = ctx.env ?? process.env;
    const envClientId = cleanResolvedSecret(env['CF_ACCESS_CLIENT_ID']);
    const envClientSecret = cleanResolvedSecret(env['CF_ACCESS_CLIENT_SECRET']);
    if (envClientId && envClientSecret) {
      return { credentials: { clientId: envClientId, clientSecret: envClientSecret }, tier: 'env' };
    }
  }
  return { credentials: null, tier: 'missing' };
}

export async function resolveWorkerOperatorToken(
  ctx: CloudflareTokenResolverContext,
  override?: string,
): Promise<CloudflareResolvedSecret> {
  if (isUnresolvedSecretRef(override)) return { value: null, tier: 'missing' };
  const inline = cleanResolvedSecret(override);
  if (inline) return { value: inline, tier: 'inline' };
  const configRef = cleanString(ctx.readConfig().workerTokenRef);
  if (configRef) {
    const refKey = extractVaultSecretKey(configRef);
    if (!refKey) {
      return { value: null, tier: 'missing' };
    }
    const fromRef = await readVaultKey(ctx.secretStore, refKey);
    if (fromRef) return { value: fromRef, tier: 'vault', key: refKey };
    if (refKey !== CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY) {
      return { value: null, tier: 'missing', key: refKey };
    }
  }
  const stored = await readVaultKey(ctx.secretStore, CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY);
  if (stored) return { value: stored, tier: 'vault', key: CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY };
  return { value: null, tier: 'missing' };
}

export async function resolveWorkerClientToken(
  ctx: CloudflareTokenResolverContext,
  override?: string,
): Promise<CloudflareResolvedSecret> {
  if (isUnresolvedSecretRef(override)) return { value: null, tier: 'missing' };
  const inline = cleanResolvedSecret(override);
  if (inline) return { value: inline, tier: 'inline' };
  const configRef = cleanString(ctx.readConfig().workerClientTokenRef);
  if (configRef) {
    const refKey = extractVaultSecretKey(configRef);
    if (!refKey) {
      return { value: null, tier: 'missing' };
    }
    const fromRef = await readVaultKey(ctx.secretStore, refKey);
    if (fromRef) return { value: fromRef, tier: 'vault', key: refKey };
    if (refKey !== CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY) {
      return { value: null, tier: 'missing', key: refKey };
    }
  }
  const stored = await readVaultKey(ctx.secretStore, CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY);
  if (stored) return { value: stored, tier: 'vault', key: CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY };
  return { value: null, tier: 'missing' };
}

/** Collect all currently known Cloudflare secrets (for redaction across errors, logs, and responses). */
export async function collectExtraCloudflareSecrets(
  ctx: CloudflareTokenResolverContext,
  additional: readonly (string | undefined | null)[] = [],
): Promise<readonly string[]> {
  const secrets = new Set<string>();
  const add = (val: string | undefined | null): void => {
    const cleaned = cleanString(val);
    if (cleaned.length >= 4) secrets.add(cleaned);
  };
  const addAccessRaw = (raw: string | null): void => {
    if (!raw) return;
    const parsed = parseAccessCredentials(raw);
    if (parsed) {
      add(parsed.clientId);
      add(parsed.clientSecret);
    } else {
      add(raw);
    }
  };
  for (const item of additional) add(item);
  const api = await resolveApiToken(ctx);
  add(api.value);
  add(await readVaultKey(ctx.secretStore, CLOUDFLARE_OPERATIONAL_TOKEN_KEY));
  add(await readVaultKey(ctx.secretStore, CLOUDFLARE_API_TOKEN_KEY));

  const tunnel = await resolveTunnelToken(ctx);
  add(tunnel.value);
  add(await readVaultKey(ctx.secretStore, CLOUDFLARE_TUNNEL_TOKEN_KEY));

  const access = await resolveAccessCredentials(ctx);
  add(access.credentials?.clientId);
  add(access.credentials?.clientSecret);
  const accessRefKey = extractVaultSecretKey(ctx.readConfig().accessServiceTokenRef);
  if (accessRefKey && accessRefKey !== CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY) {
    addAccessRaw(await readVaultKey(ctx.secretStore, accessRefKey));
  }
  addAccessRaw(await readVaultKey(ctx.secretStore, CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY));

  const workerOp = await resolveWorkerOperatorToken(ctx);
  add(workerOp.value);
  add(await readVaultKey(ctx.secretStore, CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY));

  const workerClient = await resolveWorkerClientToken(ctx);
  add(workerClient.value);
  add(await readVaultKey(ctx.secretStore, CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY));

  if (ctx.allowEnvFallback !== false) {
    const env = ctx.env ?? process.env;
    add(env['CLOUDFLARE_API_TOKEN']);
    add(env[CLOUDFLARE_TUNNEL_TOKEN_KEY]);
    add(env['CLOUDFLARE_TUNNEL_TOKEN']);
    add(env['CF_ACCESS_CLIENT_ID']);
    add(env['CF_ACCESS_CLIENT_SECRET']);
  }
  return [...secrets];
}

// ---------------------------------------------------------------------------
// Component & Operational Token Permission Matrix (v3 parity)
// ---------------------------------------------------------------------------

export function resolveComponents(
  selection: CloudflareComponentSelection | undefined,
): Readonly<Record<CloudflareComponent, boolean>> {
  const result: Record<CloudflareComponent, boolean> = { ...DEFAULT_COMPONENTS };
  for (const component of COMPONENT_ORDER) {
    const explicit = selection?.[component];
    if (typeof explicit === 'boolean') {
      result[component] = explicit;
    }
  }
  return result;
}

/** As Cloudflare calls the right to list Workers. */
export const WORKERS_READ = 'Workers Scripts Read';

export function buildTokenRequirements(
  components: Readonly<Record<CloudflareComponent, boolean>>,
  includeBootstrap: boolean,
): readonly CloudflareTokenPermissionRequirement[] {
  const requirements: CloudflareTokenPermissionRequirement[] = [];
  if (includeBootstrap) {
    requirements.push({
      component: 'bootstrap',
      scope: 'user',
      permission: 'API Tokens Write',
      alternatives: ['API Tokens Edit'],
      reason: 'to make the key for GoodVibes',
    });
  }
  if (components.workers) {
    requirements.push({
      component: 'workers',
      scope: 'account',
      permission: 'Workers Scripts Write',
      alternatives: ['Workers Scripts Edit', 'Worker Scripts Write'],
      reason: 'to set up a Worker',
    });
  }
  if (components.queues) {
    requirements.push({
      component: 'queues',
      scope: 'account',
      permission: 'Queues Write',
      alternatives: ['Workers Queues Write', 'Cloudflare Queues Write'],
      reason: 'to set up queues',
    });
  }
  if (components.zeroTrustTunnel) {
    requirements.push({
      component: 'zeroTrustTunnel',
      scope: 'account',
      permission: 'Cloudflare Tunnel Write',
      alternatives: ['Cloudflare Tunnels Write', 'Cloudflare Tunnel Edit'],
      reason: 'to set up the tunnel',
    });
  }
  if (components.zeroTrustAccess) {
    requirements.push(
      {
        component: 'zeroTrustAccess',
        scope: 'account',
        permission: 'Access: Apps and Policies Write',
        alternatives: ['Access Apps and Policies Write', 'Zero Trust Write'],
        reason: 'to set up who gets in',
      },
      {
        component: 'zeroTrustAccess',
        scope: 'account',
        permission: 'Access: Service Tokens Write',
        alternatives: ['Access Service Tokens Write', 'Zero Trust Service Tokens Write'],
        reason: 'to make the service token that belongs to it',
      },
      {
        component: 'zeroTrustAccess',
        scope: 'account',
        permission: 'Access: Organizations, Identity Providers, and Groups Read',
        reason: 'to know the name of your team',
        isOptional: true,
      },
    );
  }
  if (components.dns) {
    requirements.push(
      {
        component: 'dns',
        scope: 'zone',
        permission: 'Zone Read',
        alternatives: ['Zone Settings Read'],
        reason: 'to find your domains',
      },
      {
        component: 'dns',
        scope: 'zone',
        permission: 'DNS Write',
        alternatives: ['DNS Edit'],
        reason: 'to let a name in your domain lead to GoodVibes',
      },
    );
  }
  if (components.kv) {
    requirements.push({
      component: 'kv',
      scope: 'account',
      permission: 'Workers KV Storage Write',
      alternatives: ['Workers KV Storage Edit', 'KV Storage Write'],
      reason: 'to set up a KV namespace',
    });
  }
  if (components.durableObjects) {
    requirements.push({
      component: 'durableObjects',
      scope: 'account',
      permission: 'Workers Scripts Write',
      alternatives: ['Workers Scripts Edit', 'Worker Scripts Write'],
      reason: 'to set up a Durable Object',
    });
  }
  if (components.secretsStore) {
    requirements.push({
      component: 'secretsStore',
      scope: 'account',
      permission: 'Account Secrets Store Write',
      alternatives: ['Account Secrets Store Edit', 'Secrets Store Write', 'Secrets Store Edit'],
      reason: 'to set up a Secrets Store',
    });
  }
  if (components.r2) {
    requirements.push({
      component: 'r2',
      scope: 'account',
      permission: 'Workers R2 Storage Write',
      alternatives: ['Workers R2 Storage Edit', 'R2 Storage Write'],
      reason: 'to set up an R2 bucket',
    });
  }
  if (!components.workers && !components.durableObjects) {
    requirements.push({
      component: 'workers',
      scope: 'account',
      permission: WORKERS_READ,
      alternatives: ['Worker Scripts Read'],
      reason: 'to list your Workers',
      isOptional: true,
    });
  }

  const seen = new Set<string>();
  const unique: CloudflareTokenPermissionRequirement[] = [];
  for (const req of requirements) {
    const key = `${req.scope}:${req.permission}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(req);
  }
  return unique;
}

export interface CloudflareResolvedPermissionGroup {
  readonly id: string;
  readonly name: string;
  readonly scope: string;
  readonly requirement: CloudflareTokenPermissionRequirement;
}

function normalizePermissionName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function permissionNameCandidates(req: CloudflareTokenPermissionRequirement): readonly string[] {
  const names = new Set<string>();
  for (const name of [req.permission, ...(req.alternatives ?? [])]) {
    names.add(name);
    names.add(name.replace(/\bWrite\b/g, 'Edit'));
    names.add(name.replace(/\bEdit\b/g, 'Write'));
  }
  return [...names];
}

function cloudflareScopeForRequirement(req: CloudflareTokenPermissionRequirement): string {
  switch (req.scope) {
    case 'account':
      return 'com.cloudflare.api.account';
    case 'zone':
      return 'com.cloudflare.api.account.zone';
    case 'user':
      return 'com.cloudflare.api.user';
  }
}

export function resolvePermissionGroups(
  requirements: readonly CloudflareTokenPermissionRequirement[],
  groups: readonly CloudflarePermissionGroupRecord[],
): {
  readonly resolved: readonly CloudflareResolvedPermissionGroup[];
  readonly missing: readonly CloudflareTokenPermissionRequirement[];
} {
  const resolved: CloudflareResolvedPermissionGroup[] = [];
  const missing: CloudflareTokenPermissionRequirement[] = [];
  const seenIds = new Set<string>();

  for (const req of requirements) {
    const candidates = permissionNameCandidates(req).map(normalizePermissionName);
    const scopes = [cloudflareScopeForRequirement(req), ...(req.scopeAlternatives ?? [])];
    let match: CloudflarePermissionGroupRecord | undefined;
    for (const candidate of candidates) {
      // Prefer groups whose explicit scope matches before falling back to unscoped entries.
      match =
        groups.find(
          (g) =>
            Boolean(g.id && g.name)
            && normalizePermissionName(g.name) === candidate
            && Boolean(g.scopes && g.scopes.length > 0 && g.scopes.some((s) => scopes.includes(s))),
        )
        ?? groups.find(
          (g) =>
            Boolean(g.id && g.name)
            && normalizePermissionName(g.name) === candidate
            && (!g.scopes || g.scopes.length === 0),
        );
      if (match) break;
    }
    if (!match) {
      missing.push(req);
      continue;
    }
    if (seenIds.has(match.id)) continue;
    seenIds.add(match.id);
    const matchedScope = match.scopes?.find((s) => scopes.includes(s)) ?? scopes[0]!;
    resolved.push({ id: match.id, name: match.name, scope: matchedScope, requirement: req });
  }
  return { resolved, missing };
}

export function buildTokenPolicies(
  resolvedGroups: readonly CloudflareResolvedPermissionGroup[],
  accountId: string,
  zoneId?: string,
): readonly CloudflareTokenPolicyParam[] {
  const safeAccountId = assertCloudflareSlug(accountId, 'accountId');
  const safeZoneId = zoneId !== undefined ? assertCloudflareSlug(zoneId, 'zoneId') : undefined;
  const accountIds: string[] = [];
  const zoneIds: string[] = [];
  const userIds: string[] = [];

  for (const group of resolvedGroups) {
    if (group.scope === 'com.cloudflare.api.account.zone') {
      zoneIds.push(group.id);
    } else if (group.scope === 'com.cloudflare.api.user') {
      userIds.push(group.id);
    } else {
      accountIds.push(group.id);
    }
  }

  const policies: CloudflareTokenPolicyParam[] = [];
  const pushPolicy = (ids: readonly string[], resources: CloudflareTokenResourceMap): void => {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return;
    policies.push({
      effect: 'allow',
      permission_groups: uniqueIds.map((id) => ({ id })),
      resources,
    });
  };

  pushPolicy(accountIds, { [`com.cloudflare.api.account.${safeAccountId}`]: '*' });
  if (zoneIds.length > 0) {
    if (!safeZoneId) {
      throw new CloudflareControlPlaneError(
        'Cloudflare zoneId is required for zone-scoped token policies (wildcard zone scope is refused).',
        'CLOUDFLARE_ZONE_REQUIRED',
        400,
      );
    }
    pushPolicy(zoneIds, { [`com.cloudflare.api.account.zone.${safeZoneId}`]: '*' });
  }
  pushPolicy(userIds, { 'com.cloudflare.api.user.*': '*' });
  return policies;
}

function canonicalizeResources(resources: Readonly<Record<string, unknown>> | undefined): string | null {
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) return null;
  const entries = Object.entries(resources);
  if (entries.length === 0) return null;
  const normalized: Array<[string, string]> = [];
  for (const [k, v] of entries) {
    if (typeof v !== 'string' || !k) return null;
    normalized.push([k, v]);
  }
  normalized.sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(normalized);
}

export function verifyCreatedTokenPolicies(
  expected: readonly CloudflareTokenPolicyParam[],
  actual:
    | readonly {
        readonly effect?: string | undefined;
        readonly resources?: Readonly<Record<string, unknown>> | undefined;
        readonly permission_groups?: readonly { readonly id?: string }[] | undefined;
      }[]
    | undefined,
): void {
  if (!actual || actual.length === 0) {
    throw new CloudflareControlPlaneError(
      'Created Cloudflare operational token returned no permission policies.',
      'CLOUDFLARE_TOKEN_POLICY_MISMATCH',
      502,
    );
  }

  const expectedByResource = new Map<string, Set<string>>();
  for (const policy of expected) {
    const key = canonicalizeResources(policy.resources);
    if (!key) {
      throw new CloudflareControlPlaneError(
        'Expected Cloudflare operational token policy has invalid resources.',
        'CLOUDFLARE_TOKEN_POLICY_MISMATCH',
        500,
      );
    }
    let groupSet = expectedByResource.get(key);
    if (!groupSet) {
      groupSet = new Set<string>();
      expectedByResource.set(key, groupSet);
    }
    for (const group of policy.permission_groups) {
      groupSet.add(group.id);
    }
  }

  const actualByResource = new Map<string, Set<string>>();
  for (const policy of actual) {
    if (policy.effect !== 'allow') {
      throw new CloudflareControlPlaneError(
        `Created Cloudflare operational token has unexpected policy effect "${String(policy.effect ?? 'missing')}".`,
        'CLOUDFLARE_TOKEN_POLICY_MISMATCH',
        502,
      );
    }
    const resourceKey = canonicalizeResources(policy.resources);
    if (!resourceKey || !expectedByResource.has(resourceKey)) {
      throw new CloudflareControlPlaneError(
        'Created Cloudflare operational token has unexpected or overly broad resource scope.',
        'CLOUDFLARE_TOKEN_POLICY_MISMATCH',
        502,
      );
    }
    const allowedGroups = expectedByResource.get(resourceKey)!;
    let seenGroups = actualByResource.get(resourceKey);
    if (!seenGroups) {
      seenGroups = new Set<string>();
      actualByResource.set(resourceKey, seenGroups);
    }
    for (const group of policy.permission_groups ?? []) {
      if (!group.id) {
        throw new CloudflareControlPlaneError(
          'Created Cloudflare operational token returned a permission group without an id.',
          'CLOUDFLARE_TOKEN_POLICY_MISMATCH',
          502,
        );
      }
      if (!allowedGroups.has(group.id)) {
        throw new CloudflareControlPlaneError(
          `Created Cloudflare operational token contains unexpected excess permission group ${group.id}.`,
          'CLOUDFLARE_TOKEN_POLICY_MISMATCH',
          502,
        );
      }
      seenGroups.add(group.id);
    }
  }

  for (const [resourceKey, expectedGroups] of expectedByResource) {
    const actualGroups = actualByResource.get(resourceKey);
    for (const groupId of expectedGroups) {
      if (!actualGroups?.has(groupId)) {
        throw new CloudflareControlPlaneError(
          `Created Cloudflare operational token is missing expected permission group ${groupId}.`,
          'CLOUDFLARE_TOKEN_POLICY_MISMATCH',
          502,
        );
      }
    }
  }
}
