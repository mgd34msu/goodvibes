import { createPublicKey, verify as cryptoVerify, type JsonWebKeyInput, type KeyObject } from 'node:crypto';
import { refusal } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  readBoundedJsonStrict,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  ACCESS_APP_NAME,
  DEFAULT_ACCESS_JWKS_MIN_REFRESH_INTERVAL_MS,
  DEFAULT_ACCESS_JWKS_TTL_MS,
  DEFAULT_ACCESS_JWT_CLOCK_SKEW_SECONDS,
  GOODVIBES_POLICY_NAMES,
  MAX_ACCESS_JWKS_BYTES,
} from './constants.ts';
import type { CloudflareApiClient } from './client.ts';
import {
  assertCloudflareSlug,
  assertValidAccessDomain,
  assertValidAccessTeamDomain,
  assertValidHostname,
  cleanString,
  nameNeeded,
  normalizeAccessDomain,
  normalizeAddress,
  normalizeHostname,
  shownAccessDomain,
  shownHostname,
} from './hostnames.ts';
import { makeOnce, onlyNew, saidBy } from './idempotent-create.ts';
import { requestPublic } from './request.ts';
import {
  CloudflareControlPlaneError,
  type CloudflareAccessAppChanges,
  type CloudflareAccessAppInput,
  type CloudflareAccessAppRecord,
  type CloudflareAccessCredentials,
  type CloudflareAccessIdentity,
  type CloudflareAccessJwtVerifyOptions,
  type CloudflareAccessJwtVerifyResult,
  type CloudflareAccessPolicyChanges,
  type CloudflareAccessPolicyInput,
  type CloudflareAccessPolicyRecord,
  type CloudflareAccessPolicyRule,
  type CloudflareFetchLike,
} from './types.ts';

export { parseAccessCredentials } from './token-resolvers.ts';

const ACCESS_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MAX_ACCESS_REDIRECT_HOPS = 10;
const CROSS_ORIGIN_SAFE_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-length',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'pragma',
  'range',
  'user-agent',
]);

/** Letters of any language stand before the `@`; what is after it comes as it goes over the internet. */
const EMAIL_RE = /^[\p{L}\p{M}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu;
const MAX_JWT_CHARS = 16 * 1024;
const MAX_JWKS_CACHE_ENTRIES = 64;
const ALLOWED_JWT_ALGS: ReadonlySet<string> = new Set(['RS256', 'ES256']);

function parseProtectedHttpsUrl(input: string | URL | Request, host: string): URL | null {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.port !== '') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (normalizeHostname(parsed.hostname) !== host) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Wrap a `fetch` implementation so requests targeting `protectedHostname` over HTTPS
 * present `CF-Access-Client-Id` / `CF-Access-Client-Secret`. Redirects are handled
 * manually so a cross-origin or HTTP-downgrade redirect can NEVER leak Access headers.
 */
export function withCloudflareAccess(
  base: CloudflareFetchLike,
  protectedHostname: string,
  credentials: CloudflareAccessCredentials,
): CloudflareFetchLike {
  const host = assertValidHostname(protectedHostname);
  const clientId = cleanString(credentials.clientId);
  const clientSecret = cleanString(credentials.clientSecret);
  if (!clientId || !clientSecret) {
    throw new CloudflareControlPlaneError('Access service token credentials are empty', 'CLOUDFLARE_ACCESS_CREDENTIALS_INVALID', 400);
  }

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const initialUrl = parseProtectedHttpsUrl(input, host);
    if (!initialUrl) return base(input, init);

    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set('CF-Access-Client-Id', clientId);
    headers.set('CF-Access-Client-Secret', clientSecret);

    const callerRedirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    if (callerRedirect === 'manual' || callerRedirect === 'error') {
      return base(input, { ...init, headers });
    }

    const {
      body: initBody,
      headers: _ignoredHeaders,
      method: initMethod,
      redirect: _ignoredRedirect,
      signal: initSignal,
      ...restInit
    } = init ?? {};
    void _ignoredHeaders;
    void _ignoredRedirect;

    const signal = initSignal ?? (input instanceof Request ? input.signal : undefined);
    let currentUrl = initialUrl;
    let currentMethod = (initMethod ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let currentBody = initBody ?? (input instanceof Request ? input.body : undefined);
    let currentHeaders = headers;

    let response = await base(input, { ...init, headers: currentHeaders, redirect: 'manual' });
    for (let hop = 0; hop < MAX_ACCESS_REDIRECT_HOPS; hop += 1) {
      if (!ACCESS_REDIRECT_STATUSES.has(response.status)) return response;
      const location = response.headers.get('location');
      if (!location) return response;

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        return response;
      }
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        await response.body?.cancel().catch(() => {});
        throw new TypeError(`Cloudflare Access refused redirect to unsupported protocol: ${nextUrl.protocol}`);
      }
      await response.body?.cancel().catch(() => {});

      const nextHeaders = new Headers(currentHeaders);
      const downgradeToGet =
        (response.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD')
        || ((response.status === 301 || response.status === 302) && currentMethod === 'POST');
      if (downgradeToGet) {
        currentMethod = 'GET';
        currentBody = undefined;
        nextHeaders.delete('content-type');
        nextHeaders.delete('content-length');
      }

      const sameProtectedHttpsOrigin =
        nextUrl.protocol === 'https:'
        && nextUrl.port === ''
        && nextUrl.username === ''
        && nextUrl.password === ''
        && normalizeHostname(nextUrl.hostname) === host
        && nextUrl.origin === initialUrl.origin;

      if (!sameProtectedHttpsOrigin) {
        const safeHeaders = new Headers();
        nextHeaders.forEach((value, name) => {
          if (CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) {
            safeHeaders.set(name, value);
          }
        });
        return base(nextUrl.href, {
          ...restInit,
          method: currentMethod,
          headers: safeHeaders,
          redirect: callerRedirect ?? 'follow',
          ...(signal ? { signal } : {}),
          ...(currentBody !== undefined && currentBody !== null ? { body: currentBody } : {}),
        });
      }

      currentUrl = nextUrl;
      currentHeaders = nextHeaders;
      response = await base(nextUrl.href, {
        ...restInit,
        method: currentMethod,
        headers: currentHeaders,
        redirect: 'manual',
        ...(signal ? { signal } : {}),
        ...(currentBody !== undefined && currentBody !== null ? { body: currentBody } : {}),
      });
    }

    if (ACCESS_REDIRECT_STATUSES.has(response.status) && response.headers.get('location')) {
      await response.body?.cancel().catch(() => {});
      throw new TypeError('Cloudflare Access redirect limit exceeded');
    }
    return response;
  };
}

// ---------------------------------------------------------------------------
// Strict Access Policy Validation & CRUD Manager
// ---------------------------------------------------------------------------

