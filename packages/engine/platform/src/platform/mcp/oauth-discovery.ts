/**
 * MCP OAuth 2.1 Discovery, PKCE authorization helpers, RFC 7591 Dynamic Client
 * Registration, and daemon-scoped SecretStore token persistence.
 *
 * Implements:
 * - RFC 9728 Protected Resource Metadata (`WWW-Authenticate: Bearer resource_metadata="..."`
 *   with `/.well-known/oauth-protected-resource` path-aware and root fallbacks)
 * - RFC 8414 Authorization Server Metadata (`/.well-known/oauth-authorization-server`)
 *   with OpenID Connect Discovery (`/.well-known/openid-configuration`) fallbacks
 * - RFC 7591 Dynamic Client Registration (`registration_endpoint`)
 * - SSRF / private-host safety on every discovered metadata, authorization, token,
 *   and registration URL via `url-safety.ts` + `runtime/network/destination.ts`.
 */
import { createHash } from 'node:crypto';
import {
  DestinationRefusedError,
  checkDestination,
  classifyResolvedAddress,
  pinnedFetch,
  type HostResolver,
  type ResolvedAddress,
} from '../runtime/network/destination.js';
import { ownerDeliveryTargetProblem } from '../utils/url-safety.js';
import { isRecord } from '../utils/record-coerce.js';
import {
  createOAuthState,
  createPkceChallenge,
  createPkceVerifier,
  parseOAuthScopes,
  verifyOAuthCallbackIssuer,
} from '../runtime/auth/oauth-core.js';
import type { SecretsManager } from '../config/secrets.js';
import { isSecret } from '../security/secret.js';

/** SecretStore key prefix declared in `credential-scope-registry.ts` (daemon-needed). */
export const MCP_OAUTH_SECRET_KEY_PREFIX = 'GOODVIBES_MCP_OAUTH_';

const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const MAX_METADATA_BYTES = 1024 * 1024;
/** Cloud metadata IP in CGNAT space (Alibaba Cloud) refused alongside 169.254.169.254. */
const CGNAT_CLOUD_METADATA_IP = '100.100.100.200';

/** Raised when a discovered OAuth metadata, token, or registration URL violates SSRF/private-host safety. */
export class McpOAuthSsrfError extends Error {
  readonly code = 'MCP_OAUTH_SSRF_REFUSED';
  constructor(readonly url: string, readonly label: string, reason: string, options?: { readonly cause?: unknown }) {
    super(`MCP OAuth ${label} URL refused (${reason}): ${url}`, options);
    this.name = 'McpOAuthSsrfError';
  }
}

/** Parsed Bearer challenge from an HTTP 401 `WWW-Authenticate` header. */
export interface McpOAuthChallenge {
  readonly scheme: string;
  readonly resourceMetadataUrl?: string | undefined;
  readonly scope?: string | undefined;
  readonly realm?: string | undefined;
  readonly error?: string | undefined;
  readonly errorDescription?: string | undefined;
  readonly raw: string;
}

/** RFC 9728 OAuth Protected Resource Metadata document. */
export interface McpProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly scopes_supported?: readonly string[] | undefined;
  readonly bearer_methods_supported?: readonly string[] | undefined;
  readonly resource_documentation?: string | undefined;
}

/** RFC 8414 / OIDC Authorization Server Metadata document. */
export interface McpAuthorizationServerMetadata {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly registration_endpoint?: string | undefined;
  readonly revocation_endpoint?: string | undefined;
  readonly jwks_uri?: string | undefined;
  readonly scopes_supported?: readonly string[] | undefined;
  readonly response_types_supported?: readonly string[] | undefined;
  readonly grant_types_supported?: readonly string[] | undefined;
  readonly code_challenge_methods_supported?: readonly string[] | undefined;
  readonly token_endpoint_auth_methods_supported?: readonly string[] | undefined;
}

/** Structured, actionable discovery output for a 401 HTTP MCP server. */
export interface McpOAuthDiscoveryResult {
  readonly resourceUrl: string;
  readonly challenge?: McpOAuthChallenge | undefined;
  readonly resourceMetadataUrl: string;
  readonly resourceMetadata: McpProtectedResourceMetadata;
  readonly authorizationServerUrl: string;
  readonly authorizationServerMetadataUrl: string;
  readonly authorizationServer: McpAuthorizationServerMetadata;
  readonly pkceSupported: boolean;
  readonly supportsDynamicClientRegistration: boolean;
  readonly scopes: readonly string[];
}

