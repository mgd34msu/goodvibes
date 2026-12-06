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
import { isIP } from 'node:net';
import { join } from 'node:path';
import { isLoopbackHost } from '@goodvibes/engine/transport-http/paths';
import {
  DestinationRefusedError,
  checkDestination,
  isCloudMetadataAddress,
  pinnedFetch,
  type HostResolver,
  type ResolvedAddress,
} from '../runtime/network/destination.js';
import { ownerDeliveryTargetProblem } from '../utils/url-safety.js';
import { readBoundedResponseText } from '../utils/bounded-response.js';
import { isRecord } from '../utils/record-coerce.js';
import {
  assertValidPkceVerifier,
  createOAuthState,
  createPkceChallenge,
  createPkceVerifier,
  parseOAuthScopes,
  verifyOAuthCallbackIssuer,
} from '../runtime/auth/oauth-core.js';
import { resolveGoodVibesTreeDirectory } from '../config/goodvibes-home.js';
import type { SecretsManager } from '../config/secrets.js';
import { withSyncFileLock } from '../config/sync-file-lock.js';
import { readJsonFileOrQuarantine, writeJsonFileAtomic } from '../utils/atomic-json-store.js';
import { isSecret } from '../security/secret.js';

/** SecretStore key prefix declared in `credential-scope-registry.ts` (daemon-needed). */
export const MCP_OAUTH_SECRET_KEY_PREFIX = 'GOODVIBES_MCP_OAUTH_';

const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const MAX_METADATA_BYTES = 1024 * 1024;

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

/** Supported OAuth 2.1 / RFC 7591 token endpoint client authentication methods. */
export type McpOAuthTokenEndpointAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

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
  /** RFC 9207 §3: indicates the AS sends `iss` on authorization responses. */
  readonly authorization_response_iss_parameter_supported?: boolean | undefined;
  /** MCP 2025-11-25+: indicates the AS supports Client ID Metadata Documents (CIMD). */
  readonly client_id_metadata_document_supported?: boolean | undefined;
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
  readonly token_endpoint_auth_method?: McpOAuthTokenEndpointAuthMethod | undefined;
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
  readonly clientSecret?: string | undefined;
  readonly clientSecretExpiresAt?: number | undefined;
  readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod | undefined;
  readonly tokenEndpoint?: string | undefined;
  readonly updatedAt: number;
}

