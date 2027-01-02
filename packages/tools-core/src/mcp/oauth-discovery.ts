import { createHash, randomBytes } from 'node:crypto';
import { closeSync, futimesSync, mkdirSync, openSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  CloudAddressError,
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  requestUntilSilent,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { firstChars, isThisComputer, unrefTimer } from '@goodvibes/contracts';

function formatSafeOAuthError(json: Record<string, unknown>): string {
  const errCode = typeof json['error'] === 'string' ? json['error'].trim() : '';
  const errDesc = typeof json['error_description'] === 'string' ? json['error_description'].trim() : '';
  const summary = errCode && errDesc ? `${errCode}: ${errDesc}` : errCode || errDesc || 'unknown_error';
  return firstChars(redactLocalText(summary), 240);
}

/** Some services answer a refusal with HTTP 200. Others put an empty `error` beside the token that they give. */
function isRefusalInJson(json: Readonly<Record<string, unknown>>): boolean {
  return typeof json['error'] === 'string' && json['error'] !== '' && !json['access_token'];
}

const SIGN_IN_ADDRESS = 'the address for signing in';
const noDetailsText = (url: string, status: number): string => `${url} gave no details for signing in (HTTP ${status})`;
const noBrowserSignInText = (issuer: string): string => `${issuer} doesn't offer a sign-in in the browser`;
const otherIssuerText = (expected: string, got: string | null | undefined): string =>
  `The sign-in came back from ${got || 'an address that is not named'}, not from ${expected}`;

/**
 * MCP OAuth 2.1 discovery (RFC 9728 PRM, RFC 8414 / OIDC AS), CIMD validation, PKCE S256,
 * RFC 7591 Dynamic Client Registration, RFC 8707/9207 token exchange, and single-flight +
 * file-locked rotating refresh-token renewal.
 */

export const MAX_OAUTH_METADATA_BYTES = 1024 * 1024;

export interface BearerChallenge {
  readonly resourceMetadata?: string | undefined;
  readonly scope?: string | undefined;
  readonly realm?: string | undefined;
  readonly error?: string | undefined;
  readonly errorDescription?: string | undefined;
}

export interface ProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly scopes_supported?: readonly string[] | undefined;
  readonly bearer_methods_supported?: readonly string[] | undefined;
}

export interface AuthorizationServerMetadata {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly registration_endpoint?: string | undefined;
  readonly scopes_supported?: readonly string[] | undefined;
  readonly response_types_supported?: readonly string[] | undefined;
  readonly grant_types_supported?: readonly string[] | undefined;
  readonly token_endpoint_auth_methods_supported?: readonly string[] | undefined;
  readonly code_challenge_methods_supported?: readonly string[] | undefined;
  readonly authorization_response_iss_parameter_supported?: boolean | undefined;
  readonly pkceSupported: boolean;
}

export interface McpOAuthClientRegistration {
  readonly clientId: string;
  readonly clientSecret?: string | undefined;
  readonly clientSecretExpiresAt?: number | undefined;
  /** The user entered the secret, and it can be only its place in a password manager. One that a service gave is taken as it is. */
  readonly isSecretEntered?: boolean | undefined;
  readonly tokenEndpointAuthMethod: 'none' | 'client_secret_basic' | 'client_secret_post';
  readonly redirectUris: readonly string[];
}

export interface McpOAuthTokenRecord {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly refreshToken?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly scope?: string | undefined;
  readonly resource: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret?: string | undefined;
  readonly clientSecretExpiresAt?: number | undefined;
  readonly isSecretEntered?: boolean | undefined;
  readonly tokenEndpoint: string;
  readonly tokenEndpointAuthMethod: 'none' | 'client_secret_basic' | 'client_secret_post';
  /** The host of the token endpoint, when the user allowed signing in at the server's own private address. */
  readonly privateHost?: string | undefined;
}

export interface OAuthFetchOptions {
  readonly allowHttp?: boolean | undefined;
  readonly approvedPrivateHosts?: ReadonlySet<string> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Gives the client secret that the user entered itself. Throws and says why when a password manager doesn't give it. */
  readonly readClientSecret?: ((kept: string) => Promise<string>) | undefined;
}

/**
 * Derive the daemon-scoped SecretStore key for an MCP server's OAuth token record:
 * `GOODVIBES_MCP_OAUTH_<NAME>` (with 12-hex SHA-256 suffix whenever `serverName` contains
 * uppercase letters, non-alphanumerics, or a trailing 12-hex hash-shaped segment so
 * case-sensitive MCP server IDs like `"github"` and `"GitHub"` can never collide).
 */
export function mcpOAuthSecretKey(serverName: string): string {
  const clean = serverName.trim();
  if (/^[a-z0-9_]+$/.test(clean) && !/_[0-9a-f]{12}$/.test(clean)) {
    return `GOODVIBES_MCP_OAUTH_${clean.toUpperCase()}`;
  }
  const slug = clean.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase() || 'SERVER';
  const suffix = createHash('sha256').update(clean).digest('hex').slice(0, 12).toUpperCase();
  return `GOODVIBES_MCP_OAUTH_${slug}_${suffix}`;
}

function findBearerChallengeRest(headerValue: string): string | undefined {
  let inQuotes = false;
  let atChallengeBoundary = true;
  let i = 0;

  while (i < headerValue.length) {
    const ch = headerValue[i]!;
    if (inQuotes) {
      if (ch === '\\' && i + 1 < headerValue.length) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      atChallengeBoundary = false;
      i += 1;
      continue;
    }

    if (atChallengeBoundary) {
      if (ch === ' ' || ch === '\t') {
        i += 1;
        continue;
      }
      if (headerValue.slice(i, i + 6).toLowerCase() === 'bearer') {
        const afterIdx = i + 6;
        const nextCh = headerValue[afterIdx];
        if (nextCh === undefined || nextCh === ',') {
          return '';
        }
        if (nextCh === ' ' || nextCh === '\t') {
          let j = afterIdx;
          while (j < headerValue.length && (headerValue[j] === ' ' || headerValue[j] === '\t')) j += 1;
          if (headerValue[j] !== '=') {
            return headerValue.slice(j);
          }
        }
      }
      atChallengeBoundary = false;
    }

    if (ch === ',') {
      atChallengeBoundary = true;
    }
    i += 1;
  }

  return undefined;
}

