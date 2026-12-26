import { Database } from 'bun:sqlite';
import {
  createCipheriv,
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  createSign,
  generateKeyPairSync,
  randomBytes,
} from 'node:crypto';
import { z } from 'zod';
import type { ModuleContext } from '@goodvibes/contracts';
import { runSchemaMigrations, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import {
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  readBoundedTextStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { base64UrlDecode } from './relay-crypto.ts';

export type PushPlatform = 'webpush' | 'apns' | 'fcm';

export const MAX_PUSH_ENDPOINT_LENGTH = 2048;
const PUSH_ADDRESS_TOO_LONG = `An address for notifications has at most ${MAX_PUSH_ENDPOINT_LENGTH.toLocaleString('en-US')} characters.`;
const PUSH_ADDRESS_BEGINS = 'An address for notifications begins with https://.';
const CANONICAL_NATIVE_PUSH_ENDPOINT_RE = /^(apns|fcm):\/\/([A-Za-z0-9][A-Za-z0-9._-]{0,255})\/([0-9a-f]{32})$/;

export function validateUnregisterPushEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_PUSH_ENDPOINT_LENGTH) {
    throw new Error(PUSH_ADDRESS_TOO_LONG);
  }
  if (CANONICAL_NATIVE_PUSH_ENDPOINT_RE.test(trimmed)) {
    return trimmed;
  }
  return validatePushEndpoint(trimmed);
}

export function validatePushEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_PUSH_ENDPOINT_LENGTH) {
    throw new Error(PUSH_ADDRESS_TOO_LONG);
  }
  if (!URL.canParse(trimmed)) throw new Error(PUSH_ADDRESS_BEGINS);
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:') {
    throw new Error(PUSH_ADDRESS_BEGINS);
  }
  if (parsed.username || parsed.password) {
    throw new Error('The address for notifications has a name or password in it. Leave them out.');
  }
  if (isRestrictedHost(parsed.hostname)) {
    throw new Error(`Notifications can't be sent to ${parsed.hostname}: it is an address in your own network, not on the internet.`);
  }
  const normalized = parsed.toString();
  if (normalized.length > MAX_PUSH_ENDPOINT_LENGTH) {
    throw new Error(PUSH_ADDRESS_TOO_LONG);
  }
  return normalized;
}

export const APNS_PRIVATE_KEY_SECRET_KEY = 'push.apns.privateKey';
export const FCM_SERVICE_ACCOUNT_SECRET_KEY = 'push.fcm.serviceAccountJson';

const APNS_PROD_BASE_URL = 'https://api.push.apple.com';
const APNS_SANDBOX_BASE_URL = 'https://api.sandbox.push.apple.com';
const FCM_DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_MESSAGING_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const FCM_API_BASE_URL = 'https://fcm.googleapis.com';
const MAX_PUSH_RESPONSE_BYTES = 64 * 1024;
const APNS_ID_RE = /^[A-Z0-9]{10}$/;
const APNS_TOKEN_RE = /^[0-9a-fA-F]{32,512}$/;
const FCM_TOKEN_RE = /^[A-Za-z0-9:._-]{16,1024}$/;
const SAFE_TOPIC_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const SAFE_PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{2,127}$/;

const MOD_PUSH_PLATFORM_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  {
    version: 1,
    name: 'mod_push_subscriptions_native_platform_v1',
    checksumSource: 'ALTER TABLE mod_push_subscriptions ADD COLUMN platform, device_token, topic',
    up(db: Database): void {
      const cols = db.query<{ name: string }, []>('PRAGMA table_info(mod_push_subscriptions)').all();
      const names = new Set(cols.map((c) => c.name));
      if (!names.has('platform')) {
        db.exec("ALTER TABLE mod_push_subscriptions ADD COLUMN platform TEXT NOT NULL DEFAULT 'webpush';");
      }
      if (!names.has('device_token')) {
        db.exec('ALTER TABLE mod_push_subscriptions ADD COLUMN device_token TEXT;');
      }
      if (!names.has('topic')) {
        db.exec('ALTER TABLE mod_push_subscriptions ADD COLUMN topic TEXT;');
      }
    },
  },
];

export function ensurePushSubscriptionPlatformColumns(db: Database): void {
  runSchemaMigrations(db, 'mod-remote-access-push-platform', MOD_PUSH_PLATFORM_MIGRATIONS, {
    allowBaselineChecksumAdoption: true,
  });
}