function validatePolicyRule(rule: CloudflareAccessPolicyRule, contextLabel: string): CloudflareAccessPolicyRule {
  const keys = Object.keys(rule).filter((k) => (rule as Record<string, unknown>)[k] !== undefined);
  if (keys.length !== 1) {
    throw new CloudflareControlPlaneError(
      `Access policy ${contextLabel} rule must specify exactly one matcher (email, email_domain, service_token, any_valid_service_token, or everyone)`,
      'CLOUDFLARE_ACCESS_POLICY_INVALID',
      400,
    );
  }
  if (rule.email !== undefined) {
    const email = normalizeAddress(rule.email.email);
    if (!EMAIL_RE.test(email)) {
      throw new CloudflareControlPlaneError(
        email ? `"${redactLocalText(email)}" is not an email address.` : 'An email address of who gets in is empty.',
        'CLOUDFLARE_ACCESS_POLICY_INVALID',
        400,
      );
    }
    return { email: { email } };
  }
  if (rule.email_domain !== undefined) {
    const domain = assertValidHostname(rule.email_domain.domain);
    return { email_domain: { domain } };
  }
  if (rule.service_token !== undefined) {
    const tokenId = assertCloudflareSlug(rule.service_token.token_id, `Access policy service_token.token_id (${contextLabel})`);
    return { service_token: { token_id: tokenId } };
  }
  if (rule.any_valid_service_token !== undefined) {
    return { any_valid_service_token: {} };
  }
  if (rule.everyone !== undefined) {
    return { everyone: {} };
  }
  throw new CloudflareControlPlaneError(
    `Unsupported Access policy rule matcher in ${contextLabel}`,
    'CLOUDFLARE_ACCESS_POLICY_INVALID',
    400,
  );
}

function pickPreservedAccessAppType(
  type: string | undefined,
): 'self_hosted' | 'saas' | 'ssh' | 'vnc' | 'app_launcher' | undefined {
  if (
    type === 'self_hosted'
    || type === 'saas'
    || type === 'ssh'
    || type === 'vnc'
    || type === 'app_launcher'
  ) {
    return type;
  }
  return undefined;
}

export function validateAccessPolicyInput(input: CloudflareAccessPolicyInput): CloudflareAccessPolicyInput {
  const name = cleanString(input.name);
  if (!name || name.length > 128) {
    throw nameNeeded('A rule for who gets in', 128, 'CLOUDFLARE_ACCESS_POLICY_INVALID');
  }
  if (!['allow', 'deny', 'non_identity', 'bypass'].includes(input.decision)) {
    throw new CloudflareControlPlaneError(`Unsupported Access policy decision "${String(input.decision)}"`, 'CLOUDFLARE_ACCESS_POLICY_INVALID', 400);
  }
  if (input.precedence !== undefined) {
    if (typeof input.precedence !== 'number' || !Number.isInteger(input.precedence) || input.precedence < 1) {
      throw new CloudflareControlPlaneError(
        'Access policy precedence must be a positive integer (>= 1)',
        'CLOUDFLARE_ACCESS_POLICY_INVALID',
        400,
      );
    }
  }
  if (!Array.isArray(input.include) || input.include.length === 0) {
    throw new CloudflareControlPlaneError('Enter who gets in: at least one email address, domain or service token.', 'CLOUDFLARE_ACCESS_POLICY_INVALID', 400);
  }
  const include = input.include.map((r, i) => validatePolicyRule(r, `include[${i}]`));
  const exclude = input.exclude?.map((r, i) => validatePolicyRule(r, `exclude[${i}]`));
  const require = input.require?.map((r, i) => validatePolicyRule(r, `require[${i}]`));

  if (input.decision === 'non_identity') {
    const isNonIdentityRuleAllowed = (r: CloudflareAccessPolicyRule): boolean =>
      Boolean(r.service_token || r.any_valid_service_token);
    const taggedRules = [
      ...include.map((rule, i) => ({ rule, label: `include[${i}]` })),
      ...(exclude ?? []).map((rule, i) => ({ rule, label: `exclude[${i}]` })),
      ...(require ?? []).map((rule, i) => ({ rule, label: `require[${i}]` })),
    ];
    const invalid = taggedRules.find(({ rule }) => !isNonIdentityRuleAllowed(rule));
    if (invalid) {
      throw new CloudflareControlPlaneError(
        `Access policy with decision "non_identity" must only use service_token or any_valid_service_token rules (invalid rule at ${invalid.label})`,
        'CLOUDFLARE_ACCESS_POLICY_INVALID',
        400,
      );
    }
  }

  return {
    name,
    decision: input.decision,
    ...(input.precedence !== undefined ? { precedence: input.precedence } : {}),
    include,
    ...(exclude && exclude.length > 0 ? { exclude } : {}),
    ...(require && require.length > 0 ? { require } : {}),
    ...(input.sessionDuration ? { sessionDuration: cleanString(input.sessionDuration) } : {}),
  };
}

const withAllowedEmails = (
  include: readonly CloudflareAccessPolicyRule[],
  emails: readonly string[],
): readonly CloudflareAccessPolicyRule[] => [
  ...emails.map((email) => validatePolicyRule({ email: { email } }, 'include')),
  ...include.filter((r) => r.email === undefined && r.everyone === undefined),
];

/** A policy as it was read, to be sent back. */
function policyInputOf(record: CloudflareAccessPolicyRecord): CloudflareAccessPolicyInput {
  const { id: _id, reusable: _reusable, ...input } = record;
  void _id;
  void _reusable;
  return input;
}

/** The policy as it is at Cloudflare with `changes` made to it. Only what `changes` names is checked and touched. */
export function applyAccessPolicyChanges(
  current: CloudflareAccessPolicyRecord,
  changes: CloudflareAccessPolicyChanges,
): CloudflareAccessPolicyInput {
  // The parts that aren't changed may use kinds of rules GoodVibes doesn't know; these stand-ins keep them out of the check.
  const checked = validateAccessPolicyInput({
    name: changes.name ?? 'unchanged',
    decision: changes.decision ?? 'allow',
    precedence: changes.precedence,
    include: changes.include ?? [{ any_valid_service_token: {} }],
    exclude: changes.exclude,
    require: changes.require,
    sessionDuration: changes.sessionDuration,
  });
  const kept = policyInputOf(current);
  const include = changes.include !== undefined ? checked.include : current.include;
  return {
    ...kept,
    ...(changes.name !== undefined ? { name: checked.name } : {}),
    ...(changes.decision !== undefined ? { decision: checked.decision } : {}),
    ...(changes.precedence !== undefined ? { precedence: checked.precedence } : {}),
    include: changes.allowedEmails !== undefined ? withAllowedEmails(include, changes.allowedEmails) : include,
    ...(changes.exclude !== undefined ? { exclude: checked.exclude ?? [] } : {}),
    ...(changes.require !== undefined ? { require: checked.require ?? [] } : {}),
    ...(checked.sessionDuration ? { sessionDuration: checked.sessionDuration } : {}),
  };
}

