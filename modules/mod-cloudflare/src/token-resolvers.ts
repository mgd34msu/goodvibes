import {
  CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY,
  CLOUDFLARE_API_TOKEN_KEY,
  CLOUDFLARE_OPERATIONAL_TOKEN_KEY,
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  CLOUDFLARE_WORKER_CLIENT_TOKEN_KEY,
  CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY,
  COMPONENT_ORDER,
  DEFAULT_COMPONENTS,
} from './constants.ts';
import { cleanString } from './hostnames.ts';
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
}

const SECRET_URI_PREFIXES = [
  'goodvibes://secrets/goodvibes/',
  'goodvibes://secrets/',
  'secret://',
] as const;

export function formatVaultSecretRef(key: string): string {
  return `goodvibes://secrets/goodvibes/${key}`;
}

export function extractVaultSecretKey(ref: string | undefined | null): string | null {
  const trimmed = cleanString(ref);
  if (!trimmed) return null;
  for (const prefix of SECRET_URI_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      const key = trimmed.slice(prefix.length).trim();
      return key.length > 0 ? key : null;
    }
  }
  // Plain vault key name (no scheme)
  if (/^[A-Za-z0-9._:-]{1,128}$/.test(trimmed)) return trimmed;
  return null;
}

async function readVaultKey(
  secretStore: CloudflareSecretStorePort | undefined,
  key: string,
): Promise<string | null> {
  if (!secretStore || !key) return null;
  const raw = await secretStore.get(key);
  const cleaned = cleanString(raw);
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
  const inline = cleanString(input?.apiToken);
  if (inline) {
    return { value: inline, tier: 'inline' };
  }

  const config = ctx.readConfig();
  const targetAccountId = cleanString(input?.accountId) || cleanString(config.accountId);
  const opRecord = ctx.readOperationalTokenRecord?.() ?? null;
  const opMatchesTargetAccount = !opRecord || !targetAccountId || opRecord.accountId === targetAccountId;

  const explicitRef = cleanString(input?.apiTokenRef);
  const configRef = cleanString(config.apiTokenRef);
  const skipConfigRef =
    extractVaultSecretKey(configRef) === CLOUDFLARE_OPERATIONAL_TOKEN_KEY && !opMatchesTargetAccount;
  const ref = explicitRef || (skipConfigRef ? '' : configRef);
  const refKey = extractVaultSecretKey(ref);
  if (refKey) {
    const fromRef = await readVaultKey(ctx.secretStore, refKey);
    if (fromRef) return { value: fromRef, tier: 'vault', key: refKey };
  }

  if (opMatchesTargetAccount) {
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
    const envToken = cleanString((ctx.env ?? process.env)['CLOUDFLARE_API_TOKEN']);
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
  const ref = cleanString(overrideRef) || cleanString(ctx.readConfig().tunnelTokenRef);
  const refKey = extractVaultSecretKey(ref);
  if (refKey) {
    const fromRef = await readVaultKey(ctx.secretStore, refKey);
    if (fromRef) return { value: fromRef, tier: 'vault', key: refKey };
  }

  const vaultToken = await readVaultKey(ctx.secretStore, CLOUDFLARE_TUNNEL_TOKEN_KEY);
  if (vaultToken) {
    return { value: vaultToken, tier: 'vault', key: CLOUDFLARE_TUNNEL_TOKEN_KEY };
  }

  if (ctx.allowEnvFallback !== false) {
    const env = ctx.env ?? process.env;
    const envToken = cleanString(env[CLOUDFLARE_TUNNEL_TOKEN_KEY]) || cleanString(env['CLOUDFLARE_TUNNEL_TOKEN']);
    if (envToken) {
      return { value: envToken, tier: 'env', key: CLOUDFLARE_TUNNEL_TOKEN_KEY };
    }
  }

  return { value: null, tier: 'missing' };
}

/** Parse serialized Access service token JSON `{ clientId, clientSecret }`. */
export function parseAccessCredentials(value: string | null | undefined): CloudflareAccessCredentials | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const clientId = typeof record['clientId'] === 'string' ? record['clientId'].trim() : '';
    const clientSecret = typeof record['clientSecret'] === 'string' ? record['clientSecret'].trim() : '';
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
  const ref = cleanString(overrideRef) || cleanString(ctx.readConfig().accessServiceTokenRef);
  const refKey = extractVaultSecretKey(ref);
  if (refKey) {
    const raw = await readVaultKey(ctx.secretStore, refKey);
    const parsed = parseAccessCredentials(raw);
    if (parsed) return { credentials: parsed, tier: 'vault' };
  }
  const stored = await readVaultKey(ctx.secretStore, CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY);
  const parsedStored = parseAccessCredentials(stored);
  if (parsedStored) return { credentials: parsedStored, tier: 'vault' };

  if (ctx.allowEnvFallback !== false) {
    const env = ctx.env ?? process.env;
    const envClientId = cleanString(env['CF_ACCESS_CLIENT_ID']);
    const envClientSecret = cleanString(env['CF_ACCESS_CLIENT_SECRET']);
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
  const inline = cleanString(override);
  if (inline) return { value: inline, tier: 'inline' };
  const refKey = extractVaultSecretKey(ctx.readConfig().workerTokenRef);
  if (refKey) {
    const fromRef = await readVaultKey(ctx.secretStore, refKey);
    if (fromRef) return { value: fromRef, tier: 'vault', key: refKey };
  }
  const stored = await readVaultKey(ctx.secretStore, CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY);
  if (stored) return { value: stored, tier: 'vault', key: CLOUDFLARE_WORKER_OPERATOR_TOKEN_KEY };
  return { value: null, tier: 'missing' };
}

export async function resolveWorkerClientToken(
  ctx: CloudflareTokenResolverContext,
  override?: string,
): Promise<CloudflareResolvedSecret> {
  const inline = cleanString(override);
  if (inline) return { value: inline, tier: 'inline' };
  const refKey = extractVaultSecretKey(ctx.readConfig().workerClientTokenRef);
  if (refKey) {
    const fromRef = await readVaultKey(ctx.secretStore, refKey);
    if (fromRef) return { value: fromRef, tier: 'vault', key: refKey };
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
      reason: 'Create the narrower GoodVibes operational user token from the temporary bootstrap token.',
    });
  }
  if (components.workers) {
    requirements.push({
      component: 'workers',
      scope: 'account',
      permission: 'Workers Scripts Write',
      alternatives: ['Workers Scripts Edit', 'Worker Scripts Write'],
      reason: 'Deploy the GoodVibes Worker bridge, install bindings, cron triggers, and Worker secrets.',
    });
  }
  if (components.queues) {
    requirements.push({
      component: 'queues',
      scope: 'account',
      permission: 'Queues Write',
      alternatives: ['Workers Queues Write', 'Cloudflare Queues Write'],
      reason: 'Create GoodVibes batch queues, dead-letter queues, and Worker consumers.',
    });
  }
  if (components.zeroTrustTunnel) {
    requirements.push({
      component: 'zeroTrustTunnel',
      scope: 'account',
      permission: 'Cloudflare Tunnel Write',
      alternatives: ['Cloudflare Tunnels Write', 'Cloudflare Tunnel Edit'],
      reason: 'Create and configure a remotely-managed Tunnel for daemon ingress.',
    });
  }
  if (components.zeroTrustAccess) {
    requirements.push(
      {
        component: 'zeroTrustAccess',
        scope: 'account',
        permission: 'Access: Apps and Policies Write',
        alternatives: ['Access Apps and Policies Write', 'Zero Trust Write'],
        reason: 'Create/update the Access application and policies protecting the daemon hostname.',
      },
      {
        component: 'zeroTrustAccess',
        scope: 'account',
        permission: 'Access: Service Tokens Write',
        alternatives: ['Access Service Tokens Write', 'Zero Trust Service Tokens Write'],
        reason: 'Create a service token for GoodVibes daemon-to-Access authentication.',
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
        reason: 'Discover/select the Cloudflare zone for GoodVibes hostnames.',
      },
      {
        component: 'dns',
        scope: 'zone',
        permission: 'DNS Write',
        alternatives: ['DNS Edit'],
        reason: 'Create or update GoodVibes CNAME records.',
      },
    );
  }
  if (components.kv) {
    requirements.push({
      component: 'kv',
      scope: 'account',
      permission: 'Workers KV Storage Write',
      alternatives: ['Workers KV Storage Edit', 'KV Storage Write'],
      reason: 'Create and bind the GoodVibes KV namespace.',
    });
  }
  if (components.durableObjects) {
    requirements.push({
      component: 'durableObjects',
      scope: 'account',
      permission: 'Workers Scripts Write',
      alternatives: ['Workers Scripts Edit', 'Worker Scripts Write'],
      reason: 'Apply the Worker migration and Durable Object binding.',
    });
  }
  if (components.secretsStore) {
    requirements.push({
      component: 'secretsStore',
      scope: 'account',
      permission: 'Account Secrets Store Write',
      alternatives: ['Account Secrets Store Edit', 'Secrets Store Write', 'Secrets Store Edit'],
      reason: 'Create or reuse a Cloudflare Secrets Store.',
    });
  }
  if (components.r2) {
    requirements.push({
      component: 'r2',
      scope: 'account',
      permission: 'Workers R2 Storage Write',
      alternatives: ['Workers R2 Storage Edit', 'R2 Storage Write'],
      reason: 'Create and bind the GoodVibes R2 bucket.',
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
    const match = groups.find(
      (g) =>
        Boolean(g.id && g.name)
        && candidates.includes(normalizePermissionName(g.name))
        && (!g.scopes || g.scopes.length === 0 || g.scopes.some((s) => scopes.includes(s))),
    );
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

  pushPolicy(accountIds, { [`com.cloudflare.api.account.${accountId}`]: '*' });
  if (zoneIds.length > 0) {
    if (!zoneId) {
      throw new CloudflareControlPlaneError(
        'Cloudflare zoneId is required for zone-scoped token policies (wildcard zone scope is refused).',
        'CLOUDFLARE_ZONE_REQUIRED',
        400,
      );
    }
    pushPolicy(zoneIds, { [`com.cloudflare.api.account.zone.${zoneId}`]: '*' });
  }
  pushPolicy(userIds, { 'com.cloudflare.api.user.*': '*' });
  return policies;
}

export function verifyCreatedTokenPolicies(
  expected: readonly CloudflareTokenPolicyParam[],
  actual: readonly { readonly permission_groups?: readonly { readonly id?: string }[] }[] | undefined,
): void {
  if (!actual || actual.length === 0) {
    throw new CloudflareControlPlaneError(
      'Created Cloudflare operational token returned no permission policies.',
      'CLOUDFLARE_TOKEN_POLICY_MISMATCH',
      502,
    );
  }
  const actualIds = new Set<string>();
  for (const policy of actual) {
    for (const group of policy.permission_groups ?? []) {
      if (group.id) actualIds.add(group.id);
    }
  }
  for (const policy of expected) {
    for (const group of policy.permission_groups) {
      if (!actualIds.has(group.id)) {
        throw new CloudflareControlPlaneError(
          `Created Cloudflare operational token is missing expected permission group ${group.id}.`,
          'CLOUDFLARE_TOKEN_POLICY_MISMATCH',
          502,
        );
      }
    }
  }
}