export interface NativePushSecretStorePort {
  get(key: string): string | undefined;
  set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void;
  delete(key: string): boolean;
}

export interface ApnsCredentialsConfig {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly bundleId?: string | undefined;
  readonly sandbox?: boolean | undefined;
}

export interface FcmServiceAccountConfig {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKeyPem: string;
  readonly tokenUri: string;
}

export interface NativePushDeliveryResult {
  readonly delivered: boolean;
  readonly status: number;
  readonly deadToken?: boolean | undefined;
  readonly reason?: string | undefined;
}

export function isPushPlatform(raw: string | undefined): raw is PushPlatform {
  return raw === 'webpush' || raw === 'apns' || raw === 'fcm';
}

export function validateNativePushDeviceToken(platform: 'apns' | 'fcm', rawToken: string): string {
  const token = rawToken.trim();
  if (platform === 'apns') {
    if (!APNS_TOKEN_RE.test(token)) {
      throw new Error('This is not a device token of Apple. It has at least 32 characters, digits and the letters a to f.');
    }
    return token.toLowerCase();
  }
  if (!FCM_TOKEN_RE.test(token)) {
    throw new Error('This is not a registration token of Firebase.');
  }
  return token;
}

export function validateNativePushTopic(rawTopic?: string): string | undefined {
  const trimmed = rawTopic?.trim();
  if (!trimmed) return undefined;
  if (!SAFE_TOPIC_RE.test(trimmed)) {
    throw new Error('The ID of the app looks like com.example.app.');
  }
  return trimmed;
}

export function canonicalNativePushEndpoint(platform: 'apns' | 'fcm', deviceToken: string, topic?: string): string {
  const hashPrefix = createHash('sha256').update(deviceToken).digest('hex').slice(0, 32);
  if (platform === 'apns') {
    return `apns://${topic ?? 'default'}/${hashPrefix}`;
  }
  return `fcm://${topic ?? 'default'}/${hashPrefix}`;
}

const NOT_THE_APPLE_KEY = 'This is not the key from Apple. Paste the whole text of the .p8 file, with its first and last line.';
const NOT_THE_FIREBASE_FILE = 'This is not the file from Firebase. Paste the whole text of the JSON file you get there for the service account.';

function assertValidP256PrivateKeyPem(pem: string): void {
  let keyObj: ReturnType<typeof createPrivateKey>;
  try {
    keyObj = createPrivateKey(pem);
  } catch {
    throw new Error(NOT_THE_APPLE_KEY);
  }
  if (keyObj.asymmetricKeyType !== 'ec' || keyObj.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error(NOT_THE_APPLE_KEY);
  }
}

function assertValidRsaPrivateKeyPem(pem: string): void {
  let keyObj: ReturnType<typeof createPrivateKey>;
  try {
    keyObj = createPrivateKey(pem);
  } catch {
    throw new Error(NOT_THE_FIREBASE_FILE);
  }
  if (keyObj.asymmetricKeyType !== 'rsa') {
    throw new Error(NOT_THE_FIREBASE_FILE);
  }
}

export function configureApnsCredentials(
  secrets: NativePushSecretStorePort,
  input: ApnsCredentialsConfig,
): { readonly teamId: string; readonly keyId: string; readonly bundleId?: string | undefined; readonly sandbox: boolean } {
  const teamId = input.teamId.trim().toUpperCase();
  const keyId = input.keyId.trim().toUpperCase();
  if (!APNS_ID_RE.test(teamId)) {
    throw new Error('The team ID from Apple has 10 letters and digits.');
  }
  if (!APNS_ID_RE.test(keyId)) {
    throw new Error('The key ID from Apple has 10 letters and digits.');
  }
  const privateKeyPem = input.privateKeyPem.trim();
  assertValidP256PrivateKeyPem(privateKeyPem);
  const bundleId = validateNativePushTopic(input.bundleId);
  const sandbox = input.sandbox === true;
  const serialized: ApnsCredentialsConfig = {
    teamId,
    keyId,
    privateKeyPem,
    ...(bundleId ? { bundleId } : {}),
    sandbox,
  };
  secrets.set('push.apns.privateKey', JSON.stringify(serialized), 'daemon-needed');
  return { teamId, keyId, ...(bundleId ? { bundleId } : {}), sandbox };
}