export interface McpOAuthUrlSafetyOptions {
  /** Allow plain `http:` (only for explicitly approved local/private development or test hosts). Defaults to `false`. */
  readonly allowHttp?: boolean | undefined;
  /** Owner-approved private/loopback hostnames (e.g. `['127.0.0.1']` for local servers). Cloud metadata is never approved. */
  readonly approvedPrivateHosts?: readonly string[] | undefined;
  /** Injectable DNS resolver for destination checking. */
  readonly resolveHost?: HostResolver | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface McpOAuthDiscoveryOptions extends McpOAuthUrlSafetyOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

/** RFC 7591 Dynamic Client Registration request payload. */
export interface McpOAuthClientRegistrationRequest {
  readonly client_name: string;
  readonly redirect_uris: readonly string[];
  readonly grant_types?: readonly string[] | undefined;
  readonly response_types?: readonly string[] | undefined;
  readonly token_endpoint_auth_method?: string | undefined;
  readonly scope?: string | undefined;
}

/** RFC 7591 Dynamic Client Registration response payload. */
export interface McpOAuthClientRegistrationResponse {
  readonly client_id: string;
  readonly client_secret?: string | undefined;
  readonly client_id_issued_at?: number | undefined;
  readonly client_secret_expires_at?: number | undefined;
  readonly redirect_uris?: readonly string[] | undefined;
}

/** PKCE authorization request details for an MCP OAuth server. */
export interface McpOAuthPkceStart {
  readonly authorizationUrl: string;
  readonly state: string;
  readonly verifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: 'S256';
  readonly redirectUri: string;
  readonly resource: string;
  readonly issuer: string;
}

/** Stored OAuth token payload for an MCP server. */
export interface McpOAuthTokenRecord {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  readonly tokenType: string;
  readonly expiresAt?: number | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly issuer: string;
  readonly resource: string;
  readonly clientId: string;
  readonly updatedAt: number;
}

function optionalStringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

function optionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Parse a `WWW-Authenticate` header for a `Bearer` challenge and its parameters
 * (including RFC 9728 `resource_metadata="..."`, `scope`, `realm`, `error`, `error_description`).
 */
export function parseWwwAuthenticateBearer(header: string | null): McpOAuthChallenge | null {
  if (!header || !header.trim()) return null;
  const raw = header.trim();
  const bearerMatch = /(?:^|,\s*)bearer(?:\s+|$)/i.exec(raw);
  if (!bearerMatch) return null;

  const rest = raw.slice(bearerMatch.index + bearerMatch[0].length);
  const params = new Map<string, string>();
  let index = 0;

  while (index < rest.length) {
    while (index < rest.length && (rest[index] === ' ' || rest[index] === '\t' || rest[index] === ',')) {
      index += 1;
    }
    if (index >= rest.length) break;

    const nameStart = index;
    while (index < rest.length && /[A-Za-z0-9_!#$%&'*+.^`|~-]/.test(rest[index]!)) {
      index += 1;
    }
    const name = rest.slice(nameStart, index).toLowerCase();
    while (index < rest.length && (rest[index] === ' ' || rest[index] === '\t')) index += 1;

    // A token not followed by '=' begins the next auth-scheme challenge (e.g. `, Basic realm="..."`).
    if (rest[index] !== '=') break;
    index += 1;
    while (index < rest.length && (rest[index] === ' ' || rest[index] === '\t')) index += 1;

    let value = '';
    if (rest[index] === '"') {
      index += 1;
      while (index < rest.length) {
        const ch = rest[index]!;
        if (ch === '\\' && index + 1 < rest.length) {
          value += rest[index + 1]!;
          index += 2;
          continue;
        }
        if (ch === '"') {
          index += 1;
          break;
        }
        value += ch;
        index += 1;
      }
    } else {
      const valueStart = index;
      while (index < rest.length && rest[index] !== ',' && rest[index] !== ' ' && rest[index] !== '\t') {
        index += 1;
      }
      value = rest.slice(valueStart, index);
    }

    if (name && value) params.set(name, value);
  }

  const resourceMetadataUrl = params.get('resource_metadata');
  const scope = params.get('scope');
  const realm = params.get('realm');
  const error = params.get('error');
  const errorDescription = params.get('error_description');

  return {
    scheme: 'Bearer',
    ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
    ...(scope ? { scope } : {}),
    ...(realm ? { realm } : {}),
    ...(error ? { error } : {}),
    ...(errorDescription ? { errorDescription } : {}),
    raw,
  };
}

/** Result of validating an OAuth URL against SSRF rules, carrying pinned DNS answers for TOCTOU-free fetching. */
export interface CheckedOAuthUrl {
  readonly url: string;
  readonly addresses: readonly ResolvedAddress[];
}

function normalizeOAuthIdentifierUrl(rawUrl: string, allowQuery: boolean): string | null {
  if (!rawUrl || rawUrl !== rawUrl.trim() || /[\x00-\x20\x7f]/.test(rawUrl)) return null;
  if (rawUrl.includes('#') || rawUrl.includes('\\')) return null;
  if (!allowQuery && rawUrl.includes('?')) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.hash) return null;
  if (!allowQuery && parsed.search) return null;

  const beforeQuery = rawUrl.split('?', 1)[0] ?? rawUrl;
  const schemeEnd = beforeQuery.indexOf('://');
  const afterAuthority = schemeEnd >= 0 ? beforeQuery.indexOf('/', schemeEnd + 3) : -1;
  const rawPath = afterAuthority >= 0 ? beforeQuery.slice(afterAuthority) : '';
  if (rawPath) {
    for (const seg of rawPath.split('/')) {
      if (!seg) continue;
      if (/^(?:\.|%2e){1,2}$/i.test(seg)) return null;
      try {
        const decoded = decodeURIComponent(seg);
        if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) return null;
      } catch {
        return null;
      }
    }
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}${allowQuery ? parsed.search : ''}`;
}

/**
 * Validate a discovered OAuth URL (metadata, authorization server, token, or
 * registration endpoint) against platform SSRF / private-host safety rules and
 * return its resolved DNS answers for pinned fetching.
 */
export async function assertSafeOAuthUrl(
  rawUrl: string,
  label: string,
  options: McpOAuthUrlSafetyOptions & { readonly skipDnsLookup?: boolean | undefined } = {},
): Promise<CheckedOAuthUrl> {
  if (!rawUrl || /[\x00-\x20\x7f]/.test(rawUrl)) {
    throw new McpOAuthSsrfError(rawUrl, label, 'URL contains control characters or whitespace');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new McpOAuthSsrfError(rawUrl, label, 'invalid URL');
  }

  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (bareHost === CGNAT_CLOUD_METADATA_IP || classifyResolvedAddress(bareHost) === 'metadata') {
    throw new McpOAuthSsrfError(rawUrl, label, 'cloud metadata address is never allowed');
  }

  const approvedPrivateHosts = options.approvedPrivateHosts ?? [];
  const allowHttp = options.allowHttp === true;
  const problem = ownerDeliveryTargetProblem(parsed.toString(), { allowHttp, approvedPrivateHosts });
  if (problem) {
    throw new McpOAuthSsrfError(rawUrl, label, problem);
  }

  let addresses: readonly ResolvedAddress[] = [];
  if (!options.skipDnsLookup || options.resolveHost !== undefined) {
    try {
      const checked = await checkDestination(parsed.toString(), 'owner-webhook', {
        approvedHosts: approvedPrivateHosts,
        ...(options.resolveHost ? { resolver: options.resolveHost } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      for (const answer of checked.addresses) {
        if (answer.address === CGNAT_CLOUD_METADATA_IP || classifyResolvedAddress(answer.address) === 'metadata') {
          throw new McpOAuthSsrfError(rawUrl, label, `resolved to cloud metadata address ${answer.address}`);
        }
      }
      addresses = checked.addresses;
    } catch (error) {
      if (error instanceof McpOAuthSsrfError) throw error;
      if (error instanceof DestinationRefusedError) {
        throw new McpOAuthSsrfError(rawUrl, label, error.message, { cause: error });
      }
      throw error;
    }
  }

  return { url: parsed.toString(), addresses };
}

async function readBoundedJsonResponse(response: Response, label: string): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return response.json();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_METADATA_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw new Error(`MCP OAuth ${label} response exceeds ${MAX_METADATA_BYTES} bytes`);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(text + decoder.decode());
}

async function fetchSafeOAuthJson(
  rawUrl: string,
  label: string,
  init: RequestInit,
  options: McpOAuthDiscoveryOptions,
): Promise<{ readonly ok: true; readonly url: string; readonly body: unknown } | { readonly ok: false; readonly url: string; readonly status: number }> {
  const checked = await assertSafeOAuthUrl(rawUrl, label, {
    ...options,
    skipDnsLookup: Boolean(options.fetchImpl && !options.resolveHost),
  });
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error(`MCP OAuth ${label} timed out after ${timeoutMs}ms`)), timeoutMs) : undefined;
  timer?.unref?.();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  try {
    const requestInit: RequestInit = {
      ...init,
      redirect: 'manual',
      signal,
    };
    const response = options.fetchImpl
      ? await options.fetchImpl(checked.url, requestInit)
      : await pinnedFetch(checked.url, requestInit, checked.addresses, 'opaque-url');
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new McpOAuthSsrfError(checked.url, label, `redirects (${response.status}) are refused on OAuth discovery endpoints`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false, url: checked.url, status: response.status };
    }
    const body = await readBoundedJsonResponse(response, label);
    return { ok: true, url: checked.url, body };
  } finally {
    clearTimeout(timer);
  }
}

/** Build RFC 9728 Protected Resource Metadata candidate URLs (path-aware first, then root). */
export function buildProtectedResourceMetadataCandidates(resourceUrl: string): readonly string[] {
  const parsed = new URL(resourceUrl);
  const path = parsed.pathname.replace(/\/+$/, '');
  const rootCandidate = `${parsed.origin}/.well-known/oauth-protected-resource`;
  if (path && path !== '/') {
    return [`${parsed.origin}/.well-known/oauth-protected-resource${path}`, rootCandidate];
  }
  return [rootCandidate];
}

/** Build RFC 8414 and OpenID Connect Discovery candidate URLs for an Authorization Server issuer URL. */
export function buildAuthorizationServerMetadataCandidates(issuerUrl: string): readonly string[] {
  const parsed = new URL(issuerUrl);
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path && path !== '/') {
    return [
      `${parsed.origin}/.well-known/oauth-authorization-server${path}`,
      `${parsed.origin}/.well-known/openid-configuration${path}`,
      `${parsed.origin}${path}/.well-known/openid-configuration`,
    ];
  }
  return [
    `${parsed.origin}/.well-known/oauth-authorization-server`,
    `${parsed.origin}/.well-known/openid-configuration`,
  ];
}

/**
 * Verify that a stored OAuth token's `resource` identifier matches the target
 * MCP server URL per RFC 9728 §3.3 (preventing cross-origin / cross-project
 * Bearer token exfiltration when two configs share the same MCP server name).
 */
export function oauthTokenMatchesServerUrl(tokenResource: string, serverUrl: string): boolean {
  const actualNormalized = normalizeOAuthIdentifierUrl(tokenResource, true);
  const expectedWithQuery = normalizeOAuthIdentifierUrl(serverUrl, true);
  const expectedWithoutQuery = expectedWithQuery ? expectedWithQuery.split('?', 1)[0]! : null;
  if (!actualNormalized) return false;
  return actualNormalized === expectedWithQuery || actualNormalized === expectedWithoutQuery;
}

function parseProtectedResourceMetadata(body: unknown, expectedResourceUrl: string): McpProtectedResourceMetadata {
  if (!isRecord(body)) {
    throw new Error('MCP OAuth protected resource metadata must be a JSON object');
  }
  const authServers = optionalStringList(body.authorization_servers);
  if (!authServers || authServers.length === 0) {
    throw new Error('MCP OAuth protected resource metadata is missing authorization_servers');
  }
  const resource = optionalNonEmptyString(body.resource);
  if (!resource) {
    throw new Error("MCP OAuth protected resource metadata is missing required 'resource' field (RFC 9728 §3.3)");
  }
  const actualNormalized = normalizeOAuthIdentifierUrl(resource, true);
  const expectedWithQuery = normalizeOAuthIdentifierUrl(expectedResourceUrl, true);
  const expectedWithoutQuery = expectedWithQuery ? expectedWithQuery.split('?', 1)[0]! : null;
  if (
    !actualNormalized
    || (actualNormalized !== expectedWithQuery && actualNormalized !== expectedWithoutQuery)
  ) {
    throw new Error(
      `MCP OAuth protected resource metadata 'resource' mismatch (RFC 9728 §3.3): expected '${expectedResourceUrl}', got '${resource}'`,
    );
  }
  const scopesSupported = optionalStringList(body.scopes_supported);
  const bearerMethods = optionalStringList(body.bearer_methods_supported);
  const resourceDocumentation = optionalNonEmptyString(body.resource_documentation);
  return {
    resource,
    authorization_servers: authServers,
    ...(scopesSupported ? { scopes_supported: scopesSupported } : {}),
    ...(bearerMethods ? { bearer_methods_supported: bearerMethods } : {}),
    ...(resourceDocumentation ? { resource_documentation: resourceDocumentation } : {}),
  };
}

async function parseAuthorizationServerMetadata(
  body: unknown,
  expectedAuthServerUrl: string,
  options: McpOAuthDiscoveryOptions,
): Promise<McpAuthorizationServerMetadata> {
  if (!isRecord(body)) {
    throw new Error('MCP OAuth authorization server metadata must be a JSON object');
  }
  const issuer = optionalNonEmptyString(body.issuer);
  const authorizationEndpoint = optionalNonEmptyString(body.authorization_endpoint);
  const tokenEndpoint = optionalNonEmptyString(body.token_endpoint);
  if (!issuer || !authorizationEndpoint || !tokenEndpoint) {
    throw new Error('MCP OAuth authorization server metadata is missing issuer, authorization_endpoint, or token_endpoint');
  }

  const expectedIssuer = normalizeOAuthIdentifierUrl(expectedAuthServerUrl, false);
  const actualIssuer = normalizeOAuthIdentifierUrl(issuer, true);
  if (!expectedIssuer || !actualIssuer || actualIssuer !== expectedIssuer) {
    throw new Error(
      `MCP OAuth authorization server 'issuer' mismatch (RFC 8414 §3.3): expected '${expectedAuthServerUrl}', got '${issuer}'`,
    );
  }

  const safetyOpts = {
    ...options,
    skipDnsLookup: Boolean(options.fetchImpl && !options.resolveHost),
  };
  const safeAuthEndpoint = (await assertSafeOAuthUrl(authorizationEndpoint, 'authorization_endpoint', safetyOpts)).url;
  const safeTokenEndpoint = (await assertSafeOAuthUrl(tokenEndpoint, 'token_endpoint', safetyOpts)).url;
  const rawRegistration = optionalNonEmptyString(body.registration_endpoint);
  const safeRegistration = rawRegistration
    ? (await assertSafeOAuthUrl(rawRegistration, 'registration_endpoint', safetyOpts)).url
    : undefined;
  const rawRevocation = optionalNonEmptyString(body.revocation_endpoint);
  const safeRevocation = rawRevocation
    ? (await assertSafeOAuthUrl(rawRevocation, 'revocation_endpoint', safetyOpts)).url
    : undefined;
  const rawJwks = optionalNonEmptyString(body.jwks_uri);
  const safeJwks = rawJwks
    ? (await assertSafeOAuthUrl(rawJwks, 'jwks_uri', safetyOpts)).url
    : undefined;

  const scopesSupported = optionalStringList(body.scopes_supported);
  const responseTypes = optionalStringList(body.response_types_supported);
  const grantTypes = optionalStringList(body.grant_types_supported);
  const codeChallengeMethods = optionalStringList(body.code_challenge_methods_supported);
  const authMethods = optionalStringList(body.token_endpoint_auth_methods_supported);

  return {
    issuer,
    authorization_endpoint: safeAuthEndpoint,
    token_endpoint: safeTokenEndpoint,
    ...(safeRegistration ? { registration_endpoint: safeRegistration } : {}),
    ...(safeRevocation ? { revocation_endpoint: safeRevocation } : {}),
    ...(safeJwks ? { jwks_uri: safeJwks } : {}),
    ...(scopesSupported ? { scopes_supported: scopesSupported } : {}),
    ...(responseTypes ? { response_types_supported: responseTypes } : {}),
    ...(grantTypes ? { grant_types_supported: grantTypes } : {}),
    ...(codeChallengeMethods ? { code_challenge_methods_supported: codeChallengeMethods } : {}),
    ...(authMethods ? { token_endpoint_auth_methods_supported: authMethods } : {}),
  };
}

/**
 * Discover OAuth 2.1 metadata for an HTTP MCP server returning 401.
 *
 * 1. Parse `WWW-Authenticate: Bearer resource_metadata="..."` (or fall back to
 *    RFC 9728 `/.well-known/oauth-protected-resource`).
 * 2. Fetch Protected Resource Metadata to locate `authorization_servers`.
 * 3. Fetch RFC 8414 (`/.well-known/oauth-authorization-server`) or OIDC
 *    (`/.well-known/openid-configuration`) Authorization Server Metadata.
 * 4. Validate every discovered URL against SSRF/private-host safety rules.
 */
export async function discoverMcpOAuth(
  resourceUrl: string,
  wwwAuthenticate: string | null,
  options: McpOAuthDiscoveryOptions = {},
): Promise<McpOAuthDiscoveryResult> {
  const challenge = parseWwwAuthenticateBearer(wwwAuthenticate) ?? undefined;
  const resourceMetadataCandidates = challenge?.resourceMetadataUrl
    ? [challenge.resourceMetadataUrl]
    : buildProtectedResourceMetadataCandidates(resourceUrl);

  let resourceMetadataUrl: string | null = null;
  let resourceMetadataBody: unknown = null;
  let lastResourceStatus: number | null = null;

  for (const candidate of resourceMetadataCandidates) {
    const fetched = await fetchSafeOAuthJson(
      candidate,
      'protected resource metadata',
      { method: 'GET', headers: { Accept: 'application/json' } },
      options,
    );
    if (fetched.ok) {
      resourceMetadataUrl = fetched.url;
      resourceMetadataBody = fetched.body;
      break;
    }
    lastResourceStatus = fetched.status;
  }

  if (!resourceMetadataUrl || resourceMetadataBody === null) {
    throw new Error(
      `MCP OAuth protected resource metadata discovery failed for '${resourceUrl}'`
      + (lastResourceStatus !== null ? ` (HTTP ${lastResourceStatus})` : ''),
    );
  }

  const resourceMetadata = parseProtectedResourceMetadata(resourceMetadataBody, resourceUrl);
  const authServerUrl = (await assertSafeOAuthUrl(
    resourceMetadata.authorization_servers[0]!,
    'authorization server',
    { ...options, skipDnsLookup: Boolean(options.fetchImpl && !options.resolveHost) },
  )).url;

  const asCandidates = buildAuthorizationServerMetadataCandidates(authServerUrl);
  let asMetadataUrl: string | null = null;
  let asMetadataBody: unknown = null;
  let lastAsStatus: number | null = null;

  for (const candidate of asCandidates) {
    const fetched = await fetchSafeOAuthJson(
      candidate,
      'authorization server metadata',
      { method: 'GET', headers: { Accept: 'application/json' } },
      options,
    );
    if (fetched.ok) {
      asMetadataUrl = fetched.url;
      asMetadataBody = fetched.body;
      break;
    }
    lastAsStatus = fetched.status;
  }

  if (!asMetadataUrl || asMetadataBody === null) {
    throw new Error(
      `MCP OAuth authorization server metadata discovery failed for '${authServerUrl}'`
      + (lastAsStatus !== null ? ` (HTTP ${lastAsStatus})` : ''),
    );
  }

  const authorizationServer = await parseAuthorizationServerMetadata(asMetadataBody, authServerUrl, options);
  const pkceSupported = authorizationServer.code_challenge_methods_supported === undefined
    || authorizationServer.code_challenge_methods_supported.includes('S256');
  const challengeScopes = parseOAuthScopes(challenge?.scope);
  const scopes = challengeScopes
    ?? resourceMetadata.scopes_supported
    ?? authorizationServer.scopes_supported
    ?? [];

  return {
    resourceUrl,
    ...(challenge ? { challenge } : {}),
    resourceMetadataUrl,
    resourceMetadata,
    authorizationServerUrl: authServerUrl,
    authorizationServerMetadataUrl: asMetadataUrl,
    authorizationServer,
    pkceSupported,
    supportsDynamicClientRegistration: Boolean(authorizationServer.registration_endpoint),
    scopes,
  };
}

/** Build a PKCE S256 authorization URL (including RFC 8707 `resource`) from discovery metadata. */
export async function buildMcpOAuthPkceAuthorization(
  discovery: McpOAuthDiscoveryResult,
  input: {
    readonly clientId: string;
    readonly redirectUri: string;
    readonly scopes?: readonly string[] | undefined;
    readonly state?: string | undefined;
    readonly verifier?: string | undefined;
  },
): Promise<McpOAuthPkceStart> {
  if (!discovery.pkceSupported) {
    throw new Error(`Authorization server '${discovery.authorizationServer.issuer}' does not support PKCE S256`);
  }
  const state = input.state ?? createOAuthState();
  const verifier = input.verifier ?? createPkceVerifier();
  const codeChallenge = await createPkceChallenge(verifier);
  const url = new URL(discovery.authorizationServer.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', discovery.resourceMetadata.resource);
  const scopes = input.scopes ?? discovery.scopes;
  if (scopes.length > 0) {
    url.searchParams.set('scope', scopes.join(' '));
  }
  return {
    authorizationUrl: url.toString(),
    state,
    verifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
    redirectUri: input.redirectUri,
    resource: discovery.resourceMetadata.resource,
    issuer: discovery.authorizationServer.issuer,
  };
}

/** Perform RFC 7591 Dynamic Client Registration against the discovered `registration_endpoint`. */
export async function registerMcpOAuthClient(
  discovery: McpOAuthDiscoveryResult,
  registration: McpOAuthClientRegistrationRequest,
  options: McpOAuthDiscoveryOptions = {},
): Promise<McpOAuthClientRegistrationResponse> {
  const endpoint = discovery.authorizationServer.registration_endpoint;
  if (!endpoint) {
    throw new Error(`Authorization server '${discovery.authorizationServer.issuer}' does not advertise a registration_endpoint`);
  }
  const payload = {
    client_name: registration.client_name,
    redirect_uris: [...registration.redirect_uris],
    grant_types: [...(registration.grant_types ?? ['authorization_code', 'refresh_token'])],
    response_types: [...(registration.response_types ?? ['code'])],
    token_endpoint_auth_method: registration.token_endpoint_auth_method ?? 'none',
    ...(registration.scope ? { scope: registration.scope } : {}),
  };
  const fetched = await fetchSafeOAuthJson(
    endpoint,
    'registration_endpoint',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
    options,
  );
  if (!fetched.ok) {
    throw new Error(`MCP OAuth dynamic client registration failed with HTTP ${fetched.status}`);
  }
  if (!isRecord(fetched.body) || typeof fetched.body.client_id !== 'string' || !fetched.body.client_id.trim()) {
    throw new Error('MCP OAuth dynamic client registration response is missing client_id');
  }
  const clientSecret = optionalNonEmptyString(fetched.body.client_secret);
  const issuedAt = typeof fetched.body.client_id_issued_at === 'number' ? fetched.body.client_id_issued_at : undefined;
  const expiresAt = typeof fetched.body.client_secret_expires_at === 'number' ? fetched.body.client_secret_expires_at : undefined;
  const redirectUris = optionalStringList(fetched.body.redirect_uris);
  return {
    client_id: fetched.body.client_id,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    ...(issuedAt !== undefined ? { client_id_issued_at: issuedAt } : {}),
    ...(expiresAt !== undefined ? { client_secret_expires_at: expiresAt } : {}),
    ...(redirectUris ? { redirect_uris: redirectUris } : {}),
  };
}

/** Exchange an authorization code + PKCE verifier at the discovered `token_endpoint`. */
export async function exchangeMcpOAuthCode(
  discovery: McpOAuthDiscoveryResult,
  input: {
    readonly clientId: string;
    readonly clientSecret?: string | undefined;
    readonly code: string;
    readonly verifier: string;
    readonly redirectUri: string;
    readonly callbackIss?: string | null | undefined;
  },
  options: McpOAuthDiscoveryOptions = {},
): Promise<McpOAuthTokenRecord> {
  if (input.callbackIss !== undefined) {
    const check = verifyOAuthCallbackIssuer({
      expectedIssuer: discovery.authorizationServer.issuer,
      callbackIss: input.callbackIss,
    });
    if (!check.ok) {
      throw new Error(`MCP OAuth issuer verification failed: ${check.reason}`);
    }
  }
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    code_verifier: input.verifier,
    resource: discovery.resourceMetadata.resource,
  });
  if (input.clientSecret) {
    params.set('client_secret', input.clientSecret);
  }
  const fetched = await fetchSafeOAuthJson(
    discovery.authorizationServer.token_endpoint,
    'token_endpoint',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: params.toString(),
    },
    options,
  );
  if (!fetched.ok) {
    throw new Error(`MCP OAuth token exchange failed with HTTP ${fetched.status}`);
  }
  if (!isRecord(fetched.body) || typeof fetched.body.access_token !== 'string' || !fetched.body.access_token.trim()) {
    throw new Error('MCP OAuth token exchange did not return an access_token');
  }
  const refreshToken = optionalNonEmptyString(fetched.body.refresh_token);
  const tokenType = optionalNonEmptyString(fetched.body.token_type) ?? 'Bearer';
  const rawExpires = fetched.body.expires_in;
  const expiresSec = typeof rawExpires === 'number' && Number.isFinite(rawExpires)
    ? rawExpires
    : typeof rawExpires === 'string' && rawExpires.trim() !== '' && Number.isFinite(Number(rawExpires))
      ? Number(rawExpires)
      : undefined;
  const scopes = parseOAuthScopes(fetched.body.scope);
  return {
    accessToken: fetched.body.access_token,
    ...(refreshToken ? { refreshToken } : {}),
    tokenType,
    ...(expiresSec !== undefined ? { expiresAt: Date.now() + expiresSec * 1000 } : {}),
    ...(scopes ? { scopes } : {}),
    issuer: discovery.authorizationServer.issuer,
    resource: discovery.resourceMetadata.resource,
    clientId: input.clientId,
    updatedAt: Date.now(),
  };
}

/**
 * Deterministic SecretStore key for one MCP server's OAuth tokens, inside the
 * declared `GOODVIBES_MCP_OAUTH_` daemon-needed prefix family.
 */
export function mcpOAuthSecretKey(serverName: string): string {
  const clean = serverName.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const exact = /^[a-z0-9]+$/i.test(serverName.trim());
  if (exact && clean) return `${MCP_OAUTH_SECRET_KEY_PREFIX}${clean}`;
  const digest = createHash('sha256').update(serverName).digest('hex').slice(0, 12).toUpperCase();
  return `${MCP_OAUTH_SECRET_KEY_PREFIX}${clean || 'SERVER'}_${digest}`;
}

/** Persist OAuth tokens for an MCP server in the daemon tier of the SecretStore. */
export async function storeMcpOAuthTokens(
  secrets: Pick<SecretsManager, 'set'>,
  serverName: string,
  tokens: McpOAuthTokenRecord,
): Promise<string> {
  const key = mcpOAuthSecretKey(serverName);
  await secrets.set(key, JSON.stringify(tokens), { scope: 'daemon' });
  return key;
}

/** Read previously stored OAuth tokens for an MCP server from the SecretStore, or null. */
export async function loadMcpOAuthTokens(
  secrets: Pick<SecretsManager, 'get'>,
  serverName: string,
): Promise<McpOAuthTokenRecord | null> {
  const raw = await secrets.get(mcpOAuthSecretKey(serverName));
  const text = isSecret(raw) ? raw.reveal('dispatch') : typeof raw === 'string' ? raw : null;
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.accessToken !== 'string' || typeof parsed.issuer !== 'string'
    || typeof parsed.resource !== 'string' || typeof parsed.clientId !== 'string') {
    return null;
  }
  const refreshToken = optionalNonEmptyString(parsed.refreshToken);
  const scopes = optionalStringList(parsed.scopes);
  const expiresAt = typeof parsed.expiresAt === 'number' ? parsed.expiresAt : undefined;
  return {
    accessToken: parsed.accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    tokenType: optionalNonEmptyString(parsed.tokenType) ?? 'Bearer',
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(scopes ? { scopes } : {}),
    issuer: parsed.issuer,
    resource: parsed.resource,
    clientId: parsed.clientId,
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
  };
}