/**
 * Parse a `WWW-Authenticate: Bearer ...` challenge header, stopping cleanly before any second scheme
 * (e.g. `, Basic realm=...`) and ignoring `Bearer` tokens inside quoted parameter values.
 */
export function parseWwwAuthenticateBearer(headerValue: string): BearerChallenge | undefined {
  const rest = findBearerChallengeRest(headerValue);
  if (rest === undefined) return undefined;
  const out: Record<string, string> = {};
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && (rest[i] === ' ' || rest[i] === '\t' || rest[i] === ',')) i += 1;
    if (i >= rest.length) break;
    const keyStart = i;
    while (i < rest.length && /[A-Za-z0-9_-]/.test(rest[i]!)) i += 1;
    const key = rest.slice(keyStart, i).toLowerCase();
    while (i < rest.length && (rest[i] === ' ' || rest[i] === '\t')) i += 1;
    if (rest[i] !== '=') {
      // Hit a second auth scheme (e.g. `Basic realm=...`): stop parsing Bearer params!
      break;
    }
    i += 1;
    while (i < rest.length && (rest[i] === ' ' || rest[i] === '\t')) i += 1;
    let val = '';
    if (rest[i] === '"') {
      i += 1;
      while (i < rest.length && rest[i] !== '"') {
        if (rest[i] === '\\' && i + 1 < rest.length) {
          val += rest[i + 1]!;
          i += 2;
        } else {
          val += rest[i]!;
          i += 1;
        }
      }
      if (rest[i] === '"') i += 1;
    } else {
      const valStart = i;
      while (i < rest.length && rest[i] !== ',' && rest[i] !== ' ') i += 1;
      val = rest.slice(valStart, i);
    }
    if (key) out[key] = val;
  }
  return {
    ...(out['resource_metadata'] ? { resourceMetadata: out['resource_metadata'] } : {}),
    ...(out['scope'] ? { scope: out['scope'] } : {}),
    ...(out['realm'] ? { realm: out['realm'] } : {}),
    ...(out['error'] ? { error: out['error'] } : {}),
    ...(out['error_description'] ? { errorDescription: out['error_description'] } : {}),
  };
}

async function resolveSafeOAuthDestination(rawUrl: string, opts?: OAuthFetchOptions): Promise<ResolvedDestination> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`The address for signing in is not a web address: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'https:' && !(opts?.allowHttp && parsed.protocol === 'http:')) {
    throw new Error(`The address for signing in has to begin with https://: ${rawUrl}`);
  }
  if (isCloudMetadataHost(parsed.hostname)) throw new CloudAddressError(parsed.hostname, undefined, SIGN_IN_ADDRESS);
  const useRealTransport = (opts?.fetchImpl ?? fetch) === fetch;
  const hostLower = parsed.hostname.toLowerCase();
  if (opts?.approvedPrivateHosts?.has(hostLower)) {
    return resolveSafeServiceDestination(rawUrl, SIGN_IN_ADDRESS, {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(opts.dnsLookupFn
        ? { dnsLookupFn: opts.dnsLookupFn }
        : !useRealTransport
          ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
          : {}),
      signal: opts.signal,
    });
  }
  if (opts?.allowHttp && isThisComputer(hostLower)) {
    return resolveSafeServiceDestination(rawUrl, SIGN_IN_ADDRESS, {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(opts.dnsLookupFn ? { dnsLookupFn: opts.dnsLookupFn } : {}),
      signal: opts.signal,
    });
  }
  // Everywhere else it is HTTPS, also with allowHttp. That may be a computer in the user's own network, too.
  if (parsed.protocol !== 'https:') {
    throw new Error(`The address for signing in has to begin with https://, except on this computer and at an MCP server in your own network: ${rawUrl}`);
  }
  if (!useRealTransport && !opts?.dnsLookupFn) {
    return { url: assertSafePublicHttpsUrl(rawUrl), addresses: [] };
  }
  return resolveSafePublicDestination(rawUrl, opts?.dnsLookupFn, { requireHttps: true, signal: opts?.signal });
}

/**
 * Validate an OAuth URL through `@goodvibes/sandbox`'s canonical SSRF/metadata boundary.
 */
export async function assertSafeOAuthUrl(rawUrl: string, opts?: OAuthFetchOptions): Promise<URL> {
  const dest = await resolveSafeOAuthDestination(rawUrl, opts);
  return dest.url;
}

/**
 * Validate a Client ID Metadata Document (CIMD) URL: `https://`, non-empty path, no dot segments,
 * no fragment, no userinfo, no IP literal, no loopback, no single-label host.
 */