const APPLE_KEY_UNREADABLE = 'The saved key from Apple for notifications can\'t be read. Enter it again.';

export function loadApnsCredentials(secrets: NativePushSecretStorePort): ApnsCredentialsConfig {
  const raw = secrets.get(APNS_PRIVATE_KEY_SECRET_KEY);
  if (!raw) {
    throw new Error('The key from Apple for notifications is not saved yet.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(APPLE_KEY_UNREADABLE);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(APPLE_KEY_UNREADABLE);
  }
  const obj = parsed as Record<string, unknown>;
  const teamId = typeof obj['teamId'] === 'string' ? obj['teamId'].trim() : '';
  const keyId = typeof obj['keyId'] === 'string' ? obj['keyId'].trim() : '';
  const privateKeyPem = typeof obj['privateKeyPem'] === 'string' ? obj['privateKeyPem'].trim() : '';
  const bundleId = typeof obj['bundleId'] === 'string' ? validateNativePushTopic(obj['bundleId']) : undefined;
  const sandbox = obj['sandbox'] === true;
  if (!APNS_ID_RE.test(teamId) || !APNS_ID_RE.test(keyId) || !privateKeyPem) {
    throw new Error(APPLE_KEY_UNREADABLE);
  }
  assertValidP256PrivateKeyPem(privateKeyPem);
  return { teamId, keyId, privateKeyPem, ...(bundleId ? { bundleId } : {}), sandbox };
}

export function signApnsProviderJwt(input: {
  readonly teamId: string;
  readonly keyId: string;
  readonly privateKeyPem: string;
  readonly nowSeconds?: number | undefined;
}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: input.keyId })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: input.teamId,
    iat: input.nowSeconds ?? Math.floor(Date.now() / 1000),
  })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signer = createSign('SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign({ key: input.privateKeyPem, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `${signingInput}.${sig}`;
}

export async function dispatchApnsNotification(input: {
  readonly deviceToken: string;
  readonly title: string;
  readonly body: string;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
  readonly topic?: string | undefined;
  readonly sandbox?: boolean | undefined;
  readonly secrets?: NativePushSecretStorePort | undefined;
  readonly credentials?: ApnsCredentialsConfig | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
  readonly nowSeconds?: number | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
}): Promise<NativePushDeliveryResult> {
  const creds = input.credentials ?? (input.secrets ? loadApnsCredentials(input.secrets) : undefined);
  if (!creds) {
    throw new Error('APNs credentials are required to dispatch APNs notifications');
  }
  const deviceToken = validateNativePushDeviceToken('apns', input.deviceToken);
  const topic = validateNativePushTopic(input.topic ?? creds.bundleId);
  if (!topic) {
    throw new Error('Apple needs the ID of the app the notification is for, and none is saved.');
  }
  const useSandbox = input.sandbox ?? creds.sandbox ?? false;
  const baseUrl = useSandbox ? APNS_SANDBOX_BASE_URL : APNS_PROD_BASE_URL;
  const targetUrl = `${baseUrl}/3/device/${encodeURIComponent(deviceToken)}`;
  const dest = await resolveSafePublicDestination(targetUrl, input.dnsLookupFn, { requireHttps: true });
  const jwt = signApnsProviderJwt({
    teamId: creds.teamId,
    keyId: creds.keyId,
    privateKeyPem: creds.privateKeyPem,
    nowSeconds: input.nowSeconds,
  });
  const apnsPayload = JSON.stringify({
    aps: {
      alert: { title: input.title, body: input.body },
      sound: 'default',
    },
    ...(input.data ? { data: input.data } : {}),
  });
  const requester = input.requestFn ?? pinnedHttpRequestAnyAddress;
  const resp = await requester(dest.url, dest.addresses, {
    method: 'POST',
    headers: {
      authorization: `bearer ${jwt}`,
      'apns-topic': topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'content-type': 'application/json',
    },
    body: apnsPayload,
    signal: AbortSignal.timeout(15_000),
  });
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`Refused HTTP ${resp.status} redirect from APNs endpoint`);
  }
  if (resp.ok) {
    await resp.body?.cancel().catch(() => {});
    return { delivered: true, status: resp.status };
  }
  let reason: string | undefined;
  try {
    const text = await readBoundedTextStrict(resp, MAX_PUSH_RESPONSE_BYTES, 'APNs error response');
    if (text.trim()) {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rawReason = (parsed as { reason?: unknown }).reason;
        if (typeof rawReason === 'string' && rawReason.trim()) {
          reason = redactLocalText(rawReason.trim(), input.extraSecrets);
        }
      }
    }
  } catch {
    // Ignore malformed error body
  }
  const deadToken = resp.status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered';
  return {
    delivered: false,
    status: resp.status,
    ...(deadToken ? { deadToken: true } : {}),
    ...(reason ? { reason } : {}),
  };
}