/** Options for refreshing stored MCP OAuth tokens via RFC 6749 §6 + RFC 8707. */
export interface RefreshMcpOAuthTokensOptions extends McpOAuthDiscoveryOptions {
  /** SecretStore to persist refreshed tokens and check for concurrent cross-process refreshes. */
  readonly secrets?: Pick<SecretsManager, 'get' | 'set'> | undefined;
  /** MCP server name (used for SecretStore key and single-flight/cross-process lock scoping). */
  readonly serverName?: string | undefined;
  /** Optional explicit path for the cross-process refresh coordination lock file. */
  readonly lockPath?: string | undefined;
  /** Override token endpoint URL (defaults to `storedTokens.tokenEndpoint`). */
  readonly tokenEndpoint?: string | undefined;
  /** Expected RFC 8414 issuer identifier; refresh fails closed on mismatch. */
  readonly expectedIssuer?: string | undefined;
  /** Target MCP server URL; refresh fails closed if stored token's resource does not match. */
  readonly serverUrl?: string | undefined;
  /** Optional scopes to request during refresh (must not exceed original grant unless stepped up). */
  readonly scopes?: readonly string[] | undefined;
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

function optionalTokenEndpointAuthMethod(value: unknown): McpOAuthTokenEndpointAuthMethod | undefined {
  return value === 'none' || value === 'client_secret_basic' || value === 'client_secret_post'
    ? value
    : undefined;
}

function sanitizeOAuthErrorFragment(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function formatOAuthHttpError(
  label: string,
  status: number,
  oauthError?: string,
  oauthErrorDescription?: string,
): string {
  if (oauthError) {
    return `${label} failed with HTTP ${status} (${oauthError}${oauthErrorDescription ? `: ${oauthErrorDescription}` : ''})`;
  }
  return `${label} failed with HTTP ${status}`;
}

function hasInvalidDotSegments(rawUrl: string): boolean {
  const beforeQuery = rawUrl.split(/[?#]/, 1)[0] ?? rawUrl;
  const schemeEnd = beforeQuery.indexOf('://');
  const afterAuthority = schemeEnd >= 0 ? beforeQuery.indexOf('/', schemeEnd + 3) : -1;
  const rawPath = afterAuthority >= 0 ? beforeQuery.slice(afterAuthority) : '';
  if (!rawPath) return false;
  for (const seg of rawPath.split('/')) {
    if (!seg) continue;
    if (/^(?:\.|%2e){1,2}$/i.test(seg)) return true;
    try {
      const decoded = decodeURIComponent(seg);
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function stripUrlFragment(rawUrl: string): string {
  const hashIndex = rawUrl.indexOf('#');
  return hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
}

/**
 * Canonicalize and validate an MCP server `resource` URI per RFC 8707 / RFC 9728:
 * lowercase scheme/host, strip `#fragment`, reject credentials, controls, and dot-segments.
 */
export function canonicalizeMcpResourceUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x20\x7f]/.test(trimmed) || trimmed.includes('\\')) {
    throw new Error(`Invalid MCP OAuth resource URL: '${rawUrl}'`);
  }
  const withoutFragment = stripUrlFragment(trimmed);
  if (hasInvalidDotSegments(withoutFragment)) {
    throw new Error(`MCP OAuth resource URL must not contain dot segments: '${rawUrl}'`);
  }
  let parsed: URL;
  try {
    parsed = new URL(withoutFragment);
  } catch {
    throw new Error(`Invalid MCP OAuth resource URL: '${rawUrl}'`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`MCP OAuth resource URL must use http or https: '${rawUrl}'`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`MCP OAuth resource URL must not contain userinfo credentials: '${rawUrl}'`);
  }
  const pathname = parsed.pathname === '/' ? '' : stripTrailingSlashes(parsed.pathname);
  return `${parsed.origin}${pathname}${parsed.search}`;
}

/**
 * Validate an MCP 2025-11-25+ Client ID Metadata Document (CIMD) URL:
 * must be `https://`, non-empty path (not `/`), no `.`/`..` segments,
 * no `#fragment`, no userinfo, no IP literal, no loopback, no single-label host.
 */
export function validateClientIdMetadataUrl(rawUrl: string): string {
  if (!rawUrl || rawUrl !== rawUrl.trim() || /[\x00-\x20\x7f]/.test(rawUrl)) {
    throw new Error('CIMD client metadata URL must not contain whitespace or control characters.');
  }
  if (rawUrl.includes('#') || rawUrl.includes('\\')) {
    throw new Error('CIMD client metadata URL must not contain a fragment or backslashes.');
  }
  if (hasInvalidDotSegments(rawUrl)) {
    throw new Error('CIMD client metadata URL must not contain "." or ".." path segments.');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid CIMD client metadata URL: '${rawUrl}'.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('CIMD client metadata URL must use the https scheme.');
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error('CIMD client metadata URL must not contain userinfo or a fragment.');
  }
  if (parsed.pathname === '' || parsed.pathname === '/') {
    throw new Error('CIMD client metadata URL must include a non-empty path component.');
  }
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!bareHost || isIP(bareHost) !== 0 || isLoopbackHost(bareHost) || !bareHost.includes('.')) {
    throw new Error(`CIMD client metadata URL host '${bareHost || rawUrl}' must be a public multi-label domain name (no IP literal, loopback, or single-label host).`);
  }
  return parsed.toString();
}

export function isValidClientIdMetadataUrl(rawUrl: string): boolean {
  try {
    validateClientIdMetadataUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

function validateExactOAuthIssuer(rawIssuer: string): boolean {
  if (!rawIssuer || rawIssuer !== rawIssuer.trim() || /[\x00-\x20\x7f]/.test(rawIssuer)) return false;
  if (rawIssuer.includes('?') || rawIssuer.includes('#') || rawIssuer.includes('\\')) return false;
  if (hasInvalidDotSegments(rawIssuer)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawIssuer);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  return true;
}

function normalizeOAuthIdentifierUrl(rawUrl: string, allowQuery: boolean, stripFragment = false): string | null {
  const input = stripFragment ? stripUrlFragment(rawUrl) : rawUrl;
  if (!input || input !== input.trim() || /[\x00-\x20\x7f]/.test(input)) return null;
  if (input.includes('#') || input.includes('\\')) return null;
  if (!allowQuery && input.includes('?')) return null;
  if (hasInvalidDotSegments(input)) return null;
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.hash) return null;
  if (!allowQuery && parsed.search) return null;

  const pathname = stripTrailingSlashes(parsed.pathname);
  return `${parsed.origin}${pathname}${allowQuery ? parsed.search : ''}`;
}

/**
 * Check whether `candidateResource` is a valid hierarchical parent-origin or
 * path-segment prefix of `expectedResource` (e.g. `https://host` or `https://host/api`
 * for `https://host/api/mcp`), strictly rejecting cross-origin or partial-segment matches.
 */
function isHierarchicalParentResource(candidateNormalized: string, expectedNormalized: string): boolean {
  if (candidateNormalized.includes('?')) return false;
  let candidate: URL;
  let expected: URL;
  try {
    candidate = new URL(candidateNormalized);
    expected = new URL(expectedNormalized);
  } catch {
    return false;
  }
  if (candidate.origin !== expected.origin) return false;
  const candPath = stripTrailingSlashes(candidate.pathname);
  const expPath = stripTrailingSlashes(expected.pathname);
  if (candPath === '') return true;
  return expPath === candPath || expPath.startsWith(`${candPath}/`);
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
  if (isCloudMetadataAddress(bareHost)) {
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
        if (isCloudMetadataAddress(answer.address)) {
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

async function readBoundedText(response: Response, label: string): Promise<string> {
  try {
    return await readBoundedResponseText(response, MAX_METADATA_BYTES, `MCP OAuth ${label}`);
  } catch (error) {
    if (error instanceof Error && error.message.includes(`exceeds ${MAX_METADATA_BYTES} bytes`)) {
      throw new Error(`MCP OAuth ${label} response exceeds ${MAX_METADATA_BYTES} bytes`);
    }
    throw error;
  }
}

async function readBoundedJsonResponse(response: Response, label: string): Promise<unknown> {
  return JSON.parse(await readBoundedText(response, label));
}

async function readOAuthErrorDetails(
  response: Response,
  label: string,
): Promise<{ readonly oauthError?: string | undefined; readonly oauthErrorDescription?: string | undefined }> {
  try {
    const text = await readBoundedText(response, label);
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return {};
    const oauthError = sanitizeOAuthErrorFragment(parsed.error, 64);
    const oauthErrorDescription = sanitizeOAuthErrorFragment(parsed.error_description, 256);
    return {
      ...(oauthError ? { oauthError } : {}),
      ...(oauthErrorDescription ? { oauthErrorDescription } : {}),
    };
  } catch {
    return {};
  }
}

type FetchSafeOAuthJsonResult =
  | { readonly ok: true; readonly url: string; readonly body: unknown }
  | {
      readonly ok: false;
      readonly url: string;
      readonly status: number;
      readonly oauthError?: string | undefined;
      readonly oauthErrorDescription?: string | undefined;
    };

async function fetchSafeOAuthJson(
  rawUrl: string,
  label: string,
  init: RequestInit,
  options: McpOAuthDiscoveryOptions,
): Promise<FetchSafeOAuthJsonResult> {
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
      const errDetails = await readOAuthErrorDetails(response, label);
      return {
        ok: false,
        url: checked.url,
        status: response.status,
        ...errDetails,
      };
    }
    const body = await readBoundedJsonResponse(response, label);
    return { ok: true, url: checked.url, body };
  } finally {
    clearTimeout(timer);
  }
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/** Build RFC 9728 Protected Resource Metadata candidate URLs (path-aware first, then root). */
export function buildProtectedResourceMetadataCandidates(resourceUrl: string): readonly string[] {
  const parsed = new URL(stripUrlFragment(resourceUrl.trim()));
  const path = stripTrailingSlashes(parsed.pathname);
  const rootCandidate = `${parsed.origin}/.well-known/oauth-protected-resource`;
  if (path && path !== '/') {
    return [`${parsed.origin}/.well-known/oauth-protected-resource${path}`, rootCandidate];
  }
  return [rootCandidate];
}

/** Build RFC 8414 and OpenID Connect Discovery candidate URLs for an Authorization Server issuer URL. */
export function buildAuthorizationServerMetadataCandidates(issuerUrl: string): readonly string[] {
  const parsed = new URL(issuerUrl);
  const path = stripTrailingSlashes(parsed.pathname);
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
 * Allows exact match or hierarchical parent-origin/segment-prefix match on the
 * same origin (when the token resource has no query).
 */
export function oauthTokenMatchesServerUrl(tokenResource: string, serverUrl: string): boolean {
  const actualNormalized = normalizeOAuthIdentifierUrl(tokenResource, true, false);
  const expectedWithQuery = normalizeOAuthIdentifierUrl(serverUrl, true, true);
  const expectedWithoutQuery = expectedWithQuery ? expectedWithQuery.split('?', 1)[0]! : null;
  if (!actualNormalized || !expectedWithQuery || !expectedWithoutQuery) return false;
  return actualNormalized === expectedWithQuery
    || actualNormalized === expectedWithoutQuery
    || isHierarchicalParentResource(actualNormalized, expectedWithoutQuery);
}

function parseProtectedResourceMetadata(
  body: unknown,
  expectedResourceUrl: string,
  allowHierarchicalParent = false,
): McpProtectedResourceMetadata {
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
  const actualNormalized = normalizeOAuthIdentifierUrl(resource, true, false);
  const expectedWithQuery = normalizeOAuthIdentifierUrl(expectedResourceUrl, true, true);
  const expectedWithoutQuery = expectedWithQuery ? expectedWithQuery.split('?', 1)[0]! : null;
  const exactMatch = Boolean(
    actualNormalized
    && expectedWithQuery
    && (actualNormalized === expectedWithQuery || actualNormalized === expectedWithoutQuery),
  );
  const parentMatch = Boolean(
    allowHierarchicalParent
    && actualNormalized
    && expectedWithoutQuery
    && isHierarchicalParentResource(actualNormalized, expectedWithoutQuery),
  );
  if (!exactMatch && !parentMatch) {
    throw new Error(
      `MCP OAuth protected resource metadata 'resource' mismatch (RFC 9728 §3.3): expected '${expectedResourceUrl}', got '${resource}'`,
    );
  }
  const bearerMethods = optionalStringList(body.bearer_methods_supported);
  if (bearerMethods !== undefined && !bearerMethods.includes('header')) {
    throw new Error(
      `MCP OAuth protected resource metadata 'bearer_methods_supported' does not include 'header' (RFC 9728 §2): [${bearerMethods.join(', ')}]`,
    );
  }
  const scopesSupported = optionalStringList(body.scopes_supported);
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
  rawExpectedAuthServerUrl: string,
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

  // RFC 8414 §3.3: exact string identity against the raw expected issuer (no trailing-slash folding, no query/fragment).
  if (
    !validateExactOAuthIssuer(rawExpectedAuthServerUrl)
    || !validateExactOAuthIssuer(issuer)
    || issuer !== rawExpectedAuthServerUrl
  ) {
    throw new Error(
      `MCP OAuth authorization server 'issuer' mismatch (RFC 8414 §3.3): expected '${rawExpectedAuthServerUrl}', got '${issuer}'`,
    );
  }

  const responseTypes = optionalStringList(body.response_types_supported);
  if (!responseTypes || !responseTypes.includes('code')) {
    throw new Error(
      "MCP OAuth authorization server metadata 'response_types_supported' must include 'code' (RFC 8414 §2)",
    );
  }
  const grantTypes = optionalStringList(body.grant_types_supported);
  if (grantTypes !== undefined && !grantTypes.includes('authorization_code')) {
    throw new Error(
      "MCP OAuth authorization server metadata 'grant_types_supported' must include 'authorization_code' (RFC 8414 §2)",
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
  const codeChallengeMethods = optionalStringList(body.code_challenge_methods_supported);
  const authMethods = optionalStringList(body.token_endpoint_auth_methods_supported);
  const issParamSupported = typeof body.authorization_response_iss_parameter_supported === 'boolean'
    ? body.authorization_response_iss_parameter_supported
    : undefined;
  const cimdSupported = typeof body.client_id_metadata_document_supported === 'boolean'
    ? body.client_id_metadata_document_supported
    : undefined;

  return {
    issuer,
    authorization_endpoint: safeAuthEndpoint,
    token_endpoint: safeTokenEndpoint,
    ...(safeRegistration ? { registration_endpoint: safeRegistration } : {}),
    ...(safeRevocation ? { revocation_endpoint: safeRevocation } : {}),
    ...(safeJwks ? { jwks_uri: safeJwks } : {}),
    ...(scopesSupported ? { scopes_supported: scopesSupported } : {}),
    response_types_supported: responseTypes,
    ...(grantTypes ? { grant_types_supported: grantTypes } : {}),
    ...(codeChallengeMethods ? { code_challenge_methods_supported: codeChallengeMethods } : {}),
    ...(authMethods ? { token_endpoint_auth_methods_supported: authMethods } : {}),
    ...(issParamSupported !== undefined ? { authorization_response_iss_parameter_supported: issParamSupported } : {}),
    ...(cimdSupported !== undefined ? { client_id_metadata_document_supported: cimdSupported } : {}),
  };
}

/**
 * Discover OAuth 2.1 metadata for an HTTP MCP server returning 401/403.
 *
 * 1. Parse `WWW-Authenticate: Bearer resource_metadata="..."` (or fall back to
 *    RFC 9728 `/.well-known/oauth-protected-resource`).
 * 2. Fetch Protected Resource Metadata to locate `authorization_servers`.
 * 3. Try every authorization server entry in order via RFC 8414
 *    (`/.well-known/oauth-authorization-server`) and OIDC
 *    (`/.well-known/openid-configuration`) until one passes discovery & validation.
 * 4. Validate every discovered URL against SSRF/private-host safety rules.
 */
export async function discoverMcpOAuth(
  resourceUrl: string,
  wwwAuthenticate: string | null,
  options: McpOAuthDiscoveryOptions = {},
): Promise<McpOAuthDiscoveryResult> {
  const canonicalResourceUrl = canonicalizeMcpResourceUrl(resourceUrl);
  const challenge = parseWwwAuthenticateBearer(wwwAuthenticate) ?? undefined;
  const resourceMetadataCandidates = challenge?.resourceMetadataUrl
    ? [challenge.resourceMetadataUrl]
    : buildProtectedResourceMetadataCandidates(canonicalResourceUrl);
  const rootFallbackUrl = `${new URL(canonicalResourceUrl).origin}/.well-known/oauth-protected-resource`;

  let resourceMetadataUrl: string | null = null;
  let resourceMetadataBody: unknown = null;
  let lastResourceStatus: number | null = null;
  let usedRootFallback = false;

  for (let i = 0; i < resourceMetadataCandidates.length; i += 1) {
    const candidate = resourceMetadataCandidates[i]!;
    const fetched = await fetchSafeOAuthJson(
      candidate,
      'protected resource metadata',
      { method: 'GET', headers: { Accept: 'application/json' } },
      options,
    );
    if (fetched.ok) {
      resourceMetadataUrl = fetched.url;
      resourceMetadataBody = fetched.body;
      usedRootFallback = !challenge?.resourceMetadataUrl && candidate === rootFallbackUrl && resourceMetadataCandidates.length > 1;
      break;
    }
    lastResourceStatus = fetched.status;
  }

  if (!resourceMetadataUrl || resourceMetadataBody === null) {
    throw new Error(
      `MCP OAuth protected resource metadata discovery failed for '${canonicalResourceUrl}'`
      + (lastResourceStatus !== null ? ` (HTTP ${lastResourceStatus})` : ''),
    );
  }

  const resourceMetadata = parseProtectedResourceMetadata(resourceMetadataBody, canonicalResourceUrl, usedRootFallback);

  let selectedAuthServerRaw: string | null = null;
  let selectedAsMetadataUrl: string | null = null;
  let selectedAuthorizationServer: McpAuthorizationServerMetadata | null = null;
  let lastAsError: unknown = null;

  for (const rawAuthServer of resourceMetadata.authorization_servers) {
    try {
      await assertSafeOAuthUrl(
        rawAuthServer,
        'authorization server',
        { ...options, skipDnsLookup: Boolean(options.fetchImpl && !options.resolveHost) },
      );

      const asCandidates = buildAuthorizationServerMetadataCandidates(rawAuthServer);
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
        lastAsError = new Error(
          `MCP OAuth authorization server metadata discovery failed for '${rawAuthServer}'`
          + (lastAsStatus !== null ? ` (HTTP ${lastAsStatus})` : ''),
        );
        continue;
      }

      const parsedAs = await parseAuthorizationServerMetadata(asMetadataBody, rawAuthServer, options);
      selectedAuthServerRaw = rawAuthServer;
      selectedAsMetadataUrl = asMetadataUrl;
      selectedAuthorizationServer = parsedAs;
      break;
    } catch (err) {
      lastAsError = err;
    }
  }

  if (!selectedAuthServerRaw || !selectedAsMetadataUrl || !selectedAuthorizationServer) {
    if (lastAsError instanceof Error) throw lastAsError;
    throw new Error(`MCP OAuth authorization server metadata discovery failed for '${canonicalResourceUrl}'`);
  }

  // RFC 7636 / OAuth 2.1: fail CLOSED — S256 MUST be explicitly advertised.
  const pkceSupported = Boolean(selectedAuthorizationServer.code_challenge_methods_supported?.includes('S256'));
  const challengeScopes = parseOAuthScopes(challenge?.scope);
  const scopes = challengeScopes
    ?? resourceMetadata.scopes_supported
    ?? selectedAuthorizationServer.scopes_supported
    ?? [];

  return {
    resourceUrl: canonicalResourceUrl,
    ...(challenge ? { challenge } : {}),
    resourceMetadataUrl,
    resourceMetadata,
    authorizationServerUrl: selectedAuthServerRaw,
    authorizationServerMetadataUrl: selectedAsMetadataUrl,
    authorizationServer: selectedAuthorizationServer,
    pkceSupported,
    supportsDynamicClientRegistration: Boolean(selectedAuthorizationServer.registration_endpoint),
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
  const canonicalResource = canonicalizeMcpResourceUrl(discovery.resourceMetadata.resource);
  const state = input.state ?? createOAuthState();
  const verifier = input.verifier ?? createPkceVerifier();
  assertValidPkceVerifier(verifier);
  const codeChallenge = await createPkceChallenge(verifier);
  const url = new URL(discovery.authorizationServer.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', canonicalResource);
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
    resource: canonicalResource,
    issuer: discovery.authorizationServer.issuer,
  };
}

function selectDcrAuthMethod(
  supported: readonly string[] | undefined,
  requested?: string | undefined,
): McpOAuthTokenEndpointAuthMethod {
  if (requested !== undefined) {
    const valid = optionalTokenEndpointAuthMethod(requested);
    if (!valid) {
      throw new Error(`Unsupported MCP OAuth token_endpoint_auth_method '${requested}'`);
    }
    if (supported && !supported.includes(valid)) {
      throw new Error(
        `Authorization server does not support requested token_endpoint_auth_method '${valid}' (supported: ${supported.join(', ')})`,
      );
    }
    return valid;
  }
  if (!supported || supported.includes('none')) return 'none';
  if (supported.includes('client_secret_basic')) return 'client_secret_basic';
  if (supported.includes('client_secret_post')) return 'client_secret_post';
  throw new Error(
    `Authorization server does not advertise a supported token_endpoint_auth_method (supported: ${supported.join(', ')})`,
  );
}

function applyClientAuthentication(
  headers: Record<string, string>,
  params: URLSearchParams,
  auth: {
    readonly clientId: string;
    readonly clientSecret?: string | undefined;
    readonly clientSecretExpiresAt?: number | undefined;
    readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod | undefined;
  },
): void {
  const secret = auth.clientSecret?.trim() || undefined;
  if (secret && auth.clientSecretExpiresAt !== undefined && auth.clientSecretExpiresAt > 0 && Date.now() >= auth.clientSecretExpiresAt * 1000) {
    throw new Error(`MCP OAuth client_secret for client '${auth.clientId}' has expired; re-authenticate.`);
  }
  const method: McpOAuthTokenEndpointAuthMethod = secret
    ? (auth.tokenEndpointAuthMethod && auth.tokenEndpointAuthMethod !== 'none'
        ? auth.tokenEndpointAuthMethod
        : 'client_secret_basic')
    : 'none';

  if (method === 'client_secret_basic' && secret) {
    const encoded = Buffer.from(
      `${encodeURIComponent(auth.clientId)}:${encodeURIComponent(secret)}`,
      'utf8',
    ).toString('base64');
    headers['Authorization'] = `Basic ${encoded}`;
    return;
  }
  params.set('client_id', auth.clientId);
  if (method === 'client_secret_post' && secret) {
    params.set('client_secret', secret);
  }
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
  const authMethod = selectDcrAuthMethod(
    discovery.authorizationServer.token_endpoint_auth_methods_supported,
    registration.token_endpoint_auth_method,
  );
  const payload = {
    client_name: registration.client_name,
    redirect_uris: [...registration.redirect_uris],
    grant_types: [...(registration.grant_types ?? ['authorization_code', 'refresh_token'])],
    response_types: [...(registration.response_types ?? ['code'])],
    token_endpoint_auth_method: authMethod,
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
        'Cache-Control': 'no-store',
      },
      body: JSON.stringify(payload),
    },
    options,
  );
  if (!fetched.ok) {
    throw new Error(formatOAuthHttpError(
      'MCP OAuth dynamic client registration',
      fetched.status,
      fetched.oauthError,
      fetched.oauthErrorDescription,
    ));
  }
  if (!isRecord(fetched.body) || typeof fetched.body.client_id !== 'string' || !fetched.body.client_id.trim()) {
    throw new Error('MCP OAuth dynamic client registration response is missing client_id');
  }
  const redirectUris = optionalStringList(fetched.body.redirect_uris);
  if (redirectUris !== undefined) {
    for (const requestedUri of registration.redirect_uris) {
      if (!redirectUris.includes(requestedUri)) {
        throw new Error(
          `MCP OAuth dynamic client registration response redirect_uris did not include requested redirect_uri '${requestedUri}' (RFC 7591 §3.2.1)`,
        );
      }
    }
  }
  const clientSecret = optionalNonEmptyString(fetched.body.client_secret);
  const issuedAt = typeof fetched.body.client_id_issued_at === 'number' ? fetched.body.client_id_issued_at : undefined;
  const expiresAt = typeof fetched.body.client_secret_expires_at === 'number' ? fetched.body.client_secret_expires_at : undefined;
  const rawReturnedAuthMethod = optionalNonEmptyString(fetched.body.token_endpoint_auth_method);
  const returnedAuthMethod = optionalTokenEndpointAuthMethod(rawReturnedAuthMethod)
    ?? (clientSecret ? 'client_secret_basic' : authMethod);

  return {
    client_id: fetched.body.client_id.trim(),
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    ...(issuedAt !== undefined ? { client_id_issued_at: issuedAt } : {}),
    ...(expiresAt !== undefined ? { client_secret_expires_at: expiresAt } : {}),
    ...(redirectUris ? { redirect_uris: redirectUris } : {}),
    token_endpoint_auth_method: returnedAuthMethod,
  };
}

/** Exchange an authorization code + PKCE verifier at the discovered `token_endpoint`. */
export async function exchangeMcpOAuthCode(
  discovery: McpOAuthDiscoveryResult,
  input: {
    readonly clientId: string;
    readonly clientSecret?: string | undefined;
    readonly clientSecretExpiresAt?: number | undefined;
    readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod | undefined;
    readonly code: string;
    readonly verifier: string;
    readonly redirectUri: string;
    readonly callbackIss?: string | null | undefined;
  },
  options: McpOAuthDiscoveryOptions = {},
): Promise<McpOAuthTokenRecord> {
  assertValidPkceVerifier(input.verifier);

  // RFC 9207 §2.4: ALWAYS verify callback issuer (never skip when callbackIss is omitted!).
  const requireIssuer = discovery.authorizationServer.authorization_response_iss_parameter_supported === true;
  const check = verifyOAuthCallbackIssuer({
    expectedIssuer: discovery.authorizationServer.issuer,
    callbackIss: input.callbackIss,
    requireIssuer,
    exact: true,
  });
  if (!check.ok) {
    throw new Error(`MCP OAuth issuer verification failed: ${check.reason}`);
  }

  const canonicalResource = canonicalizeMcpResourceUrl(discovery.resourceMetadata.resource);
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.verifier,
    resource: canonicalResource,
  });
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
    'Cache-Control': 'no-store',
  };
  const resolvedAuthMethod: McpOAuthTokenEndpointAuthMethod = input.clientSecret
    ? (input.tokenEndpointAuthMethod && input.tokenEndpointAuthMethod !== 'none'
        ? input.tokenEndpointAuthMethod
        : 'client_secret_basic')
    : 'none';
  applyClientAuthentication(headers, params, {
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    clientSecretExpiresAt: input.clientSecretExpiresAt,
    tokenEndpointAuthMethod: resolvedAuthMethod,
  });

  const fetched = await fetchSafeOAuthJson(
    discovery.authorizationServer.token_endpoint,
    'token_endpoint',
    {
      method: 'POST',
      headers,
      body: params.toString(),
    },
    options,
  );
  if (!fetched.ok) {
    throw new Error(formatOAuthHttpError(
      'MCP OAuth token exchange',
      fetched.status,
      fetched.oauthError,
      fetched.oauthErrorDescription,
    ));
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
    resource: canonicalResource,
    clientId: input.clientId,
    ...(input.clientSecret ? { clientSecret: input.clientSecret } : {}),
    ...(input.clientSecretExpiresAt !== undefined ? { clientSecretExpiresAt: input.clientSecretExpiresAt } : {}),
    tokenEndpointAuthMethod: resolvedAuthMethod,
    tokenEndpoint: discovery.authorizationServer.token_endpoint,
    updatedAt: Date.now(),
  };
}

interface InFlightMcpRefresh {
  readonly promise: Promise<McpOAuthTokenRecord>;
  readonly controller: AbortController;
  activeCallers: number;
  settled: boolean;
}

/** In-process single-flight map preventing concurrent refresh races on rotating refresh tokens. */
const inFlightMcpRefreshes = new Map<string, InFlightMcpRefresh>();

function mcpRefreshAbortErrorOf(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException('The operation was aborted.', 'AbortError');
}

function attachMcpRefreshCaller(
  entry: InFlightMcpRefresh,
  signal: AbortSignal | undefined,
): Promise<McpOAuthTokenRecord> {
  if (signal?.aborted) {
    return Promise.reject(mcpRefreshAbortErrorOf(signal));
  }
  entry.activeCallers += 1;
  if (!signal) {
    return entry.promise.finally(() => {
      entry.activeCallers = Math.max(0, entry.activeCallers - 1);
    });
  }
  return new Promise<McpOAuthTokenRecord>((resolve, reject) => {
    let done = false;
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (done) return;
      done = true;
      cleanup();
      entry.activeCallers = Math.max(0, entry.activeCallers - 1);
      if (entry.activeCallers === 0 && !entry.settled) {
        entry.controller.abort(mcpRefreshAbortErrorOf(signal));
      }
      reject(mcpRefreshAbortErrorOf(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (record) => {
        if (done) return;
        done = true;
        cleanup();
        entry.activeCallers = Math.max(0, entry.activeCallers - 1);
        resolve(record);
      },
      (error: unknown) => {
        if (done) return;
        done = true;
        cleanup();
        entry.activeCallers = Math.max(0, entry.activeCallers - 1);
        reject(error);
      },
    );
  });
}

interface RefreshCoordinationDocument {
  readonly version: 1;
  readonly entries: Record<string, { readonly updatedAt: number; readonly expiresAt?: number | undefined }>;
}

function defaultRefreshLockPath(): string {
  return join(resolveGoodVibesTreeDirectory(), 'mcp-oauth-refresh.json');
}

function readRefreshCoordination(lockFile: string): RefreshCoordinationDocument {
  const loaded = readJsonFileOrQuarantine<RefreshCoordinationDocument>(lockFile, {
    label: 'mcp/oauth-refresh-state',
    recovery: 'MCP OAuth refresh coordination state will be rebuilt on the next token refresh.',
    validate: (parsed) => {
      if (!isRecord(parsed) || !isRecord(parsed.entries)) {
        throw new Error('MCP OAuth refresh coordination document has no entries object');
      }
      const entries = Object.create(null) as Record<string, { readonly updatedAt: number; readonly expiresAt?: number | undefined }>;
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (!isRecord(v) || typeof v.updatedAt !== 'number') continue;
        entries[k] = {
          updatedAt: v.updatedAt,
          ...(typeof v.expiresAt === 'number' ? { expiresAt: v.expiresAt } : {}),
        };
      }
      return { version: 1, entries };
    },
  });
  return loaded ?? { version: 1, entries: Object.create(null) as Record<string, { readonly updatedAt: number; readonly expiresAt?: number | undefined }> };
}

/**
 * Refresh stored MCP OAuth tokens (RFC 6749 §6 + RFC 8707 `resource` indicator),
 * verifying issuer & resource binding, supporting `client_secret_basic` and
 * `client_secret_post`, serialized in-process via a single-flight map and
 * coordinated cross-process via `withSyncFileLock` to avoid rotating refresh token races.
 */
export async function refreshMcpOAuthTokens(
  storedTokens: McpOAuthTokenRecord,
  options: RefreshMcpOAuthTokensOptions = {},
): Promise<McpOAuthTokenRecord> {
  if (!storedTokens.refreshToken?.trim()) {
    throw new Error('Cannot refresh MCP OAuth tokens: no refresh_token is stored.');
  }
  if (options.expectedIssuer !== undefined && storedTokens.issuer !== options.expectedIssuer) {
    throw new Error(
      `MCP OAuth refresh refused (issuer binding mismatch): expected '${options.expectedIssuer}', token bound to '${storedTokens.issuer}'`,
    );
  }
  if (options.serverUrl !== undefined && !oauthTokenMatchesServerUrl(storedTokens.resource, options.serverUrl)) {
    throw new Error(
      `MCP OAuth refresh refused (resource binding mismatch): token resource '${storedTokens.resource}' does not match server '${options.serverUrl}'`,
    );
  }
  const tokenEndpoint = options.tokenEndpoint?.trim() || storedTokens.tokenEndpoint?.trim();
  if (!tokenEndpoint) {
    throw new Error('Cannot refresh MCP OAuth tokens: no token_endpoint is known for this server.');
  }

  if (options.signal?.aborted) {
    throw mcpRefreshAbortErrorOf(options.signal);
  }
  const canonicalResource = canonicalizeMcpResourceUrl(storedTokens.resource);
  const flightKey = `${options.serverName ?? canonicalResource}|${storedTokens.issuer}|${storedTokens.clientId}`;
  const existingFlight = inFlightMcpRefreshes.get(flightKey);
  if (existingFlight && !existingFlight.controller.signal.aborted) {
    return attachMcpRefreshCaller(existingFlight, options.signal);
  }

  const lockFile = options.lockPath ?? defaultRefreshLockPath();
  // Decouple the shared token refresh from any single caller's AbortSignal:
  // abort it only once every attached caller has aborted.
  const controller = new AbortController();
  const sharedOptions: RefreshMcpOAuthTokensOptions = { ...options, signal: controller.signal };

  const entry: InFlightMcpRefresh = {
    controller,
    activeCallers: 0,
    settled: false,
    promise: Promise.resolve() as unknown as Promise<McpOAuthTokenRecord>,
  };

  const run = (async (): Promise<McpOAuthTokenRecord> => {
    // Check cross-process coordination state: if another process already rotated this token, reload and reuse it.
    if (options.secrets && options.serverName) {
      const peerUpdatedAt = withSyncFileLock(lockFile, () => {
        const doc = readRefreshCoordination(lockFile);
        return doc.entries[flightKey]?.updatedAt ?? 0;
      });
      if (peerUpdatedAt > storedTokens.updatedAt) {
        const reloaded = await loadMcpOAuthTokens(options.secrets, options.serverName);
        if (
          reloaded
          && reloaded.updatedAt > storedTokens.updatedAt
          && reloaded.issuer === storedTokens.issuer
          && (options.serverUrl === undefined || oauthTokenMatchesServerUrl(reloaded.resource, options.serverUrl))
        ) {
          return reloaded;
        }
      }
    }

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: storedTokens.refreshToken!,
      resource: canonicalResource,
    });
    if (options.scopes && options.scopes.length > 0) {
      params.set('scope', options.scopes.join(' '));
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'Cache-Control': 'no-store',
    };
    const resolvedAuthMethod: McpOAuthTokenEndpointAuthMethod = storedTokens.clientSecret
      ? (storedTokens.tokenEndpointAuthMethod && storedTokens.tokenEndpointAuthMethod !== 'none'
          ? storedTokens.tokenEndpointAuthMethod
          : 'client_secret_basic')
      : 'none';
    applyClientAuthentication(headers, params, {
      clientId: storedTokens.clientId,
      clientSecret: storedTokens.clientSecret,
      clientSecretExpiresAt: storedTokens.clientSecretExpiresAt,
      tokenEndpointAuthMethod: resolvedAuthMethod,
    });

    const fetched = await fetchSafeOAuthJson(
      tokenEndpoint,
      'token_endpoint',
      {
        method: 'POST',
        headers,
        body: params.toString(),
      },
      sharedOptions,
    );
    if (!fetched.ok) {
      throw new Error(formatOAuthHttpError(
        'MCP OAuth token refresh',
        fetched.status,
        fetched.oauthError,
        fetched.oauthErrorDescription,
      ));
    }
    if (!isRecord(fetched.body) || typeof fetched.body.access_token !== 'string' || !fetched.body.access_token.trim()) {
      throw new Error('MCP OAuth token refresh did not return an access_token');
    }

    const newRefreshToken = optionalNonEmptyString(fetched.body.refresh_token) ?? storedTokens.refreshToken;
    const tokenType = optionalNonEmptyString(fetched.body.token_type) ?? storedTokens.tokenType ?? 'Bearer';
    const rawExpires = fetched.body.expires_in;
    const expiresSec = typeof rawExpires === 'number' && Number.isFinite(rawExpires)
      ? rawExpires
      : typeof rawExpires === 'string' && rawExpires.trim() !== '' && Number.isFinite(Number(rawExpires))
        ? Number(rawExpires)
        : undefined;
    const newScopes = parseOAuthScopes(fetched.body.scope) ?? storedTokens.scopes;
    const now = Date.now();
    const updatedRecord: McpOAuthTokenRecord = {
      accessToken: fetched.body.access_token,
      ...(newRefreshToken ? { refreshToken: newRefreshToken } : {}),
      tokenType,
      ...(expiresSec !== undefined ? { expiresAt: now + expiresSec * 1000 } : {}),
      ...(newScopes ? { scopes: newScopes } : {}),
      issuer: storedTokens.issuer,
      resource: canonicalResource,
      clientId: storedTokens.clientId,
      ...(storedTokens.clientSecret ? { clientSecret: storedTokens.clientSecret } : {}),
      ...(storedTokens.clientSecretExpiresAt !== undefined ? { clientSecretExpiresAt: storedTokens.clientSecretExpiresAt } : {}),
      tokenEndpointAuthMethod: resolvedAuthMethod,
      tokenEndpoint,
      updatedAt: now,
    };

    if (options.secrets && options.serverName) {
      await storeMcpOAuthTokens(options.secrets, options.serverName, updatedRecord);
      withSyncFileLock(lockFile, () => {
        const doc = readRefreshCoordination(lockFile);
        const nextEntries = Object.assign(Object.create(null) as Record<string, { readonly updatedAt: number; readonly expiresAt?: number | undefined }>, doc.entries);
        nextEntries[flightKey] = {
          updatedAt: updatedRecord.updatedAt,
          ...(updatedRecord.expiresAt !== undefined ? { expiresAt: updatedRecord.expiresAt } : {}),
        };
        writeJsonFileAtomic(lockFile, { version: 1, entries: nextEntries }, { mode: 0o600 });
      });
    }

    return updatedRecord;
  })();

  const started = run.finally(() => {
    entry.settled = true;
    if (inFlightMcpRefreshes.get(flightKey) === entry) {
      inFlightMcpRefreshes.delete(flightKey);
    }
  });
  started.catch(() => undefined);
  const inFlight: InFlightMcpRefresh = Object.assign(entry, { promise: started });
  inFlightMcpRefreshes.set(flightKey, inFlight);
  return attachMcpRefreshCaller(inFlight, options.signal);
}

/**
 * Deterministic SecretStore key for one MCP server's OAuth tokens, inside the
 * declared `GOODVIBES_MCP_OAUTH_` daemon-needed prefix family.
 */
export function mcpOAuthSecretKey(serverName: string): string {
  const clean = serverName.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|(?<!_)_+$/g, '');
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
  if (!isRecord(parsed)) return null;
  const accessToken = optionalNonEmptyString(parsed.accessToken);
  const issuer = optionalNonEmptyString(parsed.issuer);
  const resource = optionalNonEmptyString(parsed.resource);
  const clientId = optionalNonEmptyString(parsed.clientId);
  if (!accessToken || !issuer || !resource || !clientId) {
    return null;
  }
  const refreshToken = optionalNonEmptyString(parsed.refreshToken);
  const scopes = optionalStringList(parsed.scopes);
  const expiresAt = typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) ? parsed.expiresAt : undefined;
  const clientSecret = optionalNonEmptyString(parsed.clientSecret);
  const clientSecretExpiresAt = typeof parsed.clientSecretExpiresAt === 'number' && Number.isFinite(parsed.clientSecretExpiresAt)
    ? parsed.clientSecretExpiresAt
    : undefined;
  const tokenEndpointAuthMethod = optionalTokenEndpointAuthMethod(parsed.tokenEndpointAuthMethod);
  const tokenEndpoint = optionalNonEmptyString(parsed.tokenEndpoint);
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    tokenType: optionalNonEmptyString(parsed.tokenType) ?? 'Bearer',
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(scopes ? { scopes } : {}),
    issuer,
    resource,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    ...(clientSecretExpiresAt !== undefined ? { clientSecretExpiresAt } : {}),
    ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
    updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
  };
}