export function validateClientIdMetadataUrl(rawUrl: string): URL {
  if (/[\u0000-\u0020\u007f]/.test(rawUrl)) {
    throw new Error('CIMD URL must not contain control characters or whitespace');
  }
  if (rawUrl.includes('\\')) {
    throw new Error('CIMD URL must not contain backslashes');
  }
  if (rawUrl.includes('#')) {
    throw new Error('CIMD URL must not include a fragment');
  }
  if (!/^https:\/\/[^/?#@\\]+\//i.test(rawUrl)) {
    throw new Error('CIMD URL must use https:// with an explicit host, no userinfo, and a non-empty path');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid CIMD URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'https:') throw new Error('CIMD URL must use https://');
  if (!parsed.pathname || parsed.pathname === '/') throw new Error('CIMD URL must have a non-empty path');
  if (parsed.hash) throw new Error('CIMD URL must not include a fragment');
  if (parsed.username || parsed.password) throw new Error('CIMD URL must not include userinfo');

  const rawPath = rawUrl.replace(/^https:\/\/[^/?#@\\]+/i, '').split('?', 1)[0] ?? '';
  if (rawPath !== parsed.pathname) {
    throw new Error('CIMD URL path must already be normalized (no dot segments or parser rewrites)');
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    throw new Error('CIMD URL contains invalid percent-encoding');
  }
  const hasDotOrBackslash = (p: string): boolean =>
    p.includes('\\') || p.includes('/./') || p.includes('/../') || p.endsWith('/.') || p.endsWith('/..');
  if (hasDotOrBackslash(rawPath) || hasDotOrBackslash(decodedPath)) {
    throw new Error('CIMD URL must not contain dot segments or backslashes');
  }
  const host = parsed.hostname.toLowerCase();
  const labels = host.replace(/\.$/, '').split('.');
  if (
    labels.length < 2
    || labels.some((l) => l.length === 0)
    || /^\d+\.\d+\.\d+\.\d+$/.test(host)
    || host.includes(':')
    || isRestrictedHost(host)
  ) {
    throw new Error(`CIMD host "${host}" must be a public multi-label domain`);
  }
  return parsed;
}

/** The address answered, with something else than what was asked for. */
class OAuthAnswerError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }

  /** The address has nothing, not only for now. */
  get isFinal(): boolean {
    return this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

/** The server has no place for signing in. */
export class NoSignInPlaceError extends Error {}

export async function fetchSafeOAuthJson(
  rawUrl: string,
  opts?: OAuthFetchOptions & { readonly method?: 'GET' | 'POST' | undefined; readonly headers?: Record<string, string> | undefined; readonly body?: string | undefined },
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> {
  const dest = await resolveSafeOAuthDestination(rawUrl, opts);
  const fetcher = opts?.fetchImpl ?? fetch;
  const request = {
    method: opts?.method ?? 'GET',
    headers: { Accept: 'application/json', ...(opts?.headers ?? {}) },
    ...(opts?.body !== undefined ? { body: opts.body } : {}),
  };
  const res = await requestUntilSilent(dest.url.host, (signal) => (fetcher === fetch
    ? pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { ...request, signal })
    : fetcher(dest.url.toString(), { ...request, redirect: 'manual', signal })), opts?.signal);
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw new OAuthAnswerError(`${rawUrl} points to another address (HTTP ${res.status}), and a sign-in doesn't go there`, res.status);
  }
  const bounded = await readBoundedTextStream(res, MAX_OAUTH_METADATA_BYTES);
  if (bounded.truncated || Buffer.byteLength(bounded.text, 'utf8') > MAX_OAUTH_METADATA_BYTES) {
    throw new OAuthAnswerError(`The answer of ${rawUrl} is too large for one about signing in`, res.status);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bounded.text);
  } catch {
    throw new OAuthAnswerError(noDetailsText(rawUrl, res.status), res.status);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new OAuthAnswerError(noDetailsText(rawUrl, res.status), res.status);
  }
  return { status: res.status, json: parsed as Record<string, unknown> };
}

/** The server was silent for a minute. It isn't asked at its other places too, since each would take as long. */
const wasSilent = (err: unknown): boolean => err instanceof DOMException && err.name === 'TimeoutError';

export function canonicalizeResourceUrl(rawUrl: string): string {
  const u = new URL(rawUrl);
  if (u.username !== '' || u.password !== '' || u.hash !== '') {
    throw new Error(`OAuth resource URL must not contain userinfo or fragment: "${rawUrl}"`);
  }
  const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
  return `${u.origin}${path}${u.search}`;
}

/**
 * RFC 8707 resource match check preventing cross-origin or sibling-path token reuse.
 */
export function oauthTokenMatchesServerUrl(tokenResource: string, serverUrl: string): boolean {
  try {
    const t = new URL(tokenResource);
    const s = new URL(serverUrl);
    if (t.username !== '' || t.password !== '' || t.hash !== '') return false;
    if (s.username !== '' || s.password !== '' || s.hash !== '') return false;
    if (t.origin !== s.origin) return false;
    if (t.search !== '' && t.search !== s.search) return false;
    const tPath = t.pathname.replace(/\/+$/, '') || '/';
    const sPath = s.pathname.replace(/\/+$/, '') || '/';
    if (tPath === '/' || tPath === sPath) return true;
    return sPath.startsWith(`${tPath}/`);
  } catch {
    return false;
  }
}

/**
 * RFC 9728 Protected Resource Metadata discovery: at the address the server named in its refusal, then at the
 * usual places, which many servers have right when what they name is wrong. Throws `NoSignInPlaceError` when
 * none of them has anything.
 */
export async function discoverProtectedResourceMetadata(
  serverUrl: string,
  opts?: OAuthFetchOptions & { readonly challenge?: BearerChallenge | undefined },
): Promise<ProtectedResourceMetadata> {
  const parsedServer = await assertSafeOAuthUrl(serverUrl, opts);
  const pathSuffix = parsedServer.pathname === '/' ? '' : parsedServer.pathname.replace(/\/+$/, '');
  const named = opts?.challenge?.resourceMetadata;
  const usual = `${parsedServer.origin}/.well-known/oauth-protected-resource`;
  /** Details at the place for the server's own path are for exactly that address, those elsewhere may be for all of the server. */
  const candidates: ReadonlyArray<{ readonly url: string; readonly mayCoverMore: boolean }> = [
    ...(named ? [{ url: named, mayCoverMore: true }] : []),
    { url: `${usual}${pathSuffix}`, mayCoverMore: false },
    ...(pathSuffix ? [{ url: usual, mayCoverMore: true }] : []),
  ];

  const failures: Error[] = [];
  let silentOrigin: string | undefined;
  for (const cand of candidates) {
    if (silentOrigin !== undefined && new URL(cand.url).origin === silentOrigin) continue;
    try {
      const { status, json } = await fetchSafeOAuthJson(cand.url, opts);
      if (status !== 200) throw new OAuthAnswerError(noDetailsText(cand.url, status), status);
      const resource = typeof json['resource'] === 'string' ? json['resource'] : '';
      const authServers = Array.isArray(json['authorization_servers'])
        ? json['authorization_servers'].filter((x): x is string => typeof x === 'string' && x.length > 0)
        : [];
      if (!resource || authServers.length === 0) {
        throw new Error(`${cand.url} doesn't say where to sign in`);
      }
      const canonServer = canonicalizeResourceUrl(serverUrl);
      const canonRes = canonicalizeResourceUrl(resource);
      const validResource = cand.mayCoverMore
        ? oauthTokenMatchesServerUrl(canonRes, canonServer)
        : canonRes === canonServer;
      if (!validResource) {
        throw new Error(`The sign-in that the server offers is for another address: ${canonRes}, not ${canonServer}`);
      }
      const bearerMethods = Array.isArray(json['bearer_methods_supported'])
        ? json['bearer_methods_supported'].filter((x): x is string => typeof x === 'string')
        : undefined;
      if (bearerMethods && !bearerMethods.includes('header')) {
        throw new Error(`The server wants its sign-in sent in a way that GoodVibes doesn't know (${cand.url})`);
      }
      const scopes = Array.isArray(json['scopes_supported'])
        ? json['scopes_supported'].filter((x): x is string => typeof x === 'string')
        : undefined;
      return {
        resource,
        authorization_servers: authServers,
        ...(scopes ? { scopes_supported: scopes } : {}),
        ...(bearerMethods ? { bearer_methods_supported: bearerMethods } : {}),
      };
    } catch (err) {
      failures.push(err instanceof Error ? err : new Error(String(err)));
      if (wasSilent(err)) silentOrigin = new URL(cand.url).origin;
    }
  }
  // What is wrong with the address the server names says more than that the usual places have nothing.
  const why = (named ? failures[0] : failures.at(-1)) ?? new Error(`${serverUrl} doesn't say where to sign in`);
  throw failures.every((err) => err instanceof OAuthAnswerError && err.isFinal) ? new NoSignInPlaceError(why.message) : why;
}

/**
 * RFC 8414 / OIDC Authorization Server Metadata discovery with exact issuer verification and fail-closed PKCE S256.
 */
export async function discoverAuthorizationServerMetadata(
  authServerUrl: string,
  opts?: OAuthFetchOptions,
): Promise<AuthorizationServerMetadata> {
  const parsed = await assertSafeOAuthUrl(authServerUrl, opts);
  const pathPart = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  const urls = pathPart
    ? [
        `${parsed.origin}/.well-known/oauth-authorization-server${pathPart}`,
        `${parsed.origin}/.well-known/openid-configuration${pathPart}`,
        `${parsed.origin}${pathPart}/.well-known/openid-configuration`,
      ]
    : [
        `${parsed.origin}/.well-known/oauth-authorization-server`,
        `${parsed.origin}/.well-known/openid-configuration`,
      ];

  let lastErr: Error | undefined;
  for (const url of urls) {
    try {
      const { status, json } = await fetchSafeOAuthJson(url, opts);
      if (status !== 200) {
        lastErr = new Error(noDetailsText(url, status));
        continue;
      }
      const issuer = typeof json['issuer'] === 'string' ? json['issuer'] : '';
      // RFC 8414 §3.3 exact string issuer comparison (no trailing-slash folding)
      if (issuer !== authServerUrl) {
        throw new Error(`${url} is about signing in at another address: ${issuer || 'none'}, not ${authServerUrl}`);
      }
      const authEp = typeof json['authorization_endpoint'] === 'string' ? json['authorization_endpoint'] : '';
      const tokenEp = typeof json['token_endpoint'] === 'string' ? json['token_endpoint'] : '';
      if (!authEp || !tokenEp) {
        throw new Error(`${url} doesn't name the page to sign in on`);
      }
      await assertSafeOAuthUrl(authEp, opts);
      await assertSafeOAuthUrl(tokenEp, opts);
      if (typeof json['registration_endpoint'] === 'string' && json['registration_endpoint']) {
        await assertSafeOAuthUrl(json['registration_endpoint'], opts);
      }
      const respTypes = Array.isArray(json['response_types_supported'])
        ? json['response_types_supported'].filter((x): x is string => typeof x === 'string')
        : undefined;
      if (respTypes && !respTypes.includes('code')) {
        throw new Error(noBrowserSignInText(authServerUrl));
      }
      const grantTypes = Array.isArray(json['grant_types_supported'])
        ? json['grant_types_supported'].filter((x): x is string => typeof x === 'string')
        : undefined;
      if (grantTypes && !grantTypes.includes('authorization_code')) {
        throw new Error(noBrowserSignInText(authServerUrl));
      }
      const challengeMethods = Array.isArray(json['code_challenge_methods_supported'])
        ? json['code_challenge_methods_supported'].filter((x): x is string => typeof x === 'string')
        : undefined;
      const pkceSupported = Boolean(challengeMethods?.includes('S256'));
      return {
        issuer,
        authorization_endpoint: authEp,
        token_endpoint: tokenEp,
        ...(typeof json['registration_endpoint'] === 'string' ? { registration_endpoint: json['registration_endpoint'] } : {}),
        ...(Array.isArray(json['scopes_supported']) ? { scopes_supported: json['scopes_supported'].filter((x): x is string => typeof x === 'string') } : {}),
        ...(respTypes ? { response_types_supported: respTypes } : {}),
        ...(grantTypes ? { grant_types_supported: grantTypes } : {}),
        ...(Array.isArray(json['token_endpoint_auth_methods_supported']) ? { token_endpoint_auth_methods_supported: json['token_endpoint_auth_methods_supported'].filter((x): x is string => typeof x === 'string') } : {}),
        ...(challengeMethods ? { code_challenge_methods_supported: challengeMethods } : {}),
        ...(typeof json['authorization_response_iss_parameter_supported'] === 'boolean' ? { authorization_response_iss_parameter_supported: json['authorization_response_iss_parameter_supported'] } : {}),
        pkceSupported,
      };
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (wasSilent(err)) break;
    }
  }
  throw lastErr ?? new Error(`${authServerUrl} doesn't name the page to sign in on`);
}

const FORBIDDEN_REDIRECT_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:']);

/**
 * Validate an OAuth 2.1 / RFC 6749 §3.1.2 `redirect_uri`:
 * - Must be a valid absolute URL with no `#fragment` and no embedded credentials (`username`/`password`).
 * - Forbids dangerous schemes (`javascript:`, `data:`, `file:`, `vbscript:`, `blob:`).
 * - Allows `https:` (excluding cloud metadata hosts), loopback `http:` (127.0.0.0/8, `[::1]`, `localhost`),
 *   or an explicitly allowlisted native URI scheme.
 */
export function validateMcpOAuthRedirectUri(
  redirectUri: string,
  options?: { readonly allowedNativeSchemes?: readonly string[] | undefined },
): string {
  const trimmed = redirectUri.trim();
  if (!trimmed) {
    throw new Error('OAuth redirect_uri must be a non-empty URL.');
  }
  if (trimmed.includes('#')) {
    throw new Error(`Refused OAuth redirect_uri containing a fragment: "${trimmed}".`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid OAuth redirect_uri URL: "${trimmed}".`);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error(`Refused OAuth redirect_uri with userinfo or fragment: "${trimmed}".`);
  }
  const proto = parsed.protocol.toLowerCase();
  if (FORBIDDEN_REDIRECT_SCHEMES.has(proto)) {
    throw new Error(`Refused unsafe OAuth redirect_uri scheme "${proto}".`);
  }
  const host = parsed.hostname.toLowerCase();
  if (proto === 'https:') {
    if (isCloudMetadataHost(host)) throw new CloudAddressError(host, undefined, 'the address to return to after signing in');
    return trimmed;
  }
  if (proto === 'http:') {
    if (!isThisComputer(host)) {
      throw new Error(`Refused non-loopback http:// OAuth redirect_uri "${trimmed}" (expected https: or loopback http:).`);
    }
    return trimmed;
  }
  const allowedNative = new Set(
    (options?.allowedNativeSchemes ?? []).map((s) => (s.endsWith(':') ? s.toLowerCase() : `${s.toLowerCase()}:`)),
  );
  if (allowedNative.has(proto)) {
    return trimmed;
  }
  throw new Error(`Refused unsupported OAuth redirect_uri scheme "${proto}" (expected https: or loopback http:).`);
}

/**
 * Build an OAuth 2.1 PKCE S256 authorization URL with RFC 8707 `resource` binding.
 */
export function buildMcpOAuthPkceAuthorization(params: {
  readonly asMetadata: AuthorizationServerMetadata;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly resourceUrl: string;
  readonly callerScope?: string | undefined;
  readonly challengeScope?: string | undefined;
  readonly prmScopes?: readonly string[] | undefined;
  readonly allowedNativeSchemes?: readonly string[] | undefined;
  /** Hosts whose sign-in page may be opened without HTTPS, besides this computer. */
  readonly plainHttpHosts?: ReadonlySet<string> | undefined;
}): {
  readonly authorizationUrl: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly resource: string;
} {
  if (!params.asMetadata.pkceSupported) {
    throw new Error(`The sign-in at ${params.asMetadata.issuer} isn't protected against being intercepted (it doesn't offer PKCE), so GoodVibes doesn't start it.`);
  }
  const safeRedirectUri = validateMcpOAuthRedirectUri(params.redirectUri, {
    allowedNativeSchemes: params.allowedNativeSchemes,
  });
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');
  const resource = canonicalizeResourceUrl(params.resourceUrl);
  const scope =
    params.callerScope
    ?? params.challengeScope
    ?? (params.prmScopes?.length ? params.prmScopes.join(' ') : undefined)
    ?? (params.asMetadata.scopes_supported?.length ? params.asMetadata.scopes_supported.join(' ') : undefined);

  const url = new URL(params.asMetadata.authorization_endpoint);
  if (url.username || url.password || url.hash || params.asMetadata.authorization_endpoint.includes('#')) {
    throw new Error(`Refused authorization_endpoint with userinfo or fragment "${params.asMetadata.authorization_endpoint}".`);
  }
  const authHost = url.hostname.toLowerCase();
  if (isCloudMetadataHost(authHost)) throw new CloudAddressError(authHost, undefined, SIGN_IN_ADDRESS);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (isThisComputer(authHost) || params.plainHttpHosts?.has(authHost)))) {
    throw new Error(`Refused unsafe authorization_endpoint scheme "${url.protocol}" (expected https: or loopback http:).`);
  }
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', safeRedirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', resource);
  if (scope) url.searchParams.set('scope', scope);

  return { authorizationUrl: url.toString(), state, codeVerifier, codeChallenge, resource };
}