function parseAndValidateFcmServiceAccount(rawJson: string): FcmServiceAccountConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error(NOT_THE_FIREBASE_FILE);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(NOT_THE_FIREBASE_FILE);
  }
  const obj = parsed as Record<string, unknown>;
  const projectId = typeof obj['project_id'] === 'string'
    ? obj['project_id'].trim()
    : typeof obj['projectId'] === 'string'
      ? obj['projectId'].trim()
      : '';
  const clientEmail = typeof obj['client_email'] === 'string'
    ? obj['client_email'].trim()
    : typeof obj['clientEmail'] === 'string'
      ? obj['clientEmail'].trim()
      : '';
  const privateKeyPem = typeof obj['private_key'] === 'string'
    ? obj['private_key'].trim()
    : typeof obj['privateKeyPem'] === 'string'
      ? obj['privateKeyPem'].trim()
      : '';
  const tokenUri = typeof obj['token_uri'] === 'string' && obj['token_uri'].trim()
    ? obj['token_uri'].trim()
    : typeof obj['tokenUri'] === 'string' && obj['tokenUri'].trim()
      ? obj['tokenUri'].trim()
      : FCM_DEFAULT_TOKEN_URI;

  if (!SAFE_PROJECT_ID_RE.test(projectId)) {
    throw new Error(NOT_THE_FIREBASE_FILE);
  }
  if (!clientEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clientEmail)) {
    throw new Error(NOT_THE_FIREBASE_FILE);
  }
  assertValidRsaPrivateKeyPem(privateKeyPem);
  if (!URL.canParse(tokenUri)) throw new Error(NOT_THE_FIREBASE_FILE);
  const parsedTokenUri = new URL(tokenUri);
  if (parsedTokenUri.protocol !== 'https:' || parsedTokenUri.username || parsedTokenUri.password) {
    throw new Error('The address for signing in (token_uri) in this file has to begin with https:// and have no name or password in it.');
  }
  if (isRestrictedHost(parsedTokenUri.hostname)) {
    throw new Error(`The address for signing in (token_uri) in this file leads to ${parsedTokenUri.hostname}, which is not on the internet.`);
  }
  return { projectId, clientEmail, privateKeyPem, tokenUri: parsedTokenUri.toString() };
}

export function configureFcmCredentials(
  secrets: NativePushSecretStorePort,
  input: { readonly serviceAccountJson: string },
): { readonly projectId: string; readonly clientEmail: string; readonly tokenUri: string } {
  const validated = parseAndValidateFcmServiceAccount(input.serviceAccountJson);
  const storedPayload = JSON.stringify({
    project_id: validated.projectId,
    client_email: validated.clientEmail,
    private_key: validated.privateKeyPem,
    token_uri: validated.tokenUri,
  });
  secrets.set('push.fcm.serviceAccountJson', storedPayload, 'daemon-needed');
  return {
    projectId: validated.projectId,
    clientEmail: validated.clientEmail,
    tokenUri: validated.tokenUri,
  };
}

export function loadFcmCredentials(secrets: NativePushSecretStorePort): FcmServiceAccountConfig {
  const raw = secrets.get(FCM_SERVICE_ACCOUNT_SECRET_KEY);
  if (!raw) {
    throw new Error('FCM service account credentials are not configured in secret store');
  }
  return parseAndValidateFcmServiceAccount(raw);
}

export function mintFcmOAuth2Assertion(input: {
  readonly clientEmail: string;
  readonly privateKeyPem: string;
  readonly tokenUri: string;
  readonly nowSeconds?: number | undefined;
}): string {
  const nowSec = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: input.clientEmail,
    scope: FCM_MESSAGING_SCOPE,
    aud: input.tokenUri,
    iat: nowSec,
    exp: nowSec + 3600,
  })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign(input.privateKeyPem).toString('base64url');
  return `${signingInput}.${sig}`;
}

