import {
  constants as cryptoConstants,
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';
import {
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';

export const OIDC_CLIENT_SECRET_KEY = 'oidc.clientSecret';
export const OIDC_TRANSACTION_TTL_MS = 10 * 60_000; // 10 minutes
const MAX_PENDING_OIDC_TRANSACTIONS = 256;
const DISCOVERY_CACHE_TTL_MS = 15 * 60_000;
const JWKS_CACHE_TTL_MS = 15 * 60_000;
const MAX_DISCOVERY_BYTES = 128 * 1024;
const MAX_JWKS_BYTES = 512 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_CLOCK_SKEW_SECONDS = 60;

export type OidcMappedRole = 'viewer' | 'participant' | 'editor' | 'admin';

const ROLE_RANK: Readonly<Record<OidcMappedRole, number>> = {
  viewer: 0,
  participant: 1,
  editor: 2,
  admin: 3,
};

const ALLOWED_JWT_ALGS: ReadonlySet<string> = new Set(['RS256', 'ES256', 'PS256']);

export interface OidcSecretStorePort {
  get(key: string): string | undefined;
  set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void;
  delete(key: string): boolean;
}

export interface OidcSsoConfig {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scopes?: readonly string[] | undefined;
  readonly roleClaim?: string | undefined;
  readonly roleMapping?: Readonly<Record<string, OidcMappedRole>> | undefined;
  readonly defaultRole?: OidcMappedRole | undefined;
  readonly allowedEmails?: readonly string[] | undefined;
  readonly allowedEmailDomains?: readonly string[] | undefined;
  readonly requireEmailVerified?: boolean | undefined;
  readonly allowInsecureLoopback?: boolean | undefined;
  readonly clockSkewSeconds?: number | undefined;
}

export interface OidcDiscoveryDocument {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly userinfoEndpoint?: string | undefined;
}

export interface OidcJwksKey {
  readonly kty: string;
  readonly kid?: string | undefined;
  readonly use?: string | undefined;
  readonly alg?: string | undefined;
  readonly crv?: string | undefined;
  readonly n?: string | undefined;
  readonly e?: string | undefined;
  readonly x?: string | undefined;
  readonly y?: string | undefined;
}

export interface OidcJwksDocument {
  readonly keys: readonly OidcJwksKey[];
}

export interface OidcAuthorizationStart {
  readonly authorizationUrl: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeChallenge: string;
  readonly expiresAt: number;
}

export interface OidcVerifiedIdentity {
  readonly sub: string;
  readonly issuer: string;
  readonly email?: string | undefined;
  readonly emailVerified: boolean;
  readonly name?: string | undefined;
  readonly groups: readonly string[];
  readonly role: OidcMappedRole;
  readonly claims: Readonly<Record<string, unknown>>;
  readonly accessToken?: string | undefined;
}

interface PendingOidcTransaction {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface OidcSsoServiceOptions {
  readonly secrets?: OidcSecretStorePort | undefined;
  readonly nowFn?: (() => number) | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}

function isLoopbackHost(rawHost: string): boolean {
  const bare = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (bare === 'localhost' || bare === '::1' || bare === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(bare)) {
    return true;
  }
  if (/^::ffff:127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(bare)) {
    return true;
  }
  return false;
}

function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function computePkceS256Challenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function decodeBase64UrlJson(segment: string, label: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new Error(`Invalid base64url encoding in OIDC ${label}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw new Error(`Malformed JSON in OIDC ${label}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`OIDC ${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function extractStringList(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.trim() ? [value.trim()] : [];
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim());
      }
    }
    return out;
  }
  return [];
}

function buildPublicKeyFromJwk(jwk: OidcJwksKey, alg: 'RS256' | 'ES256' | 'PS256') {
  if (alg === 'ES256') {
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
      return null;
    }
    return createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
      format: 'jwk',
    });
  }
  if (jwk.kty !== 'RSA' || !jwk.n || !jwk.e) {
    return null;
  }
  return createPublicKey({
    key: { kty: 'RSA', n: jwk.n, e: jwk.e },
    format: 'jwk',
  });
}

function verifyJwsSignatureWithKey(
  alg: 'RS256' | 'ES256' | 'PS256',
  signingInput: Buffer,
  signature: Buffer,
  jwk: OidcJwksKey,
): boolean {
  const pubKey = buildPublicKeyFromJwk(jwk, alg);
  if (!pubKey) return false;
  try {
    if (alg === 'ES256') {
      if (signature.byteLength !== 64) return false;
      return cryptoVerify('sha256', signingInput, { key: pubKey, dsaEncoding: 'ieee-p1363' }, signature);
    }
    if (alg === 'PS256') {
      return cryptoVerify(
        'sha256',
        signingInput,
        { key: pubKey, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
        signature,
      );
    }
    return cryptoVerify('sha256', signingInput, pubKey, signature);
  } catch {
    return false;
  }
}

export class OidcSsoService {
  private readonly secrets?: OidcSecretStorePort | undefined;
  private readonly nowFn: () => number;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;
  private readonly requestFn: typeof pinnedHttpRequestAnyAddress;
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  private readonly transactions = new Map<string, PendingOidcTransaction>();
  private cachedDiscovery: { readonly doc: OidcDiscoveryDocument; readonly expiresAt: number } | null = null;
  private cachedJwks: { readonly uri: string; readonly jwks: OidcJwksDocument; readonly expiresAt: number } | null = null;

  constructor(
    private readonly config: OidcSsoConfig,
    options?: OidcSsoServiceOptions,
  ) {
    const issuerTrimmed = config.issuerUrl.trim();
    if (!issuerTrimmed) throw new Error('OIDC issuerUrl is required');
    if (!config.clientId.trim()) throw new Error('OIDC clientId is required');
    if (!config.redirectUri.trim()) throw new Error('OIDC redirectUri is required');
    this.assertAllowedEndpointScheme(issuerTrimmed, 'OIDC issuerUrl');
    this.assertAllowedEndpointScheme(config.redirectUri.trim(), 'OIDC redirectUri');

    this.secrets = options?.secrets;
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.dnsLookupFn = options?.dnsLookupFn;
    this.requestFn = options?.requestFn ?? pinnedHttpRequestAnyAddress;
    this.getExtraSecrets = options?.getExtraSecrets;
  }

  configureClientSecret(secret: string): void {
    if (!this.secrets) {
      throw new Error('OIDC secret store is not configured');
    }
    const trimmed = secret.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed)) {
      throw new Error('OIDC client secret cannot be empty or contain control characters');
    }
    this.secrets.set('oidc.clientSecret', trimmed, 'daemon-needed');
  }

  clearClientSecret(): boolean {
    if (!this.secrets) return false;
    return this.secrets.delete(OIDC_CLIENT_SECRET_KEY);
  }

  private scrubError(err: unknown, extra?: string): string {
    const secretsList = [...(this.getExtraSecrets?.() ?? [])];
    const storedSecret = this.secrets?.get(OIDC_CLIENT_SECRET_KEY);
    if (storedSecret) secretsList.push(storedSecret);
    if (extra) secretsList.push(extra);
    return redactLocalText(err instanceof Error ? err.message : String(err), secretsList.length > 0 ? secretsList : undefined);
  }

  private assertAllowedEndpointScheme(rawUrl: string, label: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      throw new Error(`Invalid ${label}: malformed URL`);
    }
    if (parsed.username || parsed.password) {
      throw new Error(`Embedded credentials are not allowed in ${label}`);
    }
    if (parsed.protocol === 'https:') {
      return parsed;
    }
    if (parsed.protocol === 'http:' && this.config.allowInsecureLoopback === true && isLoopbackHost(parsed.hostname)) {
      return parsed;
    }
    throw new Error(
      `${label} must use https:// (got ${parsed.protocol} for "${parsed.hostname}"). Enable allowInsecureLoopback only for local loopback development.`,
    );
  }

  private async resolvePinnedEndpoint(rawUrl: string, label: string): Promise<ResolvedDestination> {
    this.assertAllowedEndpointScheme(rawUrl, label);
    const dest = await resolveSafeServiceDestination(rawUrl, label, {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
    });
    if (dest.url.protocol === 'http:') {
      if (this.config.allowInsecureLoopback !== true || !isLoopbackHost(dest.url.hostname)) {
        throw new Error(`${label} must use https://`);
      }
      for (const addr of dest.addresses) {
        if (!isLoopbackHost(addr)) {
          throw new Error(`Blocked plaintext http:// ${label} resolving to non-loopback address "${addr}"`);
        }
      }
    }
    if (dest.addresses.length === 0) {
      throw new Error(`Blocked ${label}: DNS resolution returned no addresses`);
    }
    return dest;
  }

  private async sendPinnedRequest(
    rawUrl: string,
    label: string,
    init: {
      readonly method: 'GET' | 'POST';
      readonly headers?: Record<string, string> | undefined;
      readonly body?: string | undefined;
    },
  ): Promise<Response> {
    const dest = await this.resolvePinnedEndpoint(rawUrl, label);
    const resp = await this.requestFn(dest.url, dest.addresses, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`${label} redirect rejected (HTTP ${resp.status})`);
    }
    return resp;
  }

  private pruneTransactions(now: number): void {
    for (const [key, tx] of this.transactions.entries()) {
      if (tx.expiresAt <= now) {
        this.transactions.delete(key);
      }
    }
    while (this.transactions.size >= MAX_PENDING_OIDC_TRANSACTIONS) {
      const oldest = this.transactions.keys().next().value;
      if (oldest === undefined) break;
      this.transactions.delete(oldest);
    }
  }

  async discoverConfiguration(forceRefresh = false): Promise<OidcDiscoveryDocument> {
    const now = this.nowFn();
    if (!forceRefresh && this.cachedDiscovery && this.cachedDiscovery.expiresAt > now) {
      return this.cachedDiscovery.doc;
    }
    const baseIssuer = this.config.issuerUrl.trim().replace(/\/+$/, '');
    const discoveryUrl = `${baseIssuer}/.well-known/openid-configuration`;
    const resp = await this.sendPinnedRequest(discoveryUrl, 'OIDC discovery endpoint', {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`OIDC discovery failed: HTTP ${resp.status}`);
    }
    const raw = await readBoundedJsonStrict(resp, MAX_DISCOVERY_BYTES, 'OIDC discovery document');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('OIDC discovery response must be a JSON object');
    }
    const obj = raw as Record<string, unknown>;
    const issuer = asOptionalString(obj['issuer']);
    const authorizationEndpoint = asOptionalString(obj['authorization_endpoint']);
    const tokenEndpoint = asOptionalString(obj['token_endpoint']);
    const jwksUri = asOptionalString(obj['jwks_uri']);
    const userinfoEndpoint = asOptionalString(obj['userinfo_endpoint']);
    if (!issuer || !authorizationEndpoint || !tokenEndpoint || !jwksUri) {
      throw new Error('OIDC discovery document is missing required endpoints (issuer, authorization_endpoint, token_endpoint, jwks_uri)');
    }
    const normalizedExpectedIssuer = baseIssuer;
    if (issuer.replace(/\/+$/, '') !== normalizedExpectedIssuer) {
      throw new Error(`OIDC discovery issuer mismatch: expected "${normalizedExpectedIssuer}", got "${issuer}"`);
    }
    this.assertAllowedEndpointScheme(authorizationEndpoint, 'OIDC authorization_endpoint');
    this.assertAllowedEndpointScheme(tokenEndpoint, 'OIDC token_endpoint');
    this.assertAllowedEndpointScheme(jwksUri, 'OIDC jwks_uri');
    if (userinfoEndpoint) {
      this.assertAllowedEndpointScheme(userinfoEndpoint, 'OIDC userinfo_endpoint');
    }

    const doc: OidcDiscoveryDocument = {
      issuer,
      authorizationEndpoint,
      tokenEndpoint,
      jwksUri,
      ...(userinfoEndpoint ? { userinfoEndpoint } : {}),
    };
    this.cachedDiscovery = { doc, expiresAt: now + DISCOVERY_CACHE_TTL_MS };
    return doc;
  }

  async fetchJwks(jwksUri: string, forceRefresh = false): Promise<OidcJwksDocument> {
    const now = this.nowFn();
    if (!forceRefresh && this.cachedJwks && this.cachedJwks.uri === jwksUri && this.cachedJwks.expiresAt > now) {
      return this.cachedJwks.jwks;
    }
    const resp = await this.sendPinnedRequest(jwksUri, 'OIDC JWKS endpoint', {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`OIDC JWKS fetch failed: HTTP ${resp.status}`);
    }
    const raw = await readBoundedJsonStrict(resp, MAX_JWKS_BYTES, 'OIDC JWKS');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('OIDC JWKS response must be a JSON object');
    }
    const rawKeys = (raw as { keys?: unknown }).keys;
    if (!Array.isArray(rawKeys)) {
      throw new Error('OIDC JWKS response is missing keys array');
    }
    const keys: OidcJwksKey[] = [];
    for (const entry of rawKeys) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const kty = asOptionalString(rec['kty']);
      if (!kty) continue;
      const kid = asOptionalString(rec['kid']);
      const use = asOptionalString(rec['use']);
      const alg = asOptionalString(rec['alg']);
      const crv = asOptionalString(rec['crv']);
      const n = asOptionalString(rec['n']);
      const e = asOptionalString(rec['e']);
      const x = asOptionalString(rec['x']);
      const y = asOptionalString(rec['y']);
      keys.push({
        kty,
        ...(kid ? { kid } : {}),
        ...(use ? { use } : {}),
        ...(alg ? { alg } : {}),
        ...(crv ? { crv } : {}),
        ...(n ? { n } : {}),
        ...(e ? { e } : {}),
        ...(x ? { x } : {}),
        ...(y ? { y } : {}),
      });
    }
    const jwks: OidcJwksDocument = { keys };
    this.cachedJwks = { uri: jwksUri, jwks, expiresAt: now + JWKS_CACHE_TTL_MS };
    return jwks;
  }

  async beginAuthorization(): Promise<OidcAuthorizationStart> {
    const discovery = await this.discoverConfiguration();
    const now = this.nowFn();
    this.pruneTransactions(now);

    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = computePkceS256Challenge(codeVerifier);
    const expiresAt = now + OIDC_TRANSACTION_TTL_MS;

    this.transactions.set(state, {
      state,
      nonce,
      codeVerifier,
      redirectUri: this.config.redirectUri.trim(),
      createdAt: now,
      expiresAt,
    });

    const scopes = this.config.scopes && this.config.scopes.length > 0
      ? [...new Set(['openid', ...this.config.scopes.map((s) => s.trim()).filter(Boolean)])]
      : ['openid', 'profile', 'email'];

    const authUrl = new URL(discovery.authorizationEndpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', this.config.clientId.trim());
    authUrl.searchParams.set('redirect_uri', this.config.redirectUri.trim());
    authUrl.searchParams.set('scope', scopes.join(' '));
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    return {
      authorizationUrl: authUrl.toString(),
      state,
      nonce,
      codeChallenge,
      expiresAt,
    };
  }

  private consumeTransaction(state: string): PendingOidcTransaction {
    const now = this.nowFn();
    const trimmed = state.trim();
    if (!trimmed) {
      throw new Error('OIDC callback state is required');
    }
    const tx = this.transactions.get(trimmed);
    // Delete immediately (single-use) even if expired
    this.transactions.delete(trimmed);
    if (!tx) {
      throw new Error('OIDC callback state is unknown or already consumed');
    }
    if (tx.expiresAt <= now) {
      throw new Error('OIDC authorization transaction has expired');
    }
    return tx;
  }

  private mapRoleFromClaims(claims: Readonly<Record<string, unknown>>): {
    readonly groups: readonly string[];
    readonly role: OidcMappedRole;
  } {
    const rawValues = new Set<string>();
    const preferredClaim = this.config.roleClaim?.trim();
    if (preferredClaim && Object.prototype.hasOwnProperty.call(claims, preferredClaim)) {
      for (const item of extractStringList(claims[preferredClaim])) rawValues.add(item);
    }
    if (Object.prototype.hasOwnProperty.call(claims, 'groups')) {
      for (const item of extractStringList(claims['groups'])) rawValues.add(item);
    }
    if (Object.prototype.hasOwnProperty.call(claims, 'roles')) {
      for (const item of extractStringList(claims['roles'])) rawValues.add(item);
    }
    const groups = [...rawValues];

    const mapping = this.config.roleMapping;
    let resolvedRole: OidcMappedRole = this.config.defaultRole ?? 'viewer';
    let matchedExplicit = false;

    if (mapping) {
      for (const group of groups) {
        if (!Object.prototype.hasOwnProperty.call(mapping, group)) continue;
        const mapped = mapping[group];
        if (typeof mapped !== 'string' || !Object.prototype.hasOwnProperty.call(ROLE_RANK, mapped)) continue;
        if (!matchedExplicit || ROLE_RANK[mapped] > ROLE_RANK[resolvedRole]) {
          resolvedRole = mapped;
          matchedExplicit = true;
        }
      }
    }
    return { groups, role: resolvedRole };
  }

  verifyIdToken(
    idToken: string,
    input: {
      readonly expectedNonce: string;
      readonly expectedIssuer: string;
      readonly jwks: OidcJwksDocument;
    },
  ): OidcVerifiedIdentity {
    const parts = idToken.trim().split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new Error('OIDC ID token must be a compact 3-part JWS');
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const header = decodeBase64UrlJson(headerB64, 'JWS header');
    const rawAlg = typeof header['alg'] === 'string' ? header['alg'].trim() : '';
    if (!rawAlg || rawAlg.toLowerCase() === 'none') {
      throw new Error('OIDC ID token rejected: algorithm "none" is forbidden');
    }
    if (/^hs/i.test(rawAlg)) {
      throw new Error(`OIDC ID token rejected: symmetric algorithm "${rawAlg}" is forbidden`);
    }
    if (!ALLOWED_JWT_ALGS.has(rawAlg)) {
      throw new Error(`OIDC ID token rejected: unsupported JWS algorithm "${rawAlg}"`);
    }
    const alg = rawAlg as 'RS256' | 'ES256' | 'PS256';
    const kid = asOptionalString(header['kid']);

    if (!/^[A-Za-z0-9_-]+$/.test(sigB64)) {
      throw new Error('OIDC ID token signature is not valid base64url');
    }
    const signatureBuf = Buffer.from(sigB64, 'base64url');
    const signingInputBuf = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');

    const candidateKeys = input.jwks.keys.filter((k) => {
      if (k.use && k.use !== 'sig') return false;
      if (k.alg && k.alg !== alg) return false;
      if (kid && k.kid && k.kid !== kid) return false;
      if (kid && !k.kid) return false;
      return true;
    });
    if (candidateKeys.length === 0) {
      throw new Error(kid ? `No matching JWKS verification key found for kid "${kid}"` : 'No matching JWKS verification key found');
    }
    const verifiedSig = candidateKeys.some((k) => verifyJwsSignatureWithKey(alg, signingInputBuf, signatureBuf, k));
    if (!verifiedSig) {
      throw new Error('OIDC ID token signature verification failed');
    }

    const claims = decodeBase64UrlJson(payloadB64, 'JWS payload');
    const nowSec = Math.floor(this.nowFn() / 1000);
    const skew = Math.max(0, Math.min(300, Math.floor(this.config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS)));

    const iss = asOptionalString(claims['iss']);
    if (!iss || iss.replace(/\/+$/, '') !== input.expectedIssuer.replace(/\/+$/, '')) {
      throw new Error(`OIDC ID token issuer mismatch: expected "${input.expectedIssuer}", got "${iss ?? ''}"`);
    }

    const clientId = this.config.clientId.trim();
    const rawAud = claims['aud'];
    const audList = typeof rawAud === 'string'
      ? [rawAud]
      : Array.isArray(rawAud) && rawAud.every((v): v is string => typeof v === 'string')
        ? rawAud
        : [];
    if (!audList.includes(clientId)) {
      throw new Error('OIDC ID token audience does not include clientId');
    }
    if (audList.length > 1) {
      const azp = asOptionalString(claims['azp']);
      if (azp !== clientId) {
        throw new Error('OIDC ID token azp claim must match clientId for multi-audience tokens');
      }
    }

    const exp = claims['exp'];
    if (typeof exp !== 'number' || !Number.isFinite(exp)) {
      throw new Error('OIDC ID token is missing numeric exp claim');
    }
    if (nowSec >= exp + skew) {
      throw new Error('OIDC ID token has expired');
    }

    const nbf = claims['nbf'];
    if (nbf !== undefined) {
      if (typeof nbf !== 'number' || !Number.isFinite(nbf)) {
        throw new Error('OIDC ID token has invalid nbf claim');
      }
      if (nowSec + skew < nbf) {
        throw new Error('OIDC ID token is not yet valid (nbf)');
      }
    }

    const nonce = asOptionalString(claims['nonce']);
    if (!nonce || !constantTimeEqualUtf8(nonce, input.expectedNonce)) {
      throw new Error('OIDC ID token nonce mismatch');
    }

    const sub = asOptionalString(claims['sub']);
    if (!sub) {
      throw new Error('OIDC ID token is missing sub claim');
    }

    const emailVerified = claims['email_verified'] === true;
    const requireEmailVerified = this.config.requireEmailVerified !== false;
    if (requireEmailVerified && !emailVerified) {
      throw new Error('OIDC ID token rejected: email_verified must be true');
    }

    const email = asOptionalString(claims['email']);
    const allowedEmails = (this.config.allowedEmails ?? [])
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0);
    const allowedEmailDomains = (this.config.allowedEmailDomains ?? [])
      .map((d) => d.trim().toLowerCase().replace(/^@+/, ''))
      .filter((d) => d.length > 0);
    if (allowedEmails.length > 0 || allowedEmailDomains.length > 0) {
      if (!email) {
        throw new Error('OIDC ID token rejected: email claim is required when email or domain allowlists are configured');
      }
      const normalizedEmail = email.toLowerCase();
      const atIdx = normalizedEmail.lastIndexOf('@');
      const emailDomain = atIdx > 0 ? normalizedEmail.slice(atIdx + 1) : '';
      const emailMatched = allowedEmails.includes(normalizedEmail);
      const domainMatched = emailDomain.length > 0 && allowedEmailDomains.includes(emailDomain);
      if (!emailMatched && !domainMatched) {
        throw new Error('OIDC ID token rejected: email is not permitted by configured allowlist');
      }
    }
    const name = asOptionalString(claims['name']);
    const { groups, role } = this.mapRoleFromClaims(claims);

    return {
      sub,
      issuer: iss,
      ...(email ? { email } : {}),
      emailVerified,
      ...(name ? { name } : {}),
      groups,
      role,
      claims,
    };
  }

  async completeAuthorization(input: {
    readonly code: string;
    readonly state: string;
  }): Promise<OidcVerifiedIdentity> {
    const code = input.code.trim();
    if (!code) {
      throw new Error('OIDC authorization code is required');
    }
    // Single-use transaction consumption BEFORE any network I/O
    const tx = this.consumeTransaction(input.state);
    const discovery = await this.discoverConfiguration();

    const form = new URLSearchParams();
    form.set('grant_type', 'authorization_code');
    form.set('code', code);
    form.set('redirect_uri', tx.redirectUri);
    form.set('client_id', this.config.clientId.trim());
    form.set('code_verifier', tx.codeVerifier);

    const clientSecret = this.secrets?.get(OIDC_CLIENT_SECRET_KEY)?.trim();
    if (clientSecret) {
      form.set('client_secret', clientSecret);
    }

    let tokenBody: Record<string, unknown>;
    try {
      const resp = await this.sendPinnedRequest(discovery.tokenEndpoint, 'OIDC token endpoint', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
      });
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`OIDC token exchange failed: HTTP ${resp.status}`);
      }
      const parsed = await readBoundedJsonStrict(resp, MAX_TOKEN_RESPONSE_BYTES, 'OIDC token response');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('OIDC token response must be a JSON object');
      }
      tokenBody = parsed as Record<string, unknown>;
    } catch (err) {
      throw new Error(this.scrubError(err, code));
    }

    const idToken = asOptionalString(tokenBody['id_token']);
    if (!idToken) {
      throw new Error('OIDC token response is missing id_token');
    }
    const accessToken = asOptionalString(tokenBody['access_token']);

    let jwks = await this.fetchJwks(discovery.jwksUri, false);
    try {
      const verified = this.verifyIdToken(idToken, {
        expectedNonce: tx.nonce,
        expectedIssuer: discovery.issuer,
        jwks,
      });
      return {
        ...verified,
        ...(accessToken ? { accessToken } : {}),
      };
    } catch (err) {
      // Retry once with refreshed JWKS on key rotation (`kid` miss)
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('No matching JWKS verification key')) {
        jwks = await this.fetchJwks(discovery.jwksUri, true);
        const verified = this.verifyIdToken(idToken, {
          expectedNonce: tx.nonce,
          expectedIssuer: discovery.issuer,
          jwks,
        });
        return {
          ...verified,
          ...(accessToken ? { accessToken } : {}),
        };
      }
      throw err;
    }
  }
}