/** The sign-in service doesn't let apps register themselves: the user registers one there by hand. */
export class McpOAuthNoRegistrationError extends Error {
  constructor(readonly issuer: string) {
    super(`${new URL(issuer).host} does not let apps register by themselves.`);
  }
}

/** Some services name the address for it and let nobody in there, or only the apps they know. */
const refusesToRegister = (status: number): boolean => status >= 400 && status < 500 && status !== 408 && status !== 429;

/** A client that the user registered by hand, with its secret if it has one. */
export function ownMcpOAuthClient(
  { token_endpoint_auth_methods_supported: ways }: AuthorizationServerMetadata,
  { clientId, clientSecret, isSecretEntered, redirectUri }: Pick<McpOAuthClientRegistration, 'clientId' | 'clientSecret' | 'isSecretEntered'> & { readonly redirectUri: string },
): McpOAuthClientRegistration {
  // A service that names no way takes the secret in the header (RFC 8414).
  const isInForm = ways?.includes('client_secret_post') === true && !ways.includes('client_secret_basic');
  return {
    clientId,
    ...(clientSecret ? { clientSecret, ...(isSecretEntered ? { isSecretEntered } : {}) } : {}),
    tokenEndpointAuthMethod: !clientSecret ? 'none' : isInForm ? 'client_secret_post' : 'client_secret_basic',
    redirectUris: [redirectUri],
  };
}