export async function exchangeFcmOAuth2Token(input: {
  readonly credentials: FcmServiceAccountConfig;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
  readonly nowSeconds?: number | undefined;
}): Promise<{ readonly accessToken: string; readonly expiresIn: number }> {
  const assertion = mintFcmOAuth2Assertion({
    clientEmail: input.credentials.clientEmail,
    privateKeyPem: input.credentials.privateKeyPem,
    tokenUri: input.credentials.tokenUri,
    nowSeconds: input.nowSeconds,
  });
  const dest = await resolveSafePublicDestination(input.credentials.tokenUri, input.dnsLookupFn, { requireHttps: true });
  const requester = input.requestFn ?? pinnedHttpRequestAnyAddress;
  const form = new URLSearchParams();
  form.set('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  form.set('assertion', assertion);
  const resp = await requester(dest.url, dest.addresses, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`Refused HTTP ${resp.status} redirect from FCM OAuth2 token endpoint`);
  }
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`FCM OAuth2 token exchange failed: HTTP ${resp.status}`);
  }
  const parsed = await readBoundedJsonStrict(resp, MAX_PUSH_RESPONSE_BYTES, 'FCM OAuth2 token response');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid FCM OAuth2 token response');
  }
  const obj = parsed as Record<string, unknown>;
  const accessToken = typeof obj['access_token'] === 'string' ? obj['access_token'].trim() : '';
  const expiresIn = typeof obj['expires_in'] === 'number' && Number.isFinite(obj['expires_in']) ? obj['expires_in'] : 3600;
  if (!accessToken) {
    throw new Error('FCM OAuth2 token response is missing access_token');
  }
  return { accessToken, expiresIn };
}

function stringifyFcmDataMap(data: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}

export async function dispatchFcmNotification(input: {
  readonly deviceToken: string;
  readonly title: string;
  readonly body: string;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
  readonly secrets?: NativePushSecretStorePort | undefined;
  readonly credentials?: FcmServiceAccountConfig | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
  readonly nowSeconds?: number | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
}): Promise<NativePushDeliveryResult> {
  const creds = input.credentials ?? (input.secrets ? loadFcmCredentials(input.secrets) : undefined);
  if (!creds) {
    throw new Error('FCM service account credentials are required to dispatch FCM notifications');
  }
  const deviceToken = validateNativePushDeviceToken('fcm', input.deviceToken);
  const { accessToken } = await exchangeFcmOAuth2Token({
    credentials: creds,
    dnsLookupFn: input.dnsLookupFn,
    requestFn: input.requestFn,
    nowSeconds: input.nowSeconds,
  });

  const targetUrl = `${FCM_API_BASE_URL}/v1/projects/${encodeURIComponent(creds.projectId)}/messages:send`;
  const dest = await resolveSafePublicDestination(targetUrl, input.dnsLookupFn, { requireHttps: true });
  const requester = input.requestFn ?? pinnedHttpRequestAnyAddress;
  const fcmBody = JSON.stringify({
    message: {
      token: deviceToken,
      notification: { title: input.title, body: input.body },
      ...(input.data ? { data: stringifyFcmDataMap(input.data) } : {}),
    },
  });
  const resp = await requester(dest.url, dest.addresses, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: fcmBody,
    signal: AbortSignal.timeout(15_000),
  });
  if (resp.status >= 300 && resp.status < 400) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`Refused HTTP ${resp.status} redirect from FCM endpoint`);
  }
  if (resp.ok) {
    await resp.body?.cancel().catch(() => {});
    return { delivered: true, status: resp.status };
  }
  let reason: string | undefined;
  let deadToken = resp.status === 404;
  try {
    const text = await readBoundedTextStrict(resp, MAX_PUSH_RESPONSE_BYTES, 'FCM error response');
    if (text.includes('UNREGISTERED')) deadToken = true;
    if (text.trim()) {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const errObj = (parsed as { error?: unknown }).error;
        if (errObj && typeof errObj === 'object' && !Array.isArray(errObj)) {
          const msg = (errObj as { message?: unknown; status?: unknown }).message ?? (errObj as { status?: unknown }).status;
          if (typeof msg === 'string' && msg.trim()) {
            reason = redactLocalText(msg.trim(), [...(input.extraSecrets ?? []), accessToken]);
          }
        }
      }
    }
  } catch {
    // Ignore malformed error body
  }
  return {
    delivered: false,
    status: resp.status,
    ...(deadToken ? { deadToken: true } : {}),
    ...(reason ? { reason } : {}),
  };
}