/** `before` are the apps that guard the same name already. */
const makeAccessApp = async (
  client: CloudflareApiClient,
  accountId: string,
  input: CloudflareAccessAppInput,
  before: readonly CloudflareAccessAppRecord[],
): Promise<CloudflareAccessAppRecord> => {
  const domain = assertValidAccessDomain(input.domain);
  return makeOnce({
    what: `Access application for ${shownAccessDomain(domain)}`,
    make: () => client.createAccessApplication(accountId, input),
    find: async () => {
      const apps = await client.listAccessApplications(accountId, { domain });
      return onlyNew(apps.filter((app) => normalizeAccessDomain(app.domain) === domain), before, cleanString(input.name));
    },
  });
};

/** `before` are the policies that the app has already. */
const makeAccessPolicy = async (
  client: CloudflareApiClient,
  accountId: string,
  appId: string,
  input: CloudflareAccessPolicyInput,
  before: readonly CloudflareAccessPolicyRecord[],
): Promise<CloudflareAccessPolicyRecord> =>
  makeOnce({
    what: `Access policy "${input.name}"`,
    make: () => client.createAccessPolicy(accountId, appId, input),
    find: async () => onlyNew(await client.listAccessPolicies(accountId, appId), before, input.name),
  });

export interface CloudflareEarlierAccessApp {
  readonly app: CloudflareAccessAppRecord;
  /** With all of their settings (`readAccessPolicies`). */
  readonly policies: readonly CloudflareAccessPolicyRecord[];
}

/**
 * `wanted` and the policies of the app before it, in the order those had: whom an earlier one keeps out, a later one must
 * not let in. One of `wanted` counts in place of an earlier one of its name.
 */
function withEarlierPolicies(
  wanted: readonly CloudflareAccessPolicyInput[],
  earlier: readonly CloudflareAccessPolicyRecord[],
  isDropped: (policy: CloudflareAccessPolicyRecord) => boolean,
): readonly (CloudflareAccessPolicyInput | CloudflareAccessPolicyRecord)[] {
  const nameOf = ({ name }: CloudflareAccessPolicyInput): string => name.trim().toLowerCase();
  const names = new Set(wanted.map(nameOf));
  const inOrder = new Set<CloudflareAccessPolicyInput | CloudflareAccessPolicyRecord>();
  for (const policy of [...earlier].sort((a, b) => (a.precedence ?? 0) - (b.precedence ?? 0))) {
    const instead = names.has(nameOf(policy)) ? wanted.find((one) => nameOf(one) === nameOf(policy)) : policy;
    if (instead && !(instead === policy && isDropped(policy))) inOrder.add(instead);
  }
  for (const policy of wanted) inOrder.add(policy);
  return [...inOrder].map((policy, at) => ({ ...policy, precedence: at + 1 }));
}

export class CloudflareAccessManager {
  constructor(private readonly client: CloudflareApiClient) {}

  async listApps(accountId: string, domain?: string): Promise<CloudflareAccessAppRecord[]> {
    return this.client.listAccessApplications(accountId, domain ? { domain } : undefined);
  }

  async getApp(accountId: string, appId: string): Promise<CloudflareAccessAppRecord> {
    return this.client.getAccessApplication(accountId, appId);
  }

  async createApp(accountId: string, input: CloudflareAccessAppInput): Promise<{
    readonly app: CloudflareAccessAppRecord;
    readonly policies: readonly CloudflareAccessPolicyRecord[];
  }> {
    const validatedPolicies = (input.policies ?? []).map((p) => validateAccessPolicyInput(p));
    const app = await makeAccessApp(this.client, accountId, input, await this.client.listAccessApplications(accountId, { domain: input.domain }));
    try {
      const createdPolicies: CloudflareAccessPolicyRecord[] = [];
      for (const policy of validatedPolicies) {
        createdPolicies.push(await makeAccessPolicy(this.client, accountId, app.id, policy, createdPolicies));
      }
      return { app, policies: createdPolicies };
    } catch (err) {
      const isGone = await this.client.deleteAccessApplication(accountId, app.id).then(() => true, () => false);
      if (isGone || !(err instanceof CloudflareControlPlaneError)) throw err;
      throw new CloudflareControlPlaneError(
        `${saidBy(err)}. The Access application for ${app.domain} was made without all of its policies and may still be there: delete it.`,
        err.code,
        err.status,
      );
    }
  }

  async updateApp(accountId: string, appId: string, changes: CloudflareAccessAppChanges): Promise<CloudflareAccessAppRecord> {
    return this.client.changeAccessApplication(accountId, appId, changes);
  }

  async deleteApp(accountId: string, appId: string): Promise<void> {
    await this.client.deleteAccessApplication(accountId, appId);
  }

  async listPolicies(accountId: string, appId: string): Promise<CloudflareAccessPolicyRecord[]> {
    return this.client.listAccessPolicies(accountId, appId);
  }

  async createPolicy(accountId: string, appId: string, input: CloudflareAccessPolicyInput): Promise<CloudflareAccessPolicyRecord> {
    const validated = validateAccessPolicyInput(input);
    return makeAccessPolicy(this.client, accountId, appId, validated, await this.client.readAccessPolicies(accountId, appId));
  }

  async updatePolicy(
    accountId: string,
    appId: string,
    policyId: string,
    changes: CloudflareAccessPolicyChanges,
  ): Promise<CloudflareAccessPolicyRecord> {
    const current = await this.client.readAccessPolicy(accountId, appId, policyId);
    return this.client.updateAccessPolicy(accountId, appId, policyId, applyAccessPolicyChanges(current, changes), current);
  }

  async deletePolicy(accountId: string, appId: string, policyId: string): Promise<{ readonly usedByOtherApps: number }> {
    return this.client.deleteAccessPolicy(accountId, appId, policyId);
  }