/**
 * RFC 7591 Dynamic Client Registration.
 */
export async function registerMcpOAuthClient(
  asMetadata: AuthorizationServerMetadata,
  params: {
    readonly clientName: string;
    readonly redirectUris: readonly string[];
    readonly scope?: string | undefined;
    readonly allowedNativeSchemes?: readonly string[] | undefined;
  },
  opts?: OAuthFetchOptions,
): Promise<McpOAuthClientRegistration> {
  if (!asMetadata.registration_endpoint) throw new McpOAuthNoRegistrationError(asMetadata.issuer);
  if (!Array.isArray(params.redirectUris) || params.redirectUris.length === 0) {
    throw new Error('OAuth dynamic client registration requires at least one valid redirect_uri.');
  }
  const safeRedirectUris = params.redirectUris.map((uri) =>
    validateMcpOAuthRedirectUri(uri, { allowedNativeSchemes: params.allowedNativeSchemes }),
  );
  const supported = asMetadata.token_endpoint_auth_methods_supported ?? ['none'];
  const preferredMethod: 'none' | 'client_secret_basic' | 'client_secret_post' = supported.includes('none')
    ? 'none'
    : supported.includes('client_secret_basic')
      ? 'client_secret_basic'
      : 'client_secret_post';

  const { status, json } = await fetchSafeOAuthJson(asMetadata.registration_endpoint, {
    ...opts,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: params.clientName,
      redirect_uris: safeRedirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: preferredMethod,
      ...(params.scope ? { scope: params.scope } : {}),
    }),
  }).catch((err: unknown) => {
    throw err instanceof OAuthAnswerError && refusesToRegister(err.status) ? new McpOAuthNoRegistrationError(asMetadata.issuer) : err;
  });
  if (refusesToRegister(status)) throw new McpOAuthNoRegistrationError(asMetadata.issuer);
  if (status !== 200 && status !== 201) {
    throw new Error(`${asMetadata.issuer} refused to register GoodVibes for a sign-in (HTTP ${status}): ${formatSafeOAuthError(json)}`);
  }
  const clientId = typeof json['client_id'] === 'string' ? json['client_id'] : '';
  if (!clientId) throw new Error(`${asMetadata.issuer} registered GoodVibes for a sign-in without giving it a client ID`);
  const echoedUris = Array.isArray(json['redirect_uris'])
    ? json['redirect_uris'].filter((x): x is string => typeof x === 'string')
    : [];
  for (const reqUri of safeRedirectUris) {
    if (!echoedUris.includes(reqUri)) {
      throw new Error(`${asMetadata.issuer} doesn't accept the address a sign-in comes back to: ${reqUri}`);
    }
  }
  const authMethodRaw = typeof json['token_endpoint_auth_method'] === 'string' ? json['token_endpoint_auth_method'] : preferredMethod;
  const tokenEndpointAuthMethod: 'none' | 'client_secret_basic' | 'client_secret_post' =
    authMethodRaw === 'client_secret_basic' || authMethodRaw === 'client_secret_post' ? authMethodRaw : 'none';
  return {
    clientId,
    ...(typeof json['client_secret'] === 'string' ? { clientSecret: json['client_secret'] } : {}),
    ...(typeof json['client_secret_expires_at'] === 'number' ? { clientSecretExpiresAt: json['client_secret_expires_at'] } : {}),
    tokenEndpointAuthMethod,
    redirectUris: echoedUris,
  };
}