export const DEFAULT_VAPID_SUBJECT = 'mailto:goodvibes-push@goodvibes.invalid';

export function isValidVapidSubject(subject: string): boolean {
  if (subject.length === 0 || /\s/.test(subject)) return false;
  let parsed: URL;
  try {
    parsed = new URL(subject);
  } catch {
    return false;
  }
  if (parsed.protocol === 'mailto:') {
    return /^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(parsed.pathname);
  }
  return parsed.protocol === 'https:' && parsed.hostname.length > 0;
}

export function decodeAndValidateWebPushKeys(
  p256dh: string,
  auth: string,
): { readonly clientPub: Buffer; readonly authSecret: Buffer } {
  let pubBytes: Uint8Array;
  try {
    pubBytes = base64UrlDecode(p256dh);
  } catch {
    throw new Error('Invalid Web Push p256dh key (malformed base64url encoding)');
  }
  if (pubBytes.byteLength !== 65 || pubBytes[0] !== 0x04) {
    throw new Error('Invalid Web Push p256dh key (expected 65-byte uncompressed P-256 point in base64url)');
  }
  try {
    createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: Buffer.from(pubBytes.subarray(1, 33)).toString('base64url'),
        y: Buffer.from(pubBytes.subarray(33, 65)).toString('base64url'),
      },
      format: 'jwk',
    });
  } catch {
    throw new Error('Invalid Web Push p256dh key (point is not on the P-256 curve)');
  }
  let authBytes: Uint8Array;
  try {
    authBytes = base64UrlDecode(auth);
  } catch {
    throw new Error('Invalid Web Push auth secret (malformed base64url encoding)');
  }
  if (authBytes.byteLength !== 16) {
    throw new Error('Invalid Web Push auth secret (expected 16-byte secret in base64url)');
  }
  return {
    clientPub: Buffer.from(pubBytes.buffer, pubBytes.byteOffset, pubBytes.byteLength),
    authSecret: Buffer.from(authBytes.buffer, authBytes.byteOffset, authBytes.byteLength),
  };
}

/** Maximum Web Push plaintext bytes so the full RFC 8291 `aes128gcm` body (86B header + 1B delimiter + 16B GCM tag) stays <= 4096 bytes. */
export const PUSH_MAX_PLAINTEXT_BYTES = 3993;

/** RFC 8291 + RFC 8188 AES-128-GCM Web Push payload encryption using P-256 ECDH & HKDF-SHA256. */
export function encryptWebPushPayload(input: {
  readonly plaintext: string;
  readonly clientPublicKeyBase64Url: string;
  readonly authSecretBase64Url: string;
}): { readonly ciphertext: Buffer; readonly serverPublicKeyBase64Url: string; readonly saltBase64Url: string } {
  const { clientPub, authSecret } = decodeAndValidateWebPushKeys(
    input.clientPublicKeyBase64Url,
    input.authSecretBase64Url,
  );
  const plaintextBuf = Buffer.from(input.plaintext, 'utf8');
  if (plaintextBuf.length > PUSH_MAX_PLAINTEXT_BYTES) {
    throw new Error(`Web Push plaintext exceeds RFC 8291 4096-byte body limit (${plaintextBuf.length} > ${PUSH_MAX_PLAINTEXT_BYTES} bytes)`);
  }
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const serverPub = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(clientPub);
  const salt = randomBytes(16);

  const hkdfExtract = (key: Buffer, data: Buffer): Buffer => createHmac('sha256', key).update(data).digest();
  const hkdfExpand = (prk: Buffer, info: Buffer, len: number): Buffer =>
    createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, len);

  const prkKey = hkdfExtract(authSecret, sharedSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\u0000', 'utf8'), clientPub, serverPub]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\u0000', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\u0000', 'utf8'), 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const padded = Buffer.concat([plaintextBuf, Buffer.from([2])]);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.concat([salt, Buffer.from([0, 0, 16, 0, serverPub.length]), serverPub]);
  return {
    ciphertext: Buffer.concat([header, encrypted]),
    serverPublicKeyBase64Url: serverPub.toString('base64url'),
    saltBase64Url: salt.toString('base64url'),
  };
}