  /**
   * Ensure a GoodVibes-managed Access Application protects `domain`.
   * Foreign Access Applications (whose `name !== appName`) and applications protecting a
   * different domain are NEVER mutated in place so we never lock out existing operators or
   * strip Zero Trust Access from another live hostname.
   *
   * Of the policies of the app only those GoodVibes made are changed or deleted. Every other one belongs to the user.
   */
  async ensureManagedApp(
    accountId: string,
    input: {
      readonly domain: string;
      readonly appId?: string | undefined;
      readonly appName?: string | undefined;
      readonly policies?: readonly CloudflareAccessPolicyInput[] | undefined;
      /** The policies GoodVibes made for this app earlier. */
      readonly ownPolicyIds?: readonly string[] | undefined;
      /** Whether one of GoodVibes' own policies that `policies` doesn't name anymore goes. */
      readonly dropsPolicy?: ((policy: CloudflareAccessPolicyRecord) => boolean) | undefined;
      readonly prefetchedApp?: CloudflareAccessAppRecord | null | undefined;
      /** The app that this one takes the place of. Who got in there gets in here too, as far as `policies` and `dropsPolicy` say nothing else. */
      readonly earlier?: CloudflareEarlierAccessApp | undefined;
      /** Told as soon as the app is there. It deletes the app when something fails afterwards. */
      readonly onAppCreated?: ((app: CloudflareAccessAppRecord) => void) | undefined;
    },
  ): Promise<{
    readonly app?: CloudflareAccessAppRecord | undefined;
    /** GoodVibes' own policies of the app. */
    readonly policies: readonly CloudflareAccessPolicyRecord[];
    readonly skippedForeignApp?: CloudflareAccessAppRecord | undefined;
    readonly created: boolean;
    readonly appMutated?: boolean | undefined;
    readonly previousApp?: CloudflareAccessAppRecord | undefined;
    readonly previousPolicies?: CloudflareAccessPoliciesBefore | undefined;
  }> {
    const domain = assertValidHostname(input.domain);
    /** As the apps have it that are read. */
    const shown = shownHostname(domain);
    const appName = cleanString(input.appName) || ACCESS_APP_NAME;
    const validatedPolicies = (input.policies ?? []).map((p) => validateAccessPolicyInput(p));
    const seenPolicyNames = new Set<string>();
    for (const policy of validatedPolicies) {
      const normalizedName = policy.name.trim().toLowerCase();
      if (seenPolicyNames.has(normalizedName)) {
        throw new CloudflareControlPlaneError(
          `Two rules for who gets in have the name "${policy.name}". Give one of them another name.`,
          'CLOUDFLARE_DUPLICATE_ACCESS_POLICY',
          400,
        );
      }
      seenPolicyNames.add(normalizedName);
    }

    let app: CloudflareAccessAppRecord | undefined;
    let created = false;
    let appMutated = false;
    let previousApp: CloudflareAccessAppRecord | undefined;
    let previousPolicies: readonly CloudflareAccessPolicyRecord[] | undefined;

    if (input.appId) {
      const existingApp =
        input.prefetchedApp !== undefined && input.prefetchedApp !== null && input.prefetchedApp.id === input.appId
          ? input.prefetchedApp
          : await this.client.getAccessApplication(accountId, input.appId);
      if (existingApp.name !== appName) {
        return { policies: [], skippedForeignApp: existingApp, created: false };
      }
      const existingDomain = normalizeHostname(existingApp.domain);
      if (!existingDomain || existingDomain !== domain) {
        throw new CloudflareControlPlaneError(
          signInIsForAnother(existingApp.domain, shown),
          'CLOUDFLARE_ACCESS_APP_DOMAIN_MISMATCH',
          409,
        );
      }
      previousApp = existingApp;
      previousPolicies = await this.client.readAccessPolicies(accountId, existingApp.id);
      if (existingApp.name === appName && existingApp.domain === shown) {
        // Skip redundant PUT when name and domain already match so custom Access app
        // attributes (session_duration, type, allowed_idps, etc.) are never silently reset.
        app = existingApp;
      } else {
        previousApp = await this.client.readAccessApplication(accountId, existingApp.id);
        app = await this.client.changeAccessApplication(accountId, existingApp.id, { name: appName, domain });
        appMutated = true;
      }
    } else {
      const match =
        input.prefetchedApp !== undefined
          ? (input.prefetchedApp ?? undefined)
          : (await this.client.listAccessApplications(accountId, { domain })).find(
              (a) => normalizeHostname(a.domain) === domain,
            );
      if (match && match.name !== appName) {
        return { policies: [], skippedForeignApp: match, created: false };
      }
      if (match) {
        const matchDomain = normalizeHostname(match.domain);
        if (!matchDomain || matchDomain !== domain) {
          throw new CloudflareControlPlaneError(
            signInIsForAnother(match.domain, shown),
            'CLOUDFLARE_ACCESS_APP_DOMAIN_MISMATCH',
            409,
          );
        }
        previousApp = match;
        previousPolicies = await this.client.readAccessPolicies(accountId, match.id);
        if (match.name === appName && match.domain === shown) {
          app = match;
        } else {
          previousApp = await this.client.readAccessApplication(accountId, match.id);
          app = await this.client.changeAccessApplication(accountId, match.id, { name: appName, domain });
          appMutated = true;
        }
      } else {
        const { sessionDuration, allowedIdps, autoRedirectToIdentity } = input.earlier?.app ?? {};
        app = await makeAccessApp(this.client, accountId, { name: appName, domain, sessionDuration, allowedIdps, autoRedirectToIdentity }, []);
        created = true;
        input.onAppCreated?.(app);
      }
    }

    const existingPolicies = previousPolicies ?? [];
    const changedIds = new Set<string>();
    const ownIds = new Set(input.ownPolicyIds ?? []);
    const isOwn = (p: CloudflareAccessPolicyRecord): boolean => ownIds.has(p.id) || GOODVIBES_POLICY_NAMES.has(p.name);
    const { earlier } = input;
    const wantedPolicies = earlier
      ? withEarlierPolicies(validatedPolicies, earlier.policies, (p) => isOwn(p) && input.dropsPolicy?.(p) === true)
      : validatedPolicies;
    const before: CloudflareAccessPoliciesBefore = {
      policies: existingPolicies,
      changedIds,
      madeNames: new Set(wantedPolicies.map((p) => p.name)),
    };
    try {
      const ensuredPolicies: CloudflareAccessPolicyRecord[] = [];
      const madePolicies: CloudflareAccessPolicyRecord[] = [];
      const shared: CloudflareAccessPolicyRecord[] = [];
      const places = new Set(existingPolicies.map((p) => p.precedence));
      for (const desired of wantedPolicies) {
        const fromEarlier = 'id' in desired ? desired : undefined;
        const isUsersOwn = fromEarlier !== undefined && !isOwn(fromEarlier);
        if (isUsersOwn && existingPolicies.some((p) => p.id === fromEarlier.id || (!isOwn(p) && p.name === fromEarlier.name))) continue;
        const matchPolicy = isUsersOwn
          ? undefined
          : existingPolicies.find((p) => isOwn(p) && !changedIds.has(p.id) && p.name === desired.name);
        // Every policy of an app has a place of its own, so one that is taken is left to the policy that has it.
        const { precedence, ...settings } = fromEarlier ? policyInputOf(fromEarlier) : desired;
        const wanted = matchPolicy && GOODVIBES_POLICY_NAMES.has(desired.name) ? undefined : precedence;
        const isFree = wanted !== undefined && (!places.has(wanted) || matchPolicy?.precedence === wanted);
        const place = wanted === undefined || isFree ? wanted : Math.max(...[...places].map((p) => p ?? 0)) + 1;
        if (fromEarlier && await this.client.isReusable(accountId, fromEarlier)) {
          const sharedPolicy = { ...fromEarlier, precedence: place ?? matchPolicy?.precedence };
          shared.push(sharedPolicy);
          if (!isUsersOwn) ensuredPolicies.push(sharedPolicy);
          places.add(place);
        } else if (matchPolicy) {
          changedIds.add(matchPolicy.id);
          ensuredPolicies.push(
            await this.client.updateAccessPolicy(
              accountId,
              app.id,
              matchPolicy.id,
              { ...(fromEarlier ? { precedence: matchPolicy.precedence } : policyInputOf(matchPolicy)), ...settings, ...(isFree ? { precedence: wanted } : {}) },
              matchPolicy,
            ),
          );
          if (isFree) places.add(wanted);
        } else {
          const made = await makeAccessPolicy(
            this.client,
            accountId,
            app.id,
            { ...settings, ...(place !== undefined ? { precedence: place } : {}) },
            [...existingPolicies, ...madePolicies],
          );
          madePolicies.push(made);
          if (!isUsersOwn) ensuredPolicies.push(made);
          places.add(place);
        }
      }
      if (shared.length > 0) await this.client.addReusablePolicies(accountId, app.id, shared);
      for (const other of existingPolicies) {
        if (!other.id || changedIds.has(other.id) || !isOwn(other) || ensuredPolicies.some(({ id }) => id === other.id)) continue;
        // Who got in at this name once, and no longer at the earlier one, doesn't get in again.
        if (!earlier && !input.dropsPolicy?.(other)) {
          ensuredPolicies.push(other);
          continue;
        }
        changedIds.add(other.id);
        try {
          await this.client.deleteAccessPolicy(accountId, app.id, other.id, other);
        } catch (delErr) {
          if (!(delErr instanceof CloudflareControlPlaneError && delErr.status === 404)) {
            throw delErr;
          }
        }
      }
      return {
        app,
        policies: ensuredPolicies,
        created,
        appMutated,
        ...(!created && previousApp ? { previousApp, previousPolicies: before } : {}),
      };
    } catch (err) {
      if (created) {
        if (!input.onAppCreated) await this.client.deleteAccessApplication(accountId, app.id).catch(() => {});
      } else if (previousApp) {
        await restoreAccessApplicationState(this.client, accountId, previousApp, before, {
          restoreApp: appMutated,
        }).catch(() => {});
      }
      throw err;
    }
  }
}