/**
 * RFC 9207 §2.4 callback issuer verification.
 */
export function verifyOAuthCallbackIssuer(
  asMetadata: AuthorizationServerMetadata,
  callbackIss: string | null | undefined,
): void {
  if (asMetadata.authorization_response_iss_parameter_supported) {
    if (!callbackIss || callbackIss !== asMetadata.issuer) {
      throw new Error(otherIssuerText(asMetadata.issuer, callbackIss));
    }
  } else if (callbackIss && callbackIss !== asMetadata.issuer) {
    throw new Error(otherIssuerText(asMetadata.issuer, callbackIss));
  }
}

async function applyClientAuth(
  headers: Record<string, string>,
  form: URLSearchParams,
  { tokenEndpointAuthMethod: authMethod, clientId, clientSecret: kept, isSecretEntered }: Omit<McpOAuthClientRegistration, 'redirectUris'>,
  readClientSecret: OAuthFetchOptions['readClientSecret'],
): Promise<void> {
  const clientSecret = kept !== undefined && isSecretEntered && readClientSecret ? await readClientSecret(kept) : kept;
  if (authMethod === 'client_secret_basic' && clientSecret !== undefined) {
    const encoded = Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`, 'utf8').toString('base64');
    headers['Authorization'] = `Basic ${encoded}`;
  } else {
    form.set('client_id', clientId);
    if (authMethod === 'client_secret_post' && clientSecret !== undefined) {
      form.set('client_secret', clientSecret);
    }
  }
}

const SAFE_OAUTH_TOKEN_RE = /^[\x21-\x7e]+$/;

function parseValidatedOAuthTokenFields(
  json: Readonly<Record<string, unknown>>,
  fallbackTokenType = 'Bearer',
): {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly refreshToken?: string | undefined;
  readonly expiresIn?: number | undefined;
  readonly scope?: string | undefined;
} {
  const accessToken = typeof json['access_token'] === 'string' ? json['access_token'] : '';
  if (!accessToken) {
    throw new Error('OAuth token response missing access_token');
  }
  if (!SAFE_OAUTH_TOKEN_RE.test(accessToken)) {
    throw new Error('OAuth token response contains invalid characters in access_token');
  }
  const rawTokenType = json['token_type'];
  let tokenType = fallbackTokenType;
  if (rawTokenType !== undefined) {
    if (typeof rawTokenType !== 'string' || !/^bearer$/i.test(rawTokenType.trim())) {
      throw new Error(`Unsupported OAuth token_type "${String(rawTokenType)}" (expected Bearer)`);
    }
    tokenType = 'Bearer';
  }
  let refreshToken: string | undefined;
  if (typeof json['refresh_token'] === 'string' && json['refresh_token'].length > 0) {
    if (!SAFE_OAUTH_TOKEN_RE.test(json['refresh_token'])) {
      throw new Error('OAuth token response contains invalid characters in refresh_token');
    }
    refreshToken = json['refresh_token'];
  }
  const expiresIn = typeof json['expires_in'] === 'number' && Number.isFinite(json['expires_in'])
    ? json['expires_in']
    : undefined;
  const scope = typeof json['scope'] === 'string' && json['scope'].trim().length > 0
    ? json['scope']
    : undefined;
  return {
    accessToken,
    tokenType,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(expiresIn !== undefined ? { expiresIn } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

export async function exchangeMcpOAuthCode(
  params: {
    readonly asMetadata: AuthorizationServerMetadata;
    readonly registration: McpOAuthClientRegistration;
    readonly code: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
    readonly resourceUrl: string;
    readonly callbackIss?: string | null | undefined;
  },
  opts?: OAuthFetchOptions,
): Promise<McpOAuthTokenRecord> {
  verifyOAuthCallbackIssuer(params.asMetadata, params.callbackIss);
  const resource = canonicalizeResourceUrl(params.resourceUrl);
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    code_verifier: params.codeVerifier,
    redirect_uri: params.redirectUri,
    resource,
  });
  await applyClientAuth(headers, form, params.registration, opts?.readClientSecret);

  const { status, json } = await fetchSafeOAuthJson(params.asMetadata.token_endpoint, {
    ...opts,
    method: 'POST',
    headers,
    body: form.toString(),
  });
  const tokenHost = hostOf(params.asMetadata.token_endpoint);
  if (status !== 200 || isRefusalInJson(json)) {
    const isAboutClient = json['error'] === 'invalid_client';
    throw new Error(`${tokenHost} refused the sign-in: ${isAboutClient ? 'the client ID or the client secret is wrong or missing. It said ' : ''}${formatSafeOAuthError(json)} (HTTP ${status})`);
  }
  const validated = parseValidatedOAuthTokenFields(json, 'Bearer');
  return {
    accessToken: validated.accessToken,
    tokenType: validated.tokenType,
    ...(validated.refreshToken !== undefined ? { refreshToken: validated.refreshToken } : {}),
    ...(validated.expiresIn !== undefined ? { expiresAt: Date.now() + validated.expiresIn * 1_000 } : {}),
    ...(validated.scope !== undefined ? { scope: validated.scope } : {}),
    resource,
    issuer: params.asMetadata.issuer,
    clientId: params.registration.clientId,
    ...(params.registration.clientSecret !== undefined ? { clientSecret: params.registration.clientSecret } : {}),
    ...(params.registration.clientSecretExpiresAt !== undefined ? { clientSecretExpiresAt: params.registration.clientSecretExpiresAt } : {}),
    ...(params.registration.isSecretEntered ? { isSecretEntered: true } : {}),
    tokenEndpoint: params.asMetadata.token_endpoint,
    tokenEndpointAuthMethod: params.registration.tokenEndpointAuthMethod,
    ...(opts?.approvedPrivateHosts?.has(tokenHost) ? { privateHost: tokenHost } : {}),
  };
}

function hostOf(url: string): string {
  return new URL(url).hostname.toLowerCase();
}

/**
 * The private host a sign-in may be renewed at. GoodVibes 4.4.0 and older did not store that the user allowed
 * it, but signed in at the server's own private address only when they had.
 */
function allowedPrivateHost({ privateHost, tokenEndpoint, resource }: McpOAuthTokenRecord): string | undefined {
  if (privateHost) return privateHost;
  const host = hostOf(tokenEndpoint);
  return host === hostOf(resource) && isRestrictedHost(host) ? host : undefined;
}

/** Who holds the lock shows more often than this that it still works. After that long without a sign it is gone. */
const LOCK_IS_LEFT_MS = 30_000;

async function withExclusiveFileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  let fd: number | undefined;
  let backoffMs = 15;
  while (fd === undefined) {
    try {
      fd = openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_IS_LEFT_MS) {
          try { unlinkSync(lockPath); } catch { /* raced */ }
          continue;
        }
      } catch {
        continue;
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, backoffMs);
        unrefTimer(t);
      });
      backoffMs = Math.min(200, backoffMs * 2);
    }
  }
  const held = fd;
  const sign = setInterval(() => {
    try { futimesSync(held, new Date(), new Date()); } catch { /* the others wait shorter then */ }
  }, LOCK_IS_LEFT_MS / 3);
  unrefTimer(sign);
  try {
    return await fn();
  } finally {
    clearInterval(sign);
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(lockPath); } catch { /* ignore */ }
  }
}

interface InFlightMcpRefreshWaiter {
  readonly saveToken: (updated: McpOAuthTokenRecord) => Promise<void> | void;
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
}

interface InFlightMcpRefreshState {
  readonly refreshToken: string;
  readonly waiters: InFlightMcpRefreshWaiter[];
  sealed: boolean;
  resolvedToken?: McpOAuthTokenRecord | undefined;
}

interface InFlightMcpRefreshEntry {
  readonly promise: Promise<McpOAuthTokenRecord>;
  readonly state: InFlightMcpRefreshState;
}

const inFlightMcpRefreshes = new Map<string, InFlightMcpRefreshEntry>();

/** A sign-in that cannot be renewed any more: only a new one helps. */
export class McpSignInOverError extends Error {}

const SIGN_IN_OVER = 'The sign-in to the MCP server has ended. Sign in to it again.';

/**
 * Single-flight + file-locked OAuth refresh preventing rotating refresh tokens from being double-spent.
 */
export async function refreshMcpOAuthTokens(
  token: McpOAuthTokenRecord,
  serverUrl: string,
  opts?: OAuthFetchOptions & {
    readonly lockDir?: string | undefined;
    readonly loadLatestToken?: (() => Promise<McpOAuthTokenRecord | undefined> | McpOAuthTokenRecord | undefined) | undefined;
    readonly saveToken?: ((updated: McpOAuthTokenRecord) => Promise<void> | void) | undefined;
  },
): Promise<McpOAuthTokenRecord> {
  if (!token.refreshToken) {
    throw new Error('Cannot refresh MCP OAuth token: no refresh_token present.');
  }
  if (!oauthTokenMatchesServerUrl(token.resource, serverUrl)) {
    throw new Error(`Refused cross-origin OAuth token refresh: token resource "${token.resource}" does not match server "${serverUrl}".`);
  }
  if (token.clientSecretExpiresAt !== undefined && token.clientSecretExpiresAt > 0 && Date.now() >= token.clientSecretExpiresAt * 1_000) {
    throw new McpSignInOverError(SIGN_IN_OVER);
  }

  // Key both in-process single-flight and cross-process exclusive file lock on the token family
  // (issuer, clientId, resource) rather than refreshToken digest so callers holding older vs rotated
  // refresh tokens serialize before reading loadLatestToken() and never double-spend a rotating token.
  const key = `${token.issuer}::${token.clientId}::${token.resource}`;
  let existing = inFlightMcpRefreshes.get(key);
  while (existing && !existing.state.sealed && existing.state.refreshToken !== token.refreshToken) {
    // This sign-in before it was renewed, or that of another account: `loadLatestToken` has the right one afterwards.
    await existing.promise.catch(() => {});
    existing = inFlightMcpRefreshes.get(key);
  }
  if (existing && !existing.state.sealed) {
    let waiterPromise: Promise<void> | undefined;
    if (opts?.saveToken) {
      let resolveWaiter!: () => void;
      let rejectWaiter!: (err: unknown) => void;
      waiterPromise = new Promise<void>((res, rej) => {
        resolveWaiter = res;
        rejectWaiter = rej;
      });
      waiterPromise.catch(() => {});
      existing.state.waiters.push({
        saveToken: opts.saveToken,
        resolve: resolveWaiter,
        reject: rejectWaiter,
      });
    }
    let updated: McpOAuthTokenRecord;
    try {
      updated = await existing.promise;
    } catch (err) {
      if (existing.state.resolvedToken !== undefined) {
        updated = existing.state.resolvedToken;
      } else {
        throw err;
      }
    }
    if (waiterPromise) {
      await waiterPromise;
    }
    return updated;
  }

  const state: InFlightMcpRefreshState = {
    refreshToken: token.refreshToken,
    waiters: [],
    sealed: false,
  };
  const sealAndDetach = (): void => {
    state.sealed = true;
    if (inFlightMcpRefreshes.get(key)?.state === state) {
      inFlightMcpRefreshes.delete(key);
    }
  };

  const doRefresh = async (): Promise<McpOAuthTokenRecord> => {
    const run = async (): Promise<McpOAuthTokenRecord> => {
      // Re-read the latest persisted token inside the exclusive lock so sibling processes
      // never double-spend an already-rotated refresh token.
      const latest = await opts?.loadLatestToken?.();
      if (latest && oauthTokenMatchesServerUrl(latest.resource, serverUrl)) {
        const rotatedAccess = latest.accessToken !== token.accessToken;
        const rotatedRefresh = Boolean(latest.refreshToken && latest.refreshToken !== token.refreshToken);
        const stillFresh = latest.expiresAt === undefined || latest.expiresAt > Date.now() + 30_000;
        if ((rotatedAccess || rotatedRefresh) && stillFresh) {
          sealAndDetach();
          for (const w of state.waiters) w.resolve();
          state.waiters.length = 0;
          return latest;
        }
      }
      const active = latest && latest.refreshToken && oauthTokenMatchesServerUrl(latest.resource, serverUrl) ? latest : token;
      if (active.clientSecretExpiresAt !== undefined && active.clientSecretExpiresAt > 0 && Date.now() >= active.clientSecretExpiresAt * 1_000) {
        throw new McpSignInOverError(SIGN_IN_OVER);
      }

      const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: active.refreshToken!,
        resource: active.resource,
      });
      await applyClientAuth(headers, form, active, opts?.readClientSecret);
      const privateHost = allowedPrivateHost(active);
      const { status, json } = await fetchSafeOAuthJson(active.tokenEndpoint, {
        ...opts,
        ...(privateHost ? { approvedPrivateHosts: new Set([privateHost]) } : {}),
        method: 'POST',
        headers,
        body: form.toString(),
        // Decouple shared refresh request from single caller abort signal
        signal: undefined,
      });
      const code = json['error'];
      const isRefusedWith200 = status === 200 && isRefusalInJson(json);
      if (status !== 200 || isRefusedWith200) {
        const said = `HTTP ${status}, ${formatSafeOAuthError(json)}`;
        const isRefused = isRefusedWith200
          ? code !== 'temporarily_unavailable' && code !== 'server_error' && code !== 'slow_down'
          : status >= 400 && status < 500 && status !== 408 && status !== 429;
        throw isRefused
          ? new McpSignInOverError(`${SIGN_IN_OVER} The server does not renew it (${said}).`)
          : new Error(`The sign-in to the MCP server could not be renewed (${said}).`);
      }
      const validated = parseValidatedOAuthTokenFields(json, active.tokenType);
      const { expiresAt: _oldExp, ...rest } = active;
      const updated: McpOAuthTokenRecord = {
        ...rest,
        accessToken: validated.accessToken,
        tokenType: validated.tokenType,
        refreshToken: validated.refreshToken ?? active.refreshToken,
        ...(validated.expiresIn !== undefined ? { expiresAt: Date.now() + validated.expiresIn * 1_000 } : {}),
        ...(validated.scope !== undefined ? { scope: validated.scope } : {}),
      };
      // Seal before running saveToken callbacks so every coalesced caller's saveToken
      // executes strictly inside the exclusive file lock and never replays after lock release.
      // Always run coalesced waiters' saveToken callbacks even if the leader's saveToken throws
      // so a rotated refresh token is not lost.
      state.resolvedToken = updated;
      sealAndDetach();
      let leaderSaveErr: unknown;
      let hasLeaderSaveErr = false;
      if (opts?.saveToken) {
        try {
          await opts.saveToken(updated);
        } catch (err) {
          hasLeaderSaveErr = true;
          leaderSaveErr = err;
        }
      }
      for (const w of state.waiters) {
        try {
          await w.saveToken(updated);
          w.resolve();
        } catch (err) {
          w.reject(err);
        }
      }
      state.waiters.length = 0;
      if (hasLeaderSaveErr) {
        throw leaderSaveErr;
      }
      return updated;
    };
    if (opts?.lockDir) {
      const lockFile = join(opts.lockDir, `mcp-oauth-refresh-${createHash('sha256').update(key).digest('hex').slice(0, 24)}.lock`);
      return withExclusiveFileLock(lockFile, run);
    }
    return run();
  };

  const promise = doRefresh().finally(() => {
    sealAndDetach();
    for (const w of state.waiters) w.resolve();
    state.waiters.length = 0;
  });
  inFlightMcpRefreshes.set(key, { promise, state });
  return promise;
}