/** Sign a VAPID ES256 JWT (RFC 8292) for Web Push endpoint authentication. */
export function signVapidJwt(input: { readonly audience: string; readonly subject: string; readonly privateKeyPem?: string | undefined }): { readonly jwt: string; readonly publicKeyPem: string } {
  const subject = input.subject.trim();
  if (!isValidVapidSubject(subject)) {
    throw new Error('Invalid VAPID subject (expected a mailto: address with a dotted domain or an https: URL)');
  }
  const pair = input.privateKeyPem
    ? {
        privateKey: input.privateKeyPem,
        publicKey: createPublicKey(input.privateKeyPem).export({ type: 'spki', format: 'pem' }).toString(),
      }
    : generateKeyPairSync('ec', { namedCurve: 'prime256v1', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    aud: input.audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signer = createSign('SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign({ key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return { jwt: `${signingInput}.${sig}`, publicKeyPem: pair.publicKey };
}

export function dispatchNativePlatformPush(input: {
  readonly platform: 'apns' | 'fcm';
  readonly deviceToken: string;
  readonly topic?: string | undefined;
  readonly title: string;
  readonly body: string;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
  readonly secrets?: NativePushSecretStorePort | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly requestFn?: typeof pinnedHttpRequestAnyAddress | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
}): Promise<NativePushDeliveryResult> {
  if (input.platform === 'apns') {
    return dispatchApnsNotification({
      deviceToken: input.deviceToken,
      topic: input.topic,
      title: input.title,
      body: input.body,
      data: input.data,
      secrets: input.secrets,
      dnsLookupFn: input.dnsLookupFn,
      requestFn: input.requestFn,
      extraSecrets: input.extraSecrets,
    });
  }
  return dispatchFcmNotification({
    deviceToken: input.deviceToken,
    title: input.title,
    body: input.body,
    data: input.data,
    secrets: input.secrets,
    dnsLookupFn: input.dnsLookupFn,
    requestFn: input.requestFn,
    extraSecrets: input.extraSecrets,
  });
}

export interface RegisterNativePushConfigRpcDeps {
  readonly secretStore?: NativePushSecretStorePort | undefined;
  readonly assertOwnerOnly: (action: string) => void;
  readonly assertNonContinuationCaller: (action: string) => unknown;
}

export function registerNativePushConfigRpcs(
  ctx: ModuleContext,
  deps: RegisterNativePushConfigRpcDeps,
): void {
  ctx.registerRpc({
    method: 'remote.push.configureApns',
    riskClass: 'admin',
    description: 'Configure APNs signing credentials (P-256 key, Team ID, Key ID) in encrypted daemon secret storage',
    inputSchema: z.object({
      teamId: z.string().trim().min(10).max(10),
      keyId: z.string().trim().min(10).max(10),
      privateKeyPem: z.string().min(1).max(16_384),
      bundleId: z.string().trim().min(1).max(256).optional(),
      sandbox: z.boolean().optional(),
    }),
    handler: async (p) => {
      deps.assertOwnerOnly('configure APNs push credentials');
      deps.assertNonContinuationCaller('configure APNs push credentials');
      if (!deps.secretStore) {
        throw new Error('Encrypted secretStore is required to persist APNs credentials');
      }
      return configureApnsCredentials(deps.secretStore, p);
    },
  });

  ctx.registerRpc({
    method: 'remote.push.configureFcm',
    riskClass: 'admin',
    description: 'Configure FCM service account JSON credentials in encrypted daemon secret storage',
    inputSchema: z.object({
      serviceAccountJson: z.string().min(1).max(32_768),
    }),
    handler: async (p) => {
      deps.assertOwnerOnly('configure FCM push credentials');
      deps.assertNonContinuationCaller('configure FCM push credentials');
      if (!deps.secretStore) {
        throw new Error('Encrypted secretStore is required to persist FCM credentials');
      }
      return configureFcmCredentials(deps.secretStore, p);
    },
  });
}