export const signInIsForAnother = (domain: string | undefined, wanted: string): string =>
  `The sign-in at Cloudflare is for ${shownHostname(domain) || 'another name'} and is not changed over to ${wanted}. Choose one that is for ${wanted}, or leave its ID empty for a new one.`;

/** The policies of an Access app before GoodVibes changed some of them, and which ones those are. */
export interface CloudflareAccessPoliciesBefore {
  readonly policies: readonly CloudflareAccessPolicyRecord[];
  /** The ones GoodVibes changed or deleted. Only these are put back. */
  readonly changedIds: ReadonlySet<string>;
  /** The names GoodVibes gave: a policy with one of them that wasn't there before was made by GoodVibes. */
  readonly madeNames: ReadonlySet<string>;
}

/**
 * Restore a previously mutated Cloudflare Access application and the policies GoodVibes changed in it to their prior
 * state. A policy of the user's own is not touched, also not one that was made in the meantime.
 */
export async function restoreAccessApplicationState(
  client: CloudflareApiClient,
  accountId: string,
  previousApp: CloudflareAccessAppRecord,
  before: CloudflareAccessPoliciesBefore,
  options?: { readonly restoreApp?: boolean | undefined },
): Promise<void> {
  const errors: string[] = [];
  if (options?.restoreApp !== false) {
    const previousType = pickPreservedAccessAppType(previousApp.type);
    try {
      await client.updateAccessApplication(accountId, previousApp.id, {
        name: previousApp.name,
        domain: previousApp.domain,
        ...(previousType ? { type: previousType } : {}),
        ...(previousApp.sessionDuration ? { sessionDuration: previousApp.sessionDuration } : {}),
        ...(previousApp.allowedIdps ? { allowedIdps: previousApp.allowedIdps } : {}),
        ...(previousApp.autoRedirectToIdentity !== undefined
          ? { autoRedirectToIdentity: previousApp.autoRedirectToIdentity }
          : {}),
        ...(previousApp.otherSettings ? { otherSettings: previousApp.otherSettings } : {}),
      });
    } catch (err) {
      errors.push(`its settings: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const currentPolicies = await client.listAccessPolicies(accountId, previousApp.id);
  // First what GoodVibes made goes, so that the places of the policies that come back are free.
  for (const current of currentPolicies) {
    if (!current.id || !before.madeNames.has(current.name) || before.policies.some((p) => p.id === current.id)) continue;
    try {
      await client.deleteAccessPolicy(accountId, previousApp.id, current.id, current);
    } catch (delErr) {
      if (!(delErr instanceof CloudflareControlPlaneError && delErr.status === 404)) {
        errors.push(
          `the new rule "${current.name}" is still there: ${delErr instanceof Error ? delErr.message : String(delErr)}`,
        );
      }
    }
  }

  for (const prev of before.policies) {
    if (!before.changedIds.has(prev.id)) continue;
    const current = currentPolicies.find((p) => p.id === prev.id);
    try {
      if (current) {
        await client.updateAccessPolicy(accountId, previousApp.id, prev.id, policyInputOf(prev), {
          ...(prev.reusable !== undefined ? { reusable: prev.reusable } : {}),
          precedence: current.precedence,
        });
      } else {
        await makeAccessPolicy(client, accountId, previousApp.id, policyInputOf(prev), currentPolicies);
      }
    } catch (err) {
      errors.push(`the rule "${prev.name}" ${current ? 'is still changed' : 'is missing'}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (errors.length > 0) {
    throw new CloudflareControlPlaneError(
      `The sign-in for ${shownHostname(previousApp.domain)} is not wholly as it was: ${errors.map((error) => error.replace(/\.$/, '')).join('; ')}.`,
      'CLOUDFLARE_ACCESS_RESTORE_FAILED',
      502,
    );
  }
}

// ---------------------------------------------------------------------------
// Real Cryptographic Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`) Verifier
// ---------------------------------------------------------------------------

interface CachedJwksEntry {
  readonly keysByKid: ReadonlyMap<
    string,
    { readonly key: KeyObject; readonly alg?: string | undefined; readonly kty: string; readonly crv?: string | undefined }
  >;
  readonly fetchedAt: number;
  readonly expiresAt: number;
}

interface ParsedJwtHeader {
  readonly alg: string;
  readonly kid: string;
  readonly typ?: string | undefined;
}

interface ParsedJwtPayload {
  readonly iss?: unknown;
  readonly aud?: unknown;
  readonly sub?: unknown;
  readonly email?: unknown;
  readonly common_name?: unknown;
  readonly exp?: unknown;
  readonly nbf?: unknown;
  readonly iat?: unknown;
  readonly type?: unknown;
  readonly country?: unknown;
  readonly identity_nonce?: unknown;
}

function decodeBase64UrlToBuffer(segment: string, label: string): Buffer {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new CloudflareControlPlaneError(`Malformed base64url in JWT ${label}`, 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
  }
  return Buffer.from(segment, 'base64url');
}

function parseJsonSegment<T>(segment: string, label: string): T {
  const buf = decodeBase64UrlToBuffer(segment, label);
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as T;
  } catch {
    throw new CloudflareControlPlaneError(`Malformed JSON in JWT ${label}`, 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
  }
}

export interface CloudflareAccessJwtVerifierOptions {
  readonly fetchImpl?: CloudflareFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly jwksTtlMs?: number | undefined;
  readonly minRefreshIntervalMs?: number | undefined;
  readonly nowFn?: (() => number) | undefined;
  /** Ends every request, also those under way. */
  readonly stop?: AbortSignal | undefined;
}

/**
 * Cryptographic verifier for Cloudflare Access `Cf-Access-Jwt-Assertion` tokens:
 * - Strictly pins JWKS fetches to `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`
 * - Uses `@goodvibes/sandbox` DNS-pinned HTTPS requests (`requestPublic`)
 * - Rejects redirects, oversized JWKS responses, `alg: none`, symmetric algorithms (`HS*`),
 *   untrusted issuers, audience mismatch, expired `exp`, not-yet-valid `nbf`, and invalid signatures
 * - Supports RS256 and ES256 (IEEE P1363 signature encoding per RFC 7515) via `node:crypto`
 * - Caches JWKS per team domain with TTL and rate-limited unknown-`kid` refresh
 */
export class CloudflareAccessJwtVerifier {
  private readonly fetchImpl: CloudflareFetchLike;
  private readonly dnsLookupFn: DnsLookupFn | undefined;
  private readonly jwksTtlMs: number;
  private readonly minRefreshIntervalMs: number;
  private readonly nowFn: () => number;
  private readonly stop: AbortSignal | undefined;
  private readonly jwksCache = new Map<string, CachedJwksEntry>();
  private readonly inFlightJwks = new Map<string, Promise<CachedJwksEntry>>();
  private cacheGen = 0;

  constructor(options?: CloudflareAccessJwtVerifierOptions) {
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.dnsLookupFn = options?.dnsLookupFn;
    this.jwksTtlMs =
      options?.jwksTtlMs !== undefined && Number.isFinite(options.jwksTtlMs) && options.jwksTtlMs > 0
        ? Math.max(1_000, Math.floor(options.jwksTtlMs))
        : DEFAULT_ACCESS_JWKS_TTL_MS;
    this.minRefreshIntervalMs =
      options?.minRefreshIntervalMs !== undefined
      && Number.isFinite(options.minRefreshIntervalMs)
      && options.minRefreshIntervalMs > 0
        ? Math.max(1_000, Math.floor(options.minRefreshIntervalMs))
        : DEFAULT_ACCESS_JWKS_MIN_REFRESH_INTERVAL_MS;
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.stop = options?.stop;
  }

  clearCache(): void {
    this.cacheGen += 1;
    this.jwksCache.clear();
    this.inFlightJwks.clear();
  }

  private async fetchJwks(teamDomain: string): Promise<CachedJwksEntry> {
    const normalizedDomain = assertValidAccessTeamDomain(teamDomain);
    const existing = this.inFlightJwks.get(normalizedDomain);
    if (existing) return existing;

    const gen = this.cacheGen;
    const promise = this.fetchJwksUncoalesced(normalizedDomain, gen).finally(() => {
      if (this.inFlightJwks.get(normalizedDomain) === promise) {
        this.inFlightJwks.delete(normalizedDomain);
      }
    });
    this.inFlightJwks.set(normalizedDomain, promise);
    return promise;
  }

  private async fetchJwksUncoalesced(normalizedDomain: string, gen: number): Promise<CachedJwksEntry> {
    const certsUrl = `https://${normalizedDomain}/cdn-cgi/access/certs`;
    const verifiedUrl = assertSafePublicHttpsUrl(certsUrl);
    if (normalizeHostname(verifiedUrl.hostname) !== normalizedDomain) {
      throw new CloudflareControlPlaneError(`"${normalizedDomain}" is not the address of a team at Cloudflare.`, 'CLOUDFLARE_ACCESS_JWKS_ERROR', 502);
    }
    const unread = (why: string, code = 'CLOUDFLARE_ACCESS_JWKS_ERROR'): CloudflareControlPlaneError => new CloudflareControlPlaneError(
      `GoodVibes can't check a sign-in of Cloudflare, because it did not get the keys for it from ${shownHostname(normalizedDomain)}: ${why.replace(/\.$/, '')}.`,
      code,
      502,
    );

    let resp: Response | undefined;
    try {
      const { fetchImpl, dnsLookupFn, stop } = this;
      resp = await requestPublic('Cloudflare', verifiedUrl, { method: 'GET', headers: { accept: 'application/json' } }, { fetchImpl, dnsLookupFn, stop });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw unread('it is sent on to another address, which it does not follow. Check the name of your team at Cloudflare.', 'CLOUDFLARE_ACCESS_JWKS_REDIRECT');
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        if (resp.status === 404) throw unread('there is no such team at Cloudflare.');
        // No key goes along with this request, so none can be wrong.
        throw unread(resp.status === 401 || resp.status === 403 ? 'Cloudflare refused the request.' : refusal('Cloudflare', resp.status).message);
      }

      const doc = await readBoundedJsonStrict(resp, MAX_ACCESS_JWKS_BYTES, 'Cloudflare') as { keys?: unknown };
      if (!doc || typeof doc !== 'object' || !Array.isArray(doc.keys)) {
        throw unread('there are none in what it sent. Try again later.');
      }

      const keysByKid = new Map<
        string,
        { readonly key: KeyObject; readonly alg?: string | undefined; readonly kty: string; readonly crv?: string | undefined }
      >();
      for (const rawKey of doc.keys) {
        if (!rawKey || typeof rawKey !== 'object' || Array.isArray(rawKey)) continue;
        const jwk = rawKey as Record<string, unknown>;
        const kid = typeof jwk['kid'] === 'string' ? jwk['kid'].trim() : '';
        const kty = typeof jwk['kty'] === 'string' ? jwk['kty'].trim() : '';
        const alg = typeof jwk['alg'] === 'string' ? jwk['alg'].trim() : undefined;
        const use = typeof jwk['use'] === 'string' ? jwk['use'].trim() : undefined;
        const crv = typeof jwk['crv'] === 'string' ? jwk['crv'].trim() : undefined;
        if (!kid || (kty !== 'RSA' && kty !== 'EC')) continue;
        if (kty === 'EC' && crv !== 'P-256') continue;
        if (use && use !== 'sig') continue;
        if (alg && !ALLOWED_JWT_ALGS.has(alg)) continue;
        try {
          const jwkKey: JsonWebKeyInput['key'] = kty === 'RSA'
            ? {
                kty,
                ...(typeof jwk['n'] === 'string' ? { n: jwk['n'] } : {}),
                ...(typeof jwk['e'] === 'string' ? { e: jwk['e'] } : {}),
              }
            : {
                kty,
                ...(crv ? { crv } : {}),
                ...(typeof jwk['x'] === 'string' ? { x: jwk['x'] } : {}),
                ...(typeof jwk['y'] === 'string' ? { y: jwk['y'] } : {}),
              };
          const publicKey = createPublicKey({
            key: jwkKey,
            format: 'jwk',
          });
          keysByKid.set(kid, {
            key: publicKey,
            ...(alg ? { alg } : {}),
            kty,
            ...(crv ? { crv } : {}),
          });
        } catch {
          // Ignore individual malformed JWK entries; verification will fail closed if kid is missing
        }
      }

      const now = this.nowFn();
      const entry: CachedJwksEntry = {
        keysByKid,
        fetchedAt: now,
        expiresAt: now + this.jwksTtlMs,
      };
      if (gen === this.cacheGen) {
        if (this.jwksCache.has(normalizedDomain)) {
          this.jwksCache.delete(normalizedDomain);
        } else {
          while (this.jwksCache.size >= MAX_JWKS_CACHE_ENTRIES) {
            const oldestKey = this.jwksCache.keys().next().value;
            if (oldestKey === undefined) break;
            this.jwksCache.delete(oldestKey);
          }
        }
        this.jwksCache.set(normalizedDomain, entry);
      }
      return entry;
    } catch (err) {
      if (resp) {
        await resp.body?.cancel().catch(() => {});
      }
      if (err instanceof CloudflareControlPlaneError) throw err;
      throw unread(redactLocalText(err instanceof Error ? err.message : String(err)));
    }
  }

  private async resolveKeyForKid(
    teamDomain: string,
    kid: string,
  ): Promise<{ readonly key: KeyObject; readonly alg?: string | undefined; readonly kty: string; readonly crv?: string | undefined }> {
    const safeKid = redactLocalText(kid.slice(0, 128));
    const now = this.nowFn();
    const cached = this.jwksCache.get(teamDomain);
    if (cached && now < cached.expiresAt) {
      const hit = cached.keysByKid.get(kid);
      if (hit) return hit;
      // Unknown kid: allow forced refresh only if outside refresh cooldown
      if (now - cached.fetchedAt < this.minRefreshIntervalMs) {
        throw new CloudflareControlPlaneError(`Unknown Cloudflare Access JWT key id "${safeKid}"`, 'CLOUDFLARE_ACCESS_JWT_UNKNOWN_KID', 401);
      }
    }
    const fresh = await this.fetchJwks(teamDomain);
    const hit = fresh.keysByKid.get(kid);
    if (!hit) {
      throw new CloudflareControlPlaneError(`Unknown Cloudflare Access JWT key id "${safeKid}"`, 'CLOUDFLARE_ACCESS_JWT_UNKNOWN_KID', 401);
    }
    return hit;
  }

  async verifyJwt(
    jwt: string,
    options: CloudflareAccessJwtVerifyOptions,
  ): Promise<CloudflareAccessJwtVerifyResult> {
    const token = cleanString(jwt);
    if (!token || token.length > MAX_JWT_CHARS) {
      throw new CloudflareControlPlaneError('Cloudflare Access JWT is missing or exceeds size limit', 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
    }

    const teamDomain = assertValidAccessTeamDomain(options.teamDomain);
    const expectedAud = cleanString(options.expectedAud);
    if (!expectedAud) {
      throw new CloudflareControlPlaneError('Expected Cloudflare Access application AUD tag is required', 'CLOUDFLARE_ACCESS_AUD_REQUIRED', 400);
    }

    if (
      options.clockSkewSeconds !== undefined
      && (!Number.isFinite(options.clockSkewSeconds) || options.clockSkewSeconds < 0 || options.clockSkewSeconds > 300)
    ) {
      throw new CloudflareControlPlaneError(
        'Cloudflare Access JWT clockSkewSeconds must be a finite number between 0 and 300',
        'CLOUDFLARE_ACCESS_JWT_INVALID_OPTIONS',
        400,
      );
    }
    if (options.nowMs !== undefined && !Number.isFinite(options.nowMs)) {
      throw new CloudflareControlPlaneError(
        'Cloudflare Access JWT nowMs must be a finite number',
        'CLOUDFLARE_ACCESS_JWT_INVALID_OPTIONS',
        400,
      );
    }

    const parts = token.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new CloudflareControlPlaneError('Malformed Cloudflare Access JWT structure', 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
    }
    const [headerB64, payloadB64, sigB64] = parts;

    const rawHeader = parseJsonSegment<Record<string, unknown>>(headerB64, 'header');
    if (rawHeader['crit'] !== undefined) {
      throw new CloudflareControlPlaneError(
        'Cloudflare Access JWT contains unsupported critical header extension (crit)',
        'CLOUDFLARE_ACCESS_JWT_INVALID',
        401,
      );
    }
    const alg = typeof rawHeader['alg'] === 'string' ? rawHeader['alg'] : '';
    const kid = typeof rawHeader['kid'] === 'string' ? rawHeader['kid'].trim() : '';
    if (!ALLOWED_JWT_ALGS.has(alg)) {
      throw new CloudflareControlPlaneError(
        `Rejected unsupported Cloudflare Access JWT algorithm "${redactLocalText(alg || 'missing')}"`,
        'CLOUDFLARE_ACCESS_JWT_ALG_REJECTED',
        401,
      );
    }
    if (!kid) {
      throw new CloudflareControlPlaneError('Cloudflare Access JWT header missing kid', 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
    }
    const header: ParsedJwtHeader = {
      alg,
      kid,
      ...(typeof rawHeader['typ'] === 'string' ? { typ: rawHeader['typ'] } : {}),
    };

    const payload = parseJsonSegment<ParsedJwtPayload>(payloadB64, 'payload');
    const signature = decodeBase64UrlToBuffer(sigB64, 'signature');
    if (signature.byteLength === 0) {
      throw new CloudflareControlPlaneError('Cloudflare Access JWT signature is empty', 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
    }

    // Resolve JWK and verify cryptographic signature BEFORE trusting claims
    const keyEntry = await this.resolveKeyForKid(teamDomain, header.kid);
    if (keyEntry.alg && keyEntry.alg !== header.alg) {
      throw new CloudflareControlPlaneError(
        `JWT algorithm "${header.alg}" does not match JWK algorithm "${keyEntry.alg}"`,
        'CLOUDFLARE_ACCESS_JWT_ALG_MISMATCH',
        401,
      );
    }
    if (header.alg === 'RS256' && keyEntry.kty !== 'RSA') {
      throw new CloudflareControlPlaneError('RS256 JWT requires an RSA JWK', 'CLOUDFLARE_ACCESS_JWT_KEY_MISMATCH', 401);
    }
    if (header.alg === 'ES256' && (keyEntry.kty !== 'EC' || keyEntry.crv !== 'P-256')) {
      throw new CloudflareControlPlaneError('ES256 JWT requires a P-256 EC JWK', 'CLOUDFLARE_ACCESS_JWT_KEY_MISMATCH', 401);
    }
    if (header.alg === 'ES256' && signature.byteLength !== 64) {
      throw new CloudflareControlPlaneError(
        'ES256 JWT signature must be exactly 64 bytes (IEEE P1363)',
        'CLOUDFLARE_ACCESS_JWT_INVALID',
        401,
      );
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
    const verified = header.alg === 'ES256'
      ? cryptoVerify('sha256', signingInput, { key: keyEntry.key, dsaEncoding: 'ieee-p1363' }, signature)
      : cryptoVerify('sha256', signingInput, keyEntry.key, signature);

    if (!verified) {
      throw new CloudflareControlPlaneError('Cloudflare Access JWT signature verification failed', 'CLOUDFLARE_ACCESS_JWT_BAD_SIGNATURE', 401);
    }

    // Validate standard claims strictly
    const expectedIss = `https://${teamDomain}`;
    if (typeof payload.iss !== 'string' || payload.iss !== expectedIss) {
      throw new CloudflareControlPlaneError(
        `Cloudflare Access JWT issuer mismatch (expected "${expectedIss}")`,
        'CLOUDFLARE_ACCESS_JWT_ISS_MISMATCH',
        401,
      );
    }

    const audList: string[] = typeof payload.aud === 'string'
      ? [payload.aud]
      : Array.isArray(payload.aud) && payload.aud.every((a) => typeof a === 'string')
        ? (payload.aud as string[])
        : [];
    if (!audList.includes(expectedAud)) {
      throw new CloudflareControlPlaneError('Cloudflare Access JWT audience mismatch', 'CLOUDFLARE_ACCESS_JWT_AUD_MISMATCH', 401);
    }

    const clockSkew = options.clockSkewSeconds ?? DEFAULT_ACCESS_JWT_CLOCK_SKEW_SECONDS;
    const nowSec = (options.nowMs ?? this.nowFn()) / 1_000;
    if (!Number.isFinite(nowSec)) {
      throw new CloudflareControlPlaneError(
        'Cloudflare Access JWT verification clock returned a non-finite timestamp',
        'CLOUDFLARE_ACCESS_JWT_INVALID_OPTIONS',
        400,
      );
    }

    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      throw new CloudflareControlPlaneError('Cloudflare Access JWT missing numeric exp claim', 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
    }
    if (nowSec >= payload.exp + clockSkew) {
      throw new CloudflareControlPlaneError('Cloudflare Access JWT has expired', 'CLOUDFLARE_ACCESS_JWT_EXPIRED', 401);
    }

    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
        throw new CloudflareControlPlaneError('Cloudflare Access JWT has non-numeric nbf claim', 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
      }
      if (nowSec < payload.nbf - clockSkew) {
        throw new CloudflareControlPlaneError('Cloudflare Access JWT is not yet valid (nbf)', 'CLOUDFLARE_ACCESS_JWT_NOT_YET_VALID', 401);
      }
    }

    if (payload.iat !== undefined) {
      if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) {
        throw new CloudflareControlPlaneError('Cloudflare Access JWT has non-numeric iat claim', 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
      }
      if (payload.iat > nowSec + clockSkew) {
        throw new CloudflareControlPlaneError('Cloudflare Access JWT iat claim is in the future', 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
      }
    }

    const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
    const email = typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim() : undefined;
    const commonName = typeof payload.common_name === 'string' && payload.common_name.trim() ? payload.common_name.trim() : undefined;

    if (!sub && !email && !commonName) {
      throw new CloudflareControlPlaneError('Cloudflare Access JWT missing subject/identity claims', 'CLOUDFLARE_ACCESS_JWT_INVALID', 401);
    }

    const identity: CloudflareAccessIdentity = {
      sub: sub || commonName || email || '',
      ...(email ? { email } : {}),
      ...(commonName ? { commonName } : {}),
      iss: payload.iss,
      aud: audList,
      exp: payload.exp,
      ...(typeof payload.iat === 'number' ? { iat: payload.iat } : {}),
      ...(typeof payload.nbf === 'number' ? { nbf: payload.nbf } : {}),
      kid: header.kid,
      ...(typeof payload.type === 'string' ? { type: payload.type } : {}),
      ...(typeof payload.country === 'string' ? { country: payload.country } : {}),
      ...(typeof payload.identity_nonce === 'string' ? { identityNonce: payload.identity_nonce } : {}),
    };

    return { valid: true, identity };
  }
}

/** Extract `Cf-Access-Jwt-Assertion` from HTTP headers (optionally falling back to `CF_Authorization` cookie). */
export function extractAccessJwtFromHeaders(
  headers: Headers | Readonly<Record<string, string | undefined>>,
  options?: { readonly allowCookieFallback?: boolean | undefined },
): string | null {
  const readHeader = (name: string): string | null => {
    if (headers instanceof Headers) {
      const val = headers.get(name)?.trim() ?? '';
      return val || null;
    }
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower && typeof v === 'string' && v.trim()) return v.trim();
    }
    return null;
  };

  const assertion = readHeader('cf-access-jwt-assertion');
  if (assertion) return assertion;

  if (options?.allowCookieFallback) {
    const cookie = readHeader('cookie');
    if (cookie) {
      for (const part of cookie.split(';')) {
        const eq = part.indexOf('=');
        if (eq <= 0) continue;
        const name = part.slice(0, eq).trim();
        if (name === 'CF_Authorization') {
          const val = part.slice(eq + 1).trim();
          if (val) return val;
        }
      }
    }
  }
  return null;
}
