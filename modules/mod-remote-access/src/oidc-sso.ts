import {
  constants as cryptoConstants,
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import { firstChars } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  requestUntilSilent,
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
  /** The key itself when only its place in a password manager is stored. Throws and says why when that doesn't give it. */
  read?(key: string): Promise<string | undefined>;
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
  /** In which ways it takes the client secret; missing when it doesn't say. */
  readonly secretWays?: readonly string[] | undefined;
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

const NOT_UNDERSTOOD = 'GoodVibes does not understand the answer of the sign-in service.';

function fieldsOf(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(NOT_UNDERSTOOD);
  return value as Record<string, unknown>;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw new Error(NOT_UNDERSTOOD);
  }
  return fieldsOf(parsed);
}

/** Why the sign-in service refuses, in its own words and as the code of the standard for it. */
interface TokenRefusal {
  readonly status: number;
  readonly code?: string | undefined;
  readonly words?: string | undefined;
}

interface TokenAnswer {
  readonly body?: Record<string, unknown> | undefined;
  readonly refusal?: TokenRefusal | undefined;
}

async function readTokenAnswer(resp: Response): Promise<TokenAnswer> {
  const reading = readBoundedJsonStrict(resp, MAX_TOKEN_RESPONSE_BYTES, 'The sign-in service').then(fieldsOf);
  const body = await (resp.ok ? reading : reading.catch(() => undefined));
  const code = asOptionalString(body?.['error']);
  // Some services refuse with HTTP 200.
  if (resp.ok && code === undefined) return { body };
  return { refusal: { status: resp.status, code, words: asOptionalString(body?.['error_description']) ?? code } };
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

/** The service may have changed its keys since they were read. */
class UnknownSigningKeyError extends Error {}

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
    if (!issuerTrimmed) throw new Error('Enter the address of the sign-in service.');
    if (!config.clientId.trim()) throw new Error('Enter the client ID.');
    if (!config.redirectUri.trim()) throw new Error('Enter the address the sign-in leads back to.');
    this.assertAllowedEndpointScheme(issuerTrimmed, 'address of the sign-in service');
    this.assertAllowedEndpointScheme(config.redirectUri.trim(), 'address the sign-in leads back to');

    this.secrets = options?.secrets;
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.dnsLookupFn = options?.dnsLookupFn;
    this.requestFn = options?.requestFn ?? pinnedHttpRequestAnyAddress;
    this.getExtraSecrets = options?.getExtraSecrets;
  }

  configureClientSecret(secret: string): void {
    if (!this.secrets) {
      throw new Error('There is no place here in which the client secret can be kept.');
    }
    const trimmed = secret.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed)) {
      throw new Error(trimmed ? 'The client secret has a line break in it.' : 'Enter the client secret.');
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
      throw new Error(`The ${label} is not a web address. It begins with https://.`);
    }
    if (parsed.username || parsed.password) {
      throw new Error(`The ${label} has a name or password in it. Leave them out.`);
    }
    if (parsed.protocol === 'https:') {
      return parsed;
    }
    if (parsed.protocol === 'http:' && this.config.allowInsecureLoopback === true && isLoopbackHost(parsed.hostname)) {
      return parsed;
    }
    throw new Error(`The ${label} has to begin with https://, and here it is ${parsed.protocol}//${parsed.host}.`);
  }

  private async resolvePinnedEndpoint(rawUrl: string, label: string): Promise<ResolvedDestination> {
    this.assertAllowedEndpointScheme(rawUrl, label);
    const dest = await resolveSafeServiceDestination(rawUrl, `the ${label}`, {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
    });
    if (dest.url.protocol === 'http:') {
      if (this.config.allowInsecureLoopback !== true || !isLoopbackHost(dest.url.hostname)) {
        throw new Error(`The ${label} has to begin with https://.`);
      }
      for (const addr of dest.addresses) {
        if (!isLoopbackHost(addr)) {
          throw new Error(`The ${label} has to begin with https://, as ${dest.url.hostname} is not on this computer.`);
        }
      }
    }
    if (dest.addresses.length === 0) {
      throw new Error(`Nothing is found on the internet under ${dest.url.hostname}, the ${label}.`);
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
    const resp = await requestUntilSilent('The sign-in service', (signal) => this.requestFn(dest.url, dest.addresses, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal,
    }));
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`The ${label} leads on to another one (HTTP ${resp.status}). Enter the one it really has.`);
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
    const resp = await this.sendPinnedRequest(discoveryUrl, 'address of the sign-in service', {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`No sign-in service answers at ${baseIssuer} (HTTP ${resp.status}). Check its address.`);
    }
    const raw = await readBoundedJsonStrict(resp, MAX_DISCOVERY_BYTES, 'The sign-in service');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`What answers at ${baseIssuer} is not a sign-in service. Check its address.`);
    }
    const obj = raw as Record<string, unknown>;
    const issuer = asOptionalString(obj['issuer']);
    const authorizationEndpoint = asOptionalString(obj['authorization_endpoint']);
    const tokenEndpoint = asOptionalString(obj['token_endpoint']);
    const jwksUri = asOptionalString(obj['jwks_uri']);
    const userinfoEndpoint = asOptionalString(obj['userinfo_endpoint']);
    if (!issuer || !authorizationEndpoint || !tokenEndpoint || !jwksUri) {
      throw new Error(`The sign-in service at ${baseIssuer} does not say everything that is needed for signing in with it.`);
    }
    if (issuer.replace(/\/+$/, '') !== baseIssuer) {
      throw new Error(`The sign-in service gives its address as ${issuer}, and ${baseIssuer} is entered here. Enter it as the service gives it.`);
    }
    this.assertAllowedEndpointScheme(authorizationEndpoint, 'address of the page for signing in');
    this.assertAllowedEndpointScheme(tokenEndpoint, 'address at which the sign-in is completed');
    this.assertAllowedEndpointScheme(jwksUri, 'address of the keys of the sign-in service');
    if (userinfoEndpoint) {
      this.assertAllowedEndpointScheme(userinfoEndpoint, 'address of the account at the sign-in service');
    }

    const secretWays = obj['token_endpoint_auth_methods_supported'];
    const doc: OidcDiscoveryDocument = {
      issuer,
      authorizationEndpoint,
      tokenEndpoint,
      jwksUri,
      ...(userinfoEndpoint ? { userinfoEndpoint } : {}),
      ...(Array.isArray(secretWays) ? { secretWays: extractStringList(secretWays) } : {}),
    };
    this.cachedDiscovery = { doc, expiresAt: now + DISCOVERY_CACHE_TTL_MS };
    return doc;
  }

  async fetchJwks(jwksUri: string, forceRefresh = false): Promise<OidcJwksDocument> {
    const now = this.nowFn();
    if (!forceRefresh && this.cachedJwks && this.cachedJwks.uri === jwksUri && this.cachedJwks.expiresAt > now) {
      return this.cachedJwks.jwks;
    }
    const resp = await this.sendPinnedRequest(jwksUri, 'address of the keys of the sign-in service', {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`The sign-in service did not give the keys its sign-ins are checked with (HTTP ${resp.status}).`);
    }
    const raw = await readBoundedJsonStrict(resp, MAX_JWKS_BYTES, 'The sign-in service');
    const rawKeys = raw && typeof raw === 'object' && 'keys' in raw ? raw.keys : undefined;
    if (!Array.isArray(rawKeys)) {
      throw new Error('GoodVibes does not understand the keys of the sign-in service.');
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
      throw new Error(NOT_UNDERSTOOD);
    }
    const tx = this.transactions.get(trimmed);
    // Delete immediately (single-use) even if expired
    this.transactions.delete(trimmed);
    if (!tx) {
      throw new Error('This sign-in was used already, or GoodVibes was started anew since. Begin it again.');
    }
    if (tx.expiresAt <= now) {
      throw new Error('This sign-in took too long and has expired. Begin it again.');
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
    const [headerB64, payloadB64, sigB64] = parts;
    if (parts.length !== 3 || !headerB64 || !payloadB64 || parts.some((part) => !/^[A-Za-z0-9_-]*$/.test(part))) {
      throw new Error(NOT_UNDERSTOOD);
    }
    const header = decodeBase64UrlJson(headerB64);
    const rawAlg = typeof header['alg'] === 'string' ? header['alg'].trim() : '';
    if (!sigB64 || !ALLOWED_JWT_ALGS.has(rawAlg)) {
      const how = !sigB64 || !rawAlg || rawAlg.toLowerCase() === 'none' ? 'does not sign its answer' : `signs its answer in the way "${rawAlg}", which can't be checked here`;
      throw new Error(`The sign-in service ${how}. Set RS256, PS256 or ES256 for this client there.`);
    }
    const alg = rawAlg as 'RS256' | 'ES256' | 'PS256';
    const kid = asOptionalString(header['kid']);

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
      throw new UnknownSigningKeyError('The answer of the sign-in service is signed with a key it has not published.');
    }
    const verifiedSig = candidateKeys.some((k) => verifyJwsSignatureWithKey(alg, signingInputBuf, signatureBuf, k));
    if (!verifiedSig) {
      throw new Error('The signature on the answer of the sign-in service is not right.');
    }

    const claims = decodeBase64UrlJson(payloadB64);
    const nowSec = Math.floor(this.nowFn() / 1000);
    const skew = Math.max(0, Math.min(300, Math.floor(this.config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS)));

    const iss = asOptionalString(claims['iss']);
    if (!iss || iss.replace(/\/+$/, '') !== input.expectedIssuer.replace(/\/+$/, '')) {
      throw new Error(iss ? `The answer comes from ${iss}, and not from the sign-in service at ${input.expectedIssuer}.` : NOT_UNDERSTOOD);
    }

    const clientId = this.config.clientId.trim();
    const rawAud = claims['aud'];
    const audList = typeof rawAud === 'string'
      ? [rawAud]
      : Array.isArray(rawAud) && rawAud.every((v): v is string => typeof v === 'string')
        ? rawAud
        : [];
    // For several clients at once, it names the one it is for
    if (!audList.includes(clientId) || (audList.length > 1 && asOptionalString(claims['azp']) !== clientId)) {
      throw new Error('The answer of the sign-in service is for another client. Check the client ID.');
    }

    const { exp, nbf = 0 } = claims;
    if (typeof exp !== 'number' || !Number.isFinite(exp) || typeof nbf !== 'number' || !Number.isFinite(nbf)) {
      throw new Error(NOT_UNDERSTOOD);
    }
    if (nowSec >= exp + skew || nowSec + skew < nbf) {
      throw new Error(`By the clock of this computer, the answer of the sign-in service ${nowSec + skew < nbf ? 'is not good yet' : 'has expired'}. Check whether the clock is right, and begin the sign-in again.`);
    }

    const nonce = asOptionalString(claims['nonce']);
    if (!nonce || !constantTimeEqualUtf8(nonce, input.expectedNonce)) {
      throw new Error('The answer of the sign-in service belongs to another sign-in. Begin it again.');
    }

    const sub = asOptionalString(claims['sub']);
    if (!sub) {
      throw new Error('The sign-in service did not say who signed in.');
    }

    const emailVerified = claims['email_verified'] === true;
    const requireEmailVerified = this.config.requireEmailVerified !== false;
    if (requireEmailVerified && !emailVerified) {
      throw new Error('The sign-in service has not verified the email address of this account.');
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
        throw new Error('Only certain email addresses may sign in here, and the sign-in service did not say the one of this account.');
      }
      const normalizedEmail = email.toLowerCase();
      const atIdx = normalizedEmail.lastIndexOf('@');
      const emailDomain = atIdx > 0 ? normalizedEmail.slice(atIdx + 1) : '';
      const emailMatched = allowedEmails.includes(normalizedEmail);
      const domainMatched = emailDomain.length > 0 && allowedEmailDomains.includes(emailDomain);
      if (!emailMatched && !domainMatched) {
        throw new Error(`${email} is not among the email addresses that may sign in here.`);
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

  /**
   * The client secret goes in the header, as the standard has it, or in the form where a service only takes it there. Some
   * services take it in the one way that is set for the client, and don't say that beforehand.
   */
  private async askForTokens({ tokenEndpoint, secretWays: ways }: OidcDiscoveryDocument, form: Readonly<Record<string, string>>): Promise<TokenAnswer> {
    const ask = async (body: Readonly<Record<string, string>>, header: Readonly<Record<string, string>> = {}): Promise<TokenAnswer> =>
      readTokenAnswer(await this.sendPinnedRequest(tokenEndpoint, 'address at which the sign-in is completed', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...header },
        body: new URLSearchParams(body).toString(),
      }));
    const name = this.config.clientId.trim();
    const kept = this.secrets?.read ? await this.secrets.read(OIDC_CLIENT_SECRET_KEY) : this.secrets?.get(OIDC_CLIENT_SECRET_KEY);
    const secret = kept?.trim();
    if (!secret) return ask({ ...form, client_id: name });
    const withSecret = { ...form, client_id: name, client_secret: secret };
    const takesForm = ways?.includes('client_secret_post');
    const takesHeader = ways?.includes('client_secret_basic');
    if (takesHeader || !takesForm) {
      const pair = Buffer.from(`${encodeURIComponent(name)}:${encodeURIComponent(secret)}`).toString('base64');
      const { body, refusal } = await ask(form, { authorization: `Basic ${pair}` });
      const isAboutClient = refusal?.status === 401 || refusal?.code === 'invalid_client';
      // One that doesn't look at the header can also say that the form lacks something.
      if (!(isAboutClient || refusal?.code === 'invalid_request') || (takesHeader && !takesForm)) return { body, refusal };
      const inForm = await ask(withSecret);
      return inForm.refusal && !isAboutClient ? { refusal } : inForm;
    }
    return ask(withSecret);
  }

  async completeAuthorization(input: {
    readonly code: string;
    readonly state: string;
  }): Promise<OidcVerifiedIdentity> {
    const code = input.code.trim();
    if (!code) {
      throw new Error(NOT_UNDERSTOOD);
    }
    // Single-use transaction consumption BEFORE any network I/O
    const tx = this.consumeTransaction(input.state);
    const discovery = await this.discoverConfiguration();

    let tokenBody: Record<string, unknown>;
    try {
      const { body, refusal } = await this.askForTokens(discovery, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: tx.redirectUri,
        code_verifier: tx.codeVerifier,
      });
      if (refusal) {
        const { status, words } = refusal;
        const why = words === undefined ? ` (HTTP ${status})` : `: ${firstChars(words, 300).replace(/\.$/, '')}`;
        throw new Error(status === 429 || status >= 500
          ? `The sign-in service could not complete the sign-in${why}.`
          : `The sign-in service refused to complete the sign-in${why}. Check the client ID, its secret and the address the sign-in leads back to.`);
      }
      tokenBody = fieldsOf(body);
    } catch (err) {
      throw new Error(this.scrubError(err, code));
    }

    const idToken = asOptionalString(tokenBody['id_token']);
    if (!idToken) {
      throw new Error('The sign-in service did not say who signed in. The client needs the scope openid there.');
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
      if (err instanceof UnknownSigningKeyError) {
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
