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
import { runSchemaMigrations, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { isRestrictedHost, readBoundedJsonStrict } from '@goodvibes/sandbox';
import { askPushService, lastsSeconds, type PushDelivery, type PushRequestOptions } from './push-service.ts';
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

/** What is on its way to a device, one row for each place it is to appear at. */
const WAITING_PUSHES_DDL = `
  CREATE TABLE IF NOT EXISTS mod_waiting_pushes (
    id TEXT NOT NULL,
    subscription_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    data_json TEXT,
    about TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    not_before INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    is_told INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (id, subscription_id)
  );
`;

/**
 * Which devices were paired with another machine of the group, and with the pair of which machine a browser was asked
 * whether it takes notifications: its public key, or nothing for the one of this machine.
 */
const DEVICES_OF_THE_GROUP_DDL = `
  ALTER TABLE mod_paired_devices ADD COLUMN is_from_group INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE mod_push_subscriptions ADD COLUMN vapid_key TEXT;
`;

/** Of codes that opened a chat on another device. No app ever made one. */
const NO_CODES_TO_GO_ON_ELSEWHERE_DDL = 'DROP TABLE IF EXISTS mod_native_continuations;';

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
  {
    version: 2,
    name: 'mod_waiting_pushes_v2',
    checksumSource: WAITING_PUSHES_DDL,
    up(db: Database): void {
      db.exec(WAITING_PUSHES_DDL);
    },
  },
  {
    version: 3,
    name: 'devices_of_the_group_v3',
    checksumSource: DEVICES_OF_THE_GROUP_DDL,
    up(db: Database): void {
      runStatements(db, DEVICES_OF_THE_GROUP_DDL);
    },
  },
  {
    version: 4,
    name: 'no_codes_to_go_on_elsewhere_v4',
    checksumSource: NO_CODES_TO_GO_ON_ELSEWHERE_DDL,
    up(db: Database): void {
      runStatements(db, NO_CODES_TO_GO_ON_ELSEWHERE_DDL);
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
  /** What the service says why it refused it. */
  readonly reason?: string | undefined;
}

/** What a device of Apple's or Firebase's is sent. */
export interface NativePushInput extends PushDelivery {
  readonly deviceToken: string;
  readonly title: string;
  readonly body: string;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
  readonly secrets?: NativePushSecretStorePort | undefined;
  readonly nowSeconds?: number | undefined;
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
const NO_APPLE_KEY = 'The key from Apple for notifications is not saved yet.';

export function loadApnsCredentials(secrets: NativePushSecretStorePort): ApnsCredentialsConfig {
  const raw = secrets.get(APNS_PRIVATE_KEY_SECRET_KEY);
  if (!raw) {
    throw new Error(NO_APPLE_KEY);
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

/** Apple takes each for an hour, and refuses the notifications of who makes more than one in 20 minutes. */
const APPLE_TOKEN_LASTS_SECONDS = 45 * 60;
let appleToken: { readonly of: string; readonly madeAt: number; readonly jwt: string } | undefined;

function appleTokenFor({ teamId, keyId, privateKeyPem }: ApnsCredentialsConfig, now: number): string {
  const of = createHash('sha256').update(`${teamId}\0${keyId}\0${privateKeyPem}`).digest('hex');
  if (appleToken?.of !== of || appleToken.madeAt > now || now - appleToken.madeAt > APPLE_TOKEN_LASTS_SECONDS) {
    appleToken = { of, madeAt: now, jwt: signApnsProviderJwt({ teamId, keyId, privateKeyPem, nowSeconds: now }) };
  }
  return appleToken.jwt;
}

/** The form of an ID that Apple takes. */
const asUuid = (id: string): string => id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

/** Gives nothing back when it was no longer wanted, and throws a `PushLaterError` when it may arrive later. */
export async function dispatchApnsNotification(input: NativePushInput & {
  readonly topic?: string | undefined;
}): Promise<NativePushDeliveryResult | undefined> {
  if (!input.secrets) throw new Error(NO_APPLE_KEY);
  const creds = loadApnsCredentials(input.secrets);
  const deviceToken = validateNativePushDeviceToken('apns', input.deviceToken);
  const topic = validateNativePushTopic(input.topic ?? creds.bundleId);
  if (!topic) {
    throw new Error('Apple needs the ID of the app the notification is for, and none is saved.');
  }
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const baseUrl = creds.sandbox ? APNS_SANDBOX_BASE_URL : APNS_PROD_BASE_URL;
  const apnsPayload = JSON.stringify({
    aps: {
      alert: { title: input.title, body: input.body },
      sound: 'default',
    },
    ...(input.data ? { data: input.data } : {}),
  });
  const answer = await askPushService(`${baseUrl}/3/device/${encodeURIComponent(deviceToken)}`, {
    authorization: `bearer ${appleTokenFor(creds, now)}`,
    'apns-topic': topic,
    'apns-push-type': 'alert',
    'apns-priority': '10',
    'apns-expiration': String(now + lastsSeconds(input)),
    ...(input.id ? { 'apns-id': asUuid(input.id), 'apns-collapse-id': input.id } : {}),
    'content-type': 'application/json',
  }, apnsPayload, { ...input, isHttp2: true });
  if (!answer) return undefined;
  const { status } = answer;
  if (answer.isTaken) return { delivered: true, status };
  const { words: reason } = answer;
  const deadToken = status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered';
  return { delivered: false, status, ...(deadToken ? { deadToken: true } : {}), ...(reason ? { reason } : {}) };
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

const NO_FIREBASE_FILE = 'The file from Firebase for notifications is not saved yet.';

export function loadFcmCredentials(secrets: NativePushSecretStorePort): FcmServiceAccountConfig {
  const raw = secrets.get(FCM_SERVICE_ACCOUNT_SECRET_KEY);
  if (!raw) {
    throw new Error(NO_FIREBASE_FILE);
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

/** Signs in with the file from Firebase. Gives nothing back when it was no longer wanted. */
async function signInAtFirebase(
  { clientEmail, privateKeyPem, tokenUri }: FcmServiceAccountConfig,
  nowSeconds: number | undefined,
  options: PushRequestOptions,
): Promise<string | undefined> {
  const { host } = new URL(tokenUri);
  let accessToken = '';
  const answer = await askPushService(tokenUri, {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  }, new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: mintFcmOAuth2Assertion({ clientEmail, privateKeyPem, tokenUri, nowSeconds }),
  }).toString(), {
    ...options,
    reads: async (resp) => {
      const said = await readBoundedJsonStrict(resp, MAX_PUSH_RESPONSE_BYTES, host);
      const token = said && typeof said === 'object' && 'access_token' in said ? said.access_token : undefined;
      accessToken = typeof token === 'string' ? token.trim() : '';
      if (!accessToken) throw new Error(`${host} gave no key for sending notifications.`);
    },
  });
  if (!answer) return undefined;
  if (!answer.isTaken) {
    throw new Error(`Firebase does not take the saved file any more (HTTP ${answer.status})${answer.words ? `: ${answer.words}` : '.'}`);
  }
  return accessToken;
}

function stringifyFcmDataMap(data: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}

/** Gives nothing back when it was no longer wanted, and throws a `PushLaterError` when it may arrive later. */
export async function dispatchFcmNotification(input: NativePushInput): Promise<NativePushDeliveryResult | undefined> {
  if (!input.secrets) throw new Error(NO_FIREBASE_FILE);
  const creds = loadFcmCredentials(input.secrets);
  const deviceToken = validateNativePushDeviceToken('fcm', input.deviceToken);
  const accessToken = await signInAtFirebase(creds, input.nowSeconds, input);
  if (accessToken === undefined) return undefined;
  const seconds = lastsSeconds(input);
  const fcmBody = JSON.stringify({
    message: {
      token: deviceToken,
      notification: { title: input.title, body: input.body },
      ...(input.data ? { data: stringifyFcmDataMap(input.data) } : {}),
      android: { ttl: `${seconds}s`, ...(input.id ? { notification: { tag: input.id } } : {}) },
      ...(input.id ? { apns: { headers: { 'apns-collapse-id': input.id } } } : {}),
    },
  });
  const answer = await askPushService(`${FCM_API_BASE_URL}/v1/projects/${encodeURIComponent(creds.projectId)}/messages:send`, {
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
  }, fcmBody, { ...input, extraSecrets: [...(input.extraSecrets ?? []), accessToken] });
  if (!answer) return undefined;
  const { status } = answer;
  if (answer.isTaken) return { delivered: true, status };
  const deadToken = status === 404 || answer.text.includes('UNREGISTERED');
  return { delivered: false, status, ...(deadToken ? { deadToken: true } : {}), ...(answer.words ? { reason: answer.words } : {}) };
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

export interface RegisterNativePushConfigRpcDeps {
  readonly secretStore?: NativePushSecretStorePort | undefined;
  readonly assertOwnerOnly: (action: string) => void;
  readonly assertLastingCaller: () => unknown;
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
      deps.assertLastingCaller();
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
      deps.assertLastingCaller();
      if (!deps.secretStore) {
        throw new Error('Encrypted secretStore is required to persist FCM credentials');
      }
      return configureFcmCredentials(deps.secretStore, p);
    },
  });
}
