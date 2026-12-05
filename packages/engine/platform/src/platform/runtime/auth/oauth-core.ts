import type { OAuthProviderConfig } from '../../config/subscriptions.js';
import { createSha256Hash, randomBytesBase64url } from './crypto-adapter.js';

import type { OAuthStartState, OAuthTokenPayload } from '../../../client-auth/oauth-types.js';
import { createTimeoutController, instrumentedFetch } from '../../utils/fetch-with-timeout.js';
export type { OAuthStartState, OAuthTokenPayload } from '../../../client-auth/oauth-types.js';

/** RFC 7636 §4.1 code_verifier grammar: 43..128 unreserved URI characters. */
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

/** Maximum OAuth token endpoint response size (1 MiB). */
const MAX_OAUTH_TOKEN_RESPONSE_BYTES = 1024 * 1024;

export function isValidPkceVerifier(verifier: string): boolean {
  return PKCE_VERIFIER_RE.test(verifier);
}

export function assertValidPkceVerifier(verifier: string): void {
  if (!isValidPkceVerifier(verifier)) {
    throw new Error('Invalid PKCE code_verifier: must be 43 to 128 characters from [A-Za-z0-9._~-] (RFC 7636 §4.1).');
  }
}

export function createOAuthState(bytes = 24): string {
  return randomBytesBase64url(bytes);
}

export function createPkceVerifier(bytes = 32): string {
  if (!Number.isInteger(bytes) || bytes < 32 || bytes > 96) {
    throw new RangeError('PKCE code_verifier entropy must be an integer between 32 and 96 bytes (RFC 7636 §4.1).');
  }
  const verifier = randomBytesBase64url(bytes);
  assertValidPkceVerifier(verifier);
  return verifier;
}

export async function createPkceChallenge(verifier: string): Promise<string> {
  return createSha256Hash(verifier);
}

export function parseOAuthScopes(raw: unknown): readonly string[] | undefined {
  if (typeof raw !== 'string') return undefined;
  const scopes = raw.split(' ').map((value) => value.trim()).filter(Boolean);
  return scopes.length > 0 ? scopes : undefined;
}

export async function buildOAuthAuthorizationStart(
  config: OAuthProviderConfig,
  input?: {
    readonly state?: string | undefined;
    readonly verifier?: string | undefined;
    readonly redirectUri?: string | undefined;
  },
): Promise<OAuthStartState> {
  const state = input?.state ?? createOAuthState();
  const verifier = input?.verifier ?? createPkceVerifier();
  const redirectUri = input?.redirectUri ?? config.redirectUri;
  const url = new URL(config.authUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  if (config.scopes && config.scopes.length > 0) {
    url.searchParams.set('scope', config.scopes.join(' '));
  }
  if (config.audience) {
    url.searchParams.set('audience', config.audience);
  }
  if (config.usePkce ?? true) {
    assertValidPkceVerifier(verifier);
    url.searchParams.set('code_challenge', await createPkceChallenge(verifier));
    url.searchParams.set('code_challenge_method', 'S256');
  }
  for (const [key, value] of Object.entries(config.authParams ?? {})) {
    url.searchParams.set(key, value);
  }
  return {
    authorizationUrl: url.toString(),
    state,
    verifier,
    redirectUri,
  };
}

/**
 * A token endpoint that ANSWERED, with a non-ok status. Distinguishable from
 * transport failures (which throw plain fetch errors) so a caller can tell
 * "the authorization server refused this grant" (4xx: the session is dead,
 * re-login) from "the authorization server is unreachable or broken" (5xx or
 * no answer: the session's state is unknown, do not tell the user to
 * re-login).
 */
export class OAuthTokenExchangeError extends Error {
  /** The `error` code of an RFC 6749 error answer (`invalid_grant`, ...), when the body carried one. */
  readonly oauthError: string | undefined;
  constructor(message: string, readonly status: number, oauthError?: string) {
    super(message);
    this.name = 'OAuthTokenExchangeError';
    this.oauthError = oauthError;
  }
}

function sanitizeOAuthErrorText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

/** Extract RFC 6749 §5.2 `error` and `error_description` without leaking raw response bodies. */
function parseOAuthErrorBody(text: string): { readonly error?: string | undefined; readonly errorDescription?: string | undefined } {
  try {
    const parsed = JSON.parse(text) as { error?: unknown; error_description?: unknown };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const error = sanitizeOAuthErrorText(parsed.error, 64);
    const errorDescription = sanitizeOAuthErrorText(parsed.error_description, 256);
    return {
      ...(error ? { error } : {}),
      ...(errorDescription ? { errorDescription } : {}),
    };
  } catch {
    return {};
  }
}

async function readBoundedTextResponse(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`OAuth token endpoint response exceeds ${maxBytes} bytes.`);
    }
    return text;
  }
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new Error(`OAuth token endpoint response exceeds ${maxBytes} bytes.`);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text + decoder.decode();
}

/** Bound on a token exchange: an authorization server that accepts the socket and hangs must not hang the caller's turn. */
const OAUTH_EXCHANGE_TIMEOUT_MS = 30_000;

async function exchangeOAuthRequest(
  url: string,
  encoding: 'form' | 'json',
  payload: Record<string, string | number | boolean>,
): Promise<OAuthTokenPayload> {
  const body = encoding === 'json'
    ? JSON.stringify(payload)
    : new URLSearchParams(Object.entries(payload).map(([key, value]) => [key, String(value)])).toString();
  const timeout = createTimeoutController(OAUTH_EXCHANGE_TIMEOUT_MS);
  let response: Response;
  try {
    response = await instrumentedFetch(url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': encoding === 'json' ? 'application/json' : 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'Cache-Control': 'no-store',
      },
      body,
      signal: timeout.signal,
    });
  } finally {
    timeout.dispose();
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new OAuthTokenExchangeError(
      `OAuth token exchange refused redirect (${response.status}).`,
      response.status,
    );
  }
  if (!response.ok) {
    const text = await readBoundedTextResponse(response, MAX_OAUTH_TOKEN_RESPONSE_BYTES).catch(() => '');
    const parsedErr = parseOAuthErrorBody(text);
    const detail = parsedErr.error
      ? `${parsedErr.error}${parsedErr.errorDescription ? `: ${parsedErr.errorDescription}` : ''}`
      : 'authorization server rejected token request';
    throw new OAuthTokenExchangeError(
      `OAuth token exchange failed (${response.status}): ${detail}`,
      response.status,
      parsedErr.error,
    );
  }
  const rawJson = await readBoundedTextResponse(response, MAX_OAUTH_TOKEN_RESPONSE_BYTES);
  const json = JSON.parse(rawJson) as {
    access_token?: unknown | undefined;
    refresh_token?: unknown | undefined;
    token_type?: unknown | undefined;
    expires_in?: unknown | undefined;
    scope?: unknown | undefined;
  };
  if (typeof json.access_token !== 'string' || json.access_token.length === 0) {
    throw new Error('OAuth token exchange did not return an access token.');
  }
  const expiresIn = expiresInSeconds(json.expires_in);
  return {
    accessToken: json.access_token,
    ...(typeof json.refresh_token === 'string' && json.refresh_token.length > 0
      ? { refreshToken: json.refresh_token }
      : {}),
    tokenType: typeof json.token_type === 'string' && json.token_type.length > 0 ? json.token_type : 'Bearer',
    ...(expiresIn !== undefined ? { expiresAt: Date.now() + (expiresIn * 1000) } : {}),
    ...(parseOAuthScopes(json.scope) ? { scopes: parseOAuthScopes(json.scope) } : {}),
  };
}

/** Some token endpoints return `expires_in` as a numeric string. */
function expiresInSeconds(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function isLoopbackIssuerHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

function normalizeOAuthIssuer(raw: string): string | null {
  if (!raw || raw !== raw.trim()) return null;
  // Reject any ASCII control/whitespace character (WHATWG URL strips \t/\n/\r before resolving dot segments).
  if (/[\x00-\x20\x7f]/.test(raw)) return null;
  if (!/^https?:\/\//i.test(raw)) return null;
  if (raw.includes('?') || raw.includes('#') || raw.includes('\\')) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackIssuerHost(parsed.hostname))) {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  // Reject dot-segments (literal or percent-encoded, e.g. %2e / %2e%2e) before URL resolution collapses them.
  const schemeEnd = raw.indexOf('://');
  const afterAuthority = schemeEnd >= 0 ? raw.indexOf('/', schemeEnd + 3) : -1;
  const rawPath = afterAuthority >= 0 ? raw.slice(afterAuthority) : '';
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
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
  return `${parsed.origin}${pathname}`;
}

/**
 * RFC 9207 OAuth 2.0 Authorization Server Issuer Identification verification.
 * Defends against authorization-server mix-up attacks by ensuring any `iss`
 * parameter on the redirect callback matches the expected issuer strictly.
 */
export function verifyOAuthCallbackIssuer(input: {
  readonly expectedIssuer?: string | undefined;
  readonly callbackIss?: string | null | undefined;
  readonly requireIssuer?: boolean | undefined;
  /** When true, require exact RFC 9207 §2.4 simple string equality without root trailing-slash folding. */
  readonly exact?: boolean | undefined;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const expected = input.expectedIssuer?.trim();
  const hasCallbackParam = input.callbackIss !== undefined && input.callbackIss !== null;
  if (!hasCallbackParam) {
    if (input.requireIssuer === true) {
      return { ok: false, reason: 'OAuth callback is missing required RFC 9207 "iss" parameter.' };
    }
    return { ok: true };
  }
  const actual = input.callbackIss;
  if (actual.trim().length === 0) {
    return { ok: false, reason: 'OAuth callback included an empty RFC 9207 "iss" parameter.' };
  }
  if (!expected) {
    return { ok: false, reason: 'OAuth callback included an "iss" parameter but no expected issuer is configured.' };
  }
  const normExpected = normalizeOAuthIssuer(expected);
  const normActual = normalizeOAuthIssuer(actual);
  if (!normExpected || !normActual) {
    return {
      ok: false,
      reason: `OAuth callback issuer mismatch (RFC 9207): expected "${expected}", received "${actual}".`,
    };
  }
  const matched = input.exact === true
    ? expected === actual
    : normExpected === normActual;
  if (!matched) {
    return {
      ok: false,
      reason: `OAuth callback issuer mismatch (RFC 9207): expected "${expected}", received "${actual}".`,
    };
  }
  return { ok: true };
}

export function assertOAuthCallbackIssuer(input: {
  readonly expectedIssuer?: string | undefined;
  readonly callbackIss?: string | null | undefined;
  readonly requireIssuer?: boolean | undefined;
  readonly exact?: boolean | undefined;
}): void {
  const check = verifyOAuthCallbackIssuer(input);
  if (!check.ok) {
    throw new OAuthTokenExchangeError(check.reason, 400, 'invalid_issuer');
  }
}

export async function exchangeOAuthAuthorizationCode(
  config: OAuthProviderConfig,
  input: {
    readonly code: string;
    readonly verifier: string;
    readonly redirectUri: string;
    readonly state?: string | undefined;
    readonly callbackIss?: string | null | undefined;
    readonly expectedIssuer?: string | undefined;
    readonly requireIssuer?: boolean | undefined;
  },
): Promise<OAuthTokenPayload> {
  const requireIssuer = config.requireIssuer === true ? true : (input.requireIssuer ?? false);
  if (input.callbackIss !== undefined || requireIssuer === true) {
    let fallbackOrigin: string | undefined;
    try {
      const parsedAuth = new URL(config.authUrl);
      // Only fall back to origin when authUrl does not encode a tenant-specific path prefix.
      if (/^\/(?:oauth2?\/)?(?:authorize|auth|v\d+\/auth)\/?$/i.test(parsedAuth.pathname) || parsedAuth.pathname === '/') {
        fallbackOrigin = parsedAuth.origin;
      }
    } catch {
      fallbackOrigin = undefined;
    }
    assertOAuthCallbackIssuer({
      expectedIssuer: input.expectedIssuer ?? config.issuer ?? fallbackOrigin,
      callbackIss: input.callbackIss,
      requireIssuer,
    });
  }
  const payload: Record<string, string | number | boolean> = {
    grant_type: 'authorization_code',
    client_id: config.clientId,
    redirect_uri: input.redirectUri,
    code: input.code,
  };
  if (config.usePkce ?? true) payload.code_verifier = input.verifier;
  if (config.audience) payload.audience = config.audience;
  if (config.includeStateInTokenRequest && input.state) payload.state = input.state;
  for (const [key, value] of Object.entries(config.tokenRequestExtras ?? {})) {
    payload[key] = value;
  }
  return exchangeOAuthRequest(config.tokenUrl, config.tokenRequestEncoding ?? 'form', payload);
}

export async function refreshOAuthAccessToken(
  config: OAuthProviderConfig,
  refreshToken: string,
): Promise<OAuthTokenPayload> {
  const payload: Record<string, string | number | boolean> = {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: config.clientId,
  };
  if (config.refreshScopes && config.refreshScopes.length > 0) {
    payload.scope = config.refreshScopes.join(' ');
  }
  if (config.audience) payload.audience = config.audience;
  for (const [key, value] of Object.entries(config.refreshRequestExtras ?? {})) {
    payload[key] = value;
  }
  return exchangeOAuthRequest(config.tokenUrl, config.refreshRequestEncoding ?? config.tokenRequestEncoding ?? 'form', payload);
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  if (typeof atob !== 'function') {
    throw new Error('decodeJwtPayload requires a global atob(); available in browsers, RN Hermes, and Node >= 16');
  }
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    // atob is universally available (browsers, React Native, modern Node)
    const base64 = (parts[1]!).replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}
