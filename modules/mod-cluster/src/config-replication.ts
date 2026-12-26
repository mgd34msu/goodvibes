import { createHash } from 'node:crypto';
import {
  isWrappedKeyEnvelope,
  openSealedEnvelope,
  sealForMember,
  type WrappedKeyEnvelope,
} from './group-crypto.ts';
import { canonicalJson } from './protocol-envelope.ts';

/**
 * Fail-Closed Config Replication, Privacy Guard & Chunked Snapshot Transfers lifted from
 * v3 `platform/cluster/{config-replica,config-replication-policy,config-replication-privacy,config-snapshot-transfer}.ts`.
 *
 * DESIGN INVARIANTS:
 * - Fail-closed path classification: only allowlisted group-owned domains replicate;
 *   `cluster.*`, `controlPlane.*`, machine ports (`*.port`, `listenPort`, `bindHost`),
 *   and unclassified paths are strictly refused.
 * - Logical CRDT merge: strictly `(revision, deleted beats write at equal rev, origin tiebreak)` —
 *   wall-clock timestamps are NEVER compared for conflict resolution.
 * - Privacy guard: raw credential literals are refused in replicated config values; only
 *   `goodvibes://secrets/goodvibes/<key>` pointers may appear in config, while secret payloads
 *   cross the wire ONLY X25519-sealed per active member under `CONFIG_SECRET_SEAL_CONTEXT`.
 * - Bounded chunked snapshot transfer: 12 KiB chunks, 32 MiB total / per-sender cap, 30s TTL,
 *   retires inconsistent/replayed transfer IDs.
 */

export const CONFIG_SECRET_SEAL_CONTEXT = 'goodvibes-cluster-config-secret-v1';
export const SECRET_POINTER_PREFIX = 'goodvibes://secrets/goodvibes/';

export const REPLICATED_CONFIG_DOMAINS: readonly string[] = Object.freeze([
  // v4 core daemon settings domains
  'permissions.',
  'drivers.',
  'model.',
  'routing.',
  'promptCache.',
  'embeddings.',
  'modules.',
  'autonomy.',
  'ui.',
  'voice.',
  'decision.',
  'automation.',
  // v3-compatible group-owned domains
  'surfaces.',
  'conversationGate.',
  'checkin.',
  'watchers.',
  'integrations.',
  'atRest.',
  'device.',
  'payments.',
  'calendar.',
  'google.oauth.',
  'ownerProfile.',
  'occasions.',
  'browser.',
  'skills.',
  'memory.',
  'knowledge.',
  'schedules.',
  // What the user decides about one of the machines, for all of them (see `member-workers.ts`)
  'machines.',
]);

/** Exact daemon-owned keys explicitly allowlisted for group replication despite their machine-local parent domain. */
export const REPLICATED_CONFIG_KEYS: readonly string[] = Object.freeze([
  'daemon.timezone',
]);

export const MACHINE_LOCAL_DOMAINS: readonly string[] = Object.freeze([
  'cluster.',
  'controlPlane.',
  'daemon.',
  'local.',
  'paths.',
  'runtime.',
  'server.',
  'tls.',
  'http.',
  'httpListener.',
  'web.',
  'secureAddress.',
  'relay.',
  'remote.',
  'power.',
  'update.',
  'identity.',
  'auth.',
  'secrets.',
  'tokens.',
  'tailscale.',
  'ssh.',
  'cloudflare.',
  'push.',
  'judgment.',
  'service.',
  'voice.local.',
  'drivers.local.',
  'embeddings.local.',
  'decision.local.',
  'ui.local.',
]);

/** Exact config keys that are strictly machine-local even inside an otherwise replicated parent domain. */
export const MACHINE_LOCAL_CONFIG_KEYS: readonly string[] = Object.freeze([
  'ownerProfile.path',
  'profile.path',
  'hostedSessions.maxSessions',
  'decision.calibrationPath',
  'drivers.binaryPaths',
  'embeddings.localPath',
  'voice.inputDevice',
  'voice.outputDevice',
]);

const MACHINE_LOCAL_KEY_PATTERN =
  /(?:^|\.)(?:listenPort|bindPort|port|bindHost|listenHost|socketPath|pidFile|dataDir|homeDir|binaryPath|executablePath|cliPath|modelPath|certFile|keyFile|caFile|deviceId|nodeId|machineId|hostId|instanceId)(?:\.|$)/i;

export type ConfigPathClassification =
  | { readonly replicate: true; readonly domain: string }
  | { readonly replicate: false; readonly reason: string };

function isValidConfigPathSyntax(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  const trimmed = path.trim();
  if (
    trimmed.length === 0 ||
    path !== trimmed ||
    trimmed.startsWith('.') ||
    trimmed.endsWith('.') ||
    trimmed.includes('..')
  ) {
    return false;
  }
  if (PROTOTYPE_SECRET_KEYS.has(trimmed.toLowerCase())) {
    return false;
  }
  for (const segment of trimmed.split('.')) {
    const segTrimmed = segment.trim();
    if (segTrimmed.length === 0 || segment !== segTrimmed) {
      return false;
    }
    if (PROTOTYPE_SECRET_KEYS.has(segTrimmed.toLowerCase())) {
      return false;
    }
  }
  return true;
}

function isValidConfigActorId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 256 &&
    value === trimmed &&
    trimmed !== '*' &&
    !trimmed.includes('@') &&
    !PROTOTYPE_SECRET_KEYS.has(trimmed) &&
    !PROTOTYPE_SECRET_KEYS.has(trimmed.toLowerCase())
  );
}

/**
 * Fail-closed config replication classifier:
 * returns `{ replicate: true }` ONLY for explicitly allowlisted group domains without machine-local keys.
 */
export function classifyConfigPath(path: string): ConfigPathClassification {
  if (!isValidConfigPathSyntax(path)) {
    return { replicate: false, reason: 'Invalid config path syntax' };
  }
  const normalized = path;
  if (REPLICATED_CONFIG_KEYS.includes(normalized)) {
    return { replicate: true, domain: 'daemon.' };
  }
  const normalizedLower = normalized.toLowerCase();
  for (const localKey of MACHINE_LOCAL_CONFIG_KEYS) {
    const localKeyLower = localKey.toLowerCase();
    if (normalizedLower === localKeyLower || normalizedLower.startsWith(`${localKeyLower}.`)) {
      return { replicate: false, reason: `Machine-local config key "${normalized}" never replicates` };
    }
  }
  for (const prefix of MACHINE_LOCAL_DOMAINS) {
    const prefixLower = prefix.toLowerCase();
    const bareDomainLower = prefixLower.endsWith('.') ? prefixLower.slice(0, -1) : prefixLower;
    if (normalizedLower.startsWith(prefixLower) || normalizedLower === bareDomainLower) {
      return { replicate: false, reason: `Machine-local domain "${prefix}" never replicates` };
    }
  }
  if (MACHINE_LOCAL_KEY_PATTERN.test(normalized)) {
    return { replicate: false, reason: `Machine-specific listening/path key "${normalized}" never replicates` };
  }
  for (const domain of REPLICATED_CONFIG_DOMAINS) {
    if (normalized.startsWith(domain)) {
      return { replicate: true, domain };
    }
  }
  return { replicate: false, reason: `Unclassified config path "${normalized}" rejected fail-closed` };
}

const RAW_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /\bsk-(?:live|test|proj|ant-api03)-[A-Za-z0-9_-]{12,}\b/,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /\bxapp-[0-9]+-[A-Za-z0-9-]+-[0-9]+-[A-Za-z0-9]+\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/, // Telegram bot token shape
  /\b(?:https?|wss?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?|smtps?|imaps?):\/\/[^/\s:@]+:[^/\s@]+@/i, // URL with embedded password
  /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\bgv(?:dev|rc|cont|peer)_[A-Za-z0-9_-]{6,}\b/,
  /\bgvj1-[A-Za-z0-9-]{6,}\b/i,
  /\bgv_[A-Za-z0-9_-]{6,}\b/,
];

const SENSITIVE_FIELD_NAME_PATTERN =
  /(?:^|[._-])(?:tokens?|secrets?|passwords?|passwd|api[_-]?keys?|private[_-]?keys?|client[_-]?secrets?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?headers?|authorization|cookies?|cvv|pan|passphrases?|seed[_-]?phrases?|mnemonics?|ssn|credentials?)$/i;

const SENSITIVE_CAMEL_SUFFIX_PATTERN =
  /(?:^|[a-z0-9])(?:Tokens?|Secrets?|Passwords?|Passwd|Passphrases?|ApiKeys?|APIKeys?|PrivateKeys?|Cookies?|AuthHeaders?|Authorization|SeedPhrases?|Mnemonics?|Credentials?)$/;

function hasSensitivePathSegment(path: string): boolean {
  for (const rawSegment of path.split('.')) {
    const cleaned = rawSegment.replace(/\[\d+\]/g, '').trim();
    if (
      cleaned.length > 0 &&
      (SENSITIVE_FIELD_NAME_PATTERN.test(cleaned) || SENSITIVE_CAMEL_SUFFIX_PATTERN.test(cleaned))
    ) {
      return true;
    }
  }
  return false;
}

const SECRET_KEY_SYNTAX_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const PROTOTYPE_SECRET_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const DISALLOWED_REPLICATED_SECRET_PREFIXES: readonly string[] = [
  'goodvibes_',
  'payments.',
  'email.',
  'calendar.',
  'channels.',
  'hooks.',
  'browser.',
  'mcp.',
  'remote.',
  'cluster.',
  'cluster.worker.',
  'cloudflare.',
  'cloudflare_',
  'op_',
  'otel_',
  'push.',
  'home_assistant_',
  'homeassistant_',
  'ha_',
  'peer.',
  'peers.',
  'peer_link.',
  'oidc.',
  'provider.pool.',
  'provider.connection.',
];

const DISALLOWED_REPLICATED_SECRET_SUFFIXES: readonly string[] = [
  '_webhook_secret',
  '.webhooksecret',
  '_signing_secret',
  '.signingsecret',
];

const DISALLOWED_REPLICATED_SECRET_EXACT: ReadonlySet<string> = new Set([
  'whatsapp_app_secret',
  'whatsapp.appsecret',
  'whatsapp_verify_token',
  'whatsapp.verifytoken',
]);

/**
 * Fail-closed policy check for secret keys allowed to replicate over `config.secret`:
 * blocks daemon-internal (`GOODVIBES_*`), local-vault namespaces (`payments.*`, `email.*`,
 * `calendar.*`, `channels.*`, `hooks.*`, `browser.*`, `mcp.*`, `remote.*`, `cluster.*`,
 * `cloudflare.*`, `CLOUDFLARE_*`, `OP_*`, `OTEL_*`, `push.*`, `HOME_ASSISTANT_*`,
 * `HOMEASSISTANT_*`, `HA_*`, `oidc.*`, `provider.pool.*`, `provider.connection.*`), daemon webhook/signing secrets,
 * prototype keys, and malformed syntax.
 */
export function isReplicableConfigSecretKey(secretKey: unknown): secretKey is string {
  if (typeof secretKey !== 'string') return false;
  if (!SECRET_KEY_SYNTAX_PATTERN.test(secretKey)) return false;
  if (secretKey.startsWith('.') || secretKey.endsWith('.') || secretKey.includes('..')) return false;
  const lower = secretKey.toLowerCase();
  if (PROTOTYPE_SECRET_KEYS.has(lower)) return false;
  for (const seg of lower.split('.')) {
    if (PROTOTYPE_SECRET_KEYS.has(seg)) return false;
  }
  if (DISALLOWED_REPLICATED_SECRET_EXACT.has(lower)) return false;
  for (const prefix of DISALLOWED_REPLICATED_SECRET_PREFIXES) {
    if (lower.startsWith(prefix)) return false;
  }
  for (const suffix of DISALLOWED_REPLICATED_SECRET_SUFFIXES) {
    if (lower.endsWith(suffix)) return false;
  }
  return true;
}

export function assertReplicableConfigSecretKey(secretKey: unknown): asserts secretKey is string {
  if (!isReplicableConfigSecretKey(secretKey)) {
    throw new Error(`Secret key "${String(secretKey)}" is not permitted for cluster config secret replication`);
  }
}

export function isSecretPointerRef(value: unknown): boolean {
  if (typeof value !== 'string' || !value.startsWith(SECRET_POINTER_PREFIX)) {
    return false;
  }
  const key = value.slice(SECRET_POINTER_PREFIX.length);
  if (key.length < 2) return false;
  return isReplicableConfigSecretKey(key);
}

/**
 * Recursively reject raw secret literals in any replicated config payload.
 * Sensitive field names MUST carry `goodvibes://secrets/goodvibes/<key>` pointers, never raw strings or numbers.
 */
export function assertNoRawSecretInReplica(path: string, value: unknown): void {
  const visit = (currentPath: string, node: unknown, depth: number): void => {
    if (depth > 16) throw new Error(`Replicated config "${currentPath}" exceeds max nesting depth`);
    if (typeof node === 'string') {
      if (node.toLowerCase().startsWith('goodvibes://secrets/')) {
        if (isSecretPointerRef(node)) return;
        throw new Error(
          `Disallowed or malformed secret pointer reference refused in replicated config "${currentPath}"`,
        );
      }
      for (const pattern of RAW_SECRET_PATTERNS) {
        if (pattern.test(node)) {
          throw new Error(
            `Raw credential literal refused in replicated config "${currentPath}" — use a ${SECRET_POINTER_PREFIX}<key> pointer`,
          );
        }
      }
      if (hasSensitivePathSegment(currentPath) && node.trim().length > 0) {
        throw new Error(
          `Sensitive config field "${currentPath}" must hold a ${SECRET_POINTER_PREFIX}<key> pointer, not a raw value`,
        );
      }
      return;
    }
    if (typeof node === 'number') {
      if (hasSensitivePathSegment(currentPath)) {
        throw new Error(
          `Sensitive config field "${currentPath}" must hold a ${SECRET_POINTER_PREFIX}<key> pointer, not a raw numeric value`,
        );
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) visit(`${currentPath}[${i}]`, node[i], depth + 1);
      return;
    }
    if (node && typeof node === 'object') {
      if (typeof (node as { toJSON?: unknown }).toJSON === 'function') {
        throw new Error(
          `Custom toJSON() object refused in replicated config "${currentPath}" — replicated values must be plain JSON data`,
        );
      }
      const record = node as Record<string, unknown>;
      for (const k of Object.getOwnPropertyNames(record)) {
        const trimmedKey = k.trim();
        if (PROTOTYPE_SECRET_KEYS.has(trimmedKey.toLowerCase())) {
          throw new Error(
            `Prototype pollution key "${k}" refused in replicated config "${currentPath}"`,
          );
        }
        if (MACHINE_LOCAL_KEY_PATTERN.test(trimmedKey)) {
          throw new Error(
            `Machine-specific key "${k}" refused inside replicated config "${currentPath}"`,
          );
        }
        for (const pattern of RAW_SECRET_PATTERNS) {
          if (pattern.test(k)) {
            throw new Error(
              `Raw credential literal refused in replicated config key "${currentPath}.${k}" — use a ${SECRET_POINTER_PREFIX}<key> pointer`,
            );
          }
        }
        visit(`${currentPath}.${k}`, record[k], depth + 1);
      }
    }
  };
  visit(path, value, 0);
}

export interface StrippedConfigItem {
  readonly path: string;
  readonly reason: string;
}

/**
 * Policy + privacy filter for outbound config replication:
 * strips machine-local paths, unclassified paths, and any entry carrying raw secrets/credentials
 * so private or local-only data NEVER replicates across peers.
 */
export function filterConfigForReplication(
  rawEntries: Readonly<Record<string, unknown>>,
): {
  readonly allowed: Readonly<Record<string, unknown>>;
  readonly stripped: readonly StrippedConfigItem[];
} {
  const allowed: Record<string, unknown> = {};
  const stripped: StrippedConfigItem[] = [];
  for (const [path, value] of Object.entries(rawEntries)) {
    const cls = classifyConfigPath(path);
    if (!cls.replicate) {
      stripped.push({ path, reason: cls.reason });
      continue;
    }
    try {
      assertNoRawSecretInReplica(path, value);
      allowed[path] = value;
    } catch (err) {
      stripped.push({ path, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { allowed, stripped };
}

export interface ConfigReplicaEntry {
  readonly path: string;
  readonly revision: number;
  readonly origin: string;
  readonly deleted: boolean;
  readonly value?: unknown;
  readonly updatedAt: number; // display metadata ONLY — never used in merge ordering
}

export interface ConfigReplicaState {
  readonly entries: Readonly<Record<string, ConfigReplicaEntry>>;
}

export const ALLOWED_CONFIG_REPLICA_ENTRY_KEYS: ReadonlySet<string> = new Set([
  'path',
  'revision',
  'origin',
  'deleted',
  'value',
  'updatedAt',
]);

export const ALLOWED_CONFIG_REPLICA_STATE_KEYS: ReadonlySet<string> = new Set(['entries']);

export const ALLOWED_HELD_CONFIG_EDIT_KEYS: ReadonlySet<string> = new Set([
  'path',
  'deleted',
  'value',
  'queuedAt',
]);

const ALLOWED_SEALED_CONFIG_SECRET_BUNDLE_KEYS: ReadonlySet<string> = new Set([
  'secretKey',
  'revision',
  'origin',
  'sealedByMember',
]);

const ALLOWED_SEALED_CONFIG_SECRET_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'secretKey',
  'value',
  'revision',
  'origin',
]);

const ALLOWED_CONFIG_SNAPSHOT_CHUNK_KEYS: ReadonlySet<string> = new Set([
  'transferId',
  'senderId',
  'epoch',
  'index',
  'totalChunks',
  'sha256',
  'dataBase64',
]);

/**
 * Pure revision-ordered per-path CRDT merge:
 * 1. Strictly higher `revision` wins.
 * 2. At equal `revision`, deletion (`deleted: true`) ALWAYS beats a write.
 * 3. At equal `(revision, deleted)`, lexicographic `origin` tiebreaks deterministically.
 * Wall-clock `updatedAt` is NEVER consulted for conflict resolution.
 */
export function mergeConfigEntry(a: ConfigReplicaEntry, b: ConfigReplicaEntry): ConfigReplicaEntry {
  assertValidConfigReplicaEntry(a.path, a);
  assertValidConfigReplicaEntry(b.path, b);
  if (a.path !== b.path) {
    throw new Error(`Cannot merge distinct config paths "${a.path}" vs "${b.path}"`);
  }
  if (a.revision !== b.revision) return a.revision > b.revision ? a : b;
  if (a.deleted !== b.deleted) return a.deleted ? a : b;
  if (a.origin !== b.origin) return a.origin > b.origin ? a : b;
  const aHasValue = a.value !== undefined;
  const bHasValue = b.value !== undefined;
  if (aHasValue !== bHasValue) return aHasValue ? a : b;
  if (aHasValue) {
    const aVal = canonicalJson(a.value);
    const bVal = canonicalJson(b.value);
    if (aVal !== bVal) return aVal > bVal ? a : b;
  }
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  return a;
}

export function assertValidConfigReplicaEntry(
  path: string,
  entry: unknown,
): asserts entry is ConfigReplicaEntry {
  if (!isValidConfigPathSyntax(path)) {
    throw new Error(`Invalid config replica path for "${String(path)}"`);
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`Malformed config replica entry for "${path}"`);
  }
  const rec = entry as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(rec)) {
    if (!ALLOWED_CONFIG_REPLICA_ENTRY_KEYS.has(key)) {
      throw new Error(`Unexpected property "${key}" on config replica entry for "${path}"`);
    }
  }
  if (!isValidConfigPathSyntax(rec.path)) {
    throw new Error(`Invalid config replica path for "${path}"`);
  }
  if (rec.path !== path) {
    throw new Error(`Config replica entry path mismatch ("${rec.path}" !== "${path}")`);
  }
  if (typeof rec.revision !== 'number' || !Number.isSafeInteger(rec.revision) || rec.revision < 0) {
    throw new Error(`Invalid config replica revision for "${path}": ${String(rec.revision)}`);
  }
  if (!isValidConfigActorId(rec.origin)) {
    throw new Error(`Invalid config replica origin for "${path}"`);
  }
  if (typeof rec.deleted !== 'boolean') {
    throw new Error(`Invalid config replica deleted flag for "${path}"`);
  }
  if (typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt)) {
    throw new Error(`Invalid config replica updatedAt for "${path}"`);
  }
  if (rec.deleted && rec.value !== undefined) {
    throw new Error('Deleted config replica entry must not carry a value');
  }
  if (rec.value !== undefined) {
    assertNoRawSecretInReplica(rec.path, rec.value);
  }
}

export function normalizeConfigReplicaEntry(
  entry: ConfigReplicaEntry,
  expectedPath?: string,
): ConfigReplicaEntry {
  const path =
    expectedPath ??
    (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.path === 'string'
      ? entry.path
      : '');
  assertValidConfigReplicaEntry(path, entry);
  return {
    path: entry.path,
    revision: entry.revision,
    origin: entry.origin,
    deleted: entry.deleted,
    ...(entry.deleted ? {} : { value: entry.value }),
    updatedAt: entry.updatedAt,
  };
}

function assertValidConfigReplicaStateShape(
  state: unknown,
  label: string,
): asserts state is ConfigReplicaState {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error(`Malformed ${label} config replica payload`);
  }
  const rec = state as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(rec)) {
    if (!ALLOWED_CONFIG_REPLICA_STATE_KEYS.has(key)) {
      throw new Error(`Unexpected property "${key}" on ${label} config replica state`);
    }
  }
  if (!rec.entries || typeof rec.entries !== 'object' || Array.isArray(rec.entries)) {
    throw new Error(`Malformed ${label} config replica payload`);
  }
  for (const key of Object.getOwnPropertyNames(rec.entries)) {
    if (!isValidConfigPathSyntax(key)) {
      throw new Error(`Invalid ${label} config replica path "${key}"`);
    }
  }
}

export function mergeConfigReplica(local: ConfigReplicaState, remote: ConfigReplicaState): {
  readonly state: ConfigReplicaState;
  readonly changedPaths: readonly string[];
} {
  assertValidConfigReplicaStateShape(local, 'local');
  assertValidConfigReplicaStateShape(remote, 'remote');
  const merged: Record<string, ConfigReplicaEntry> = {};
  for (const [path, existingRaw] of Object.entries(local.entries)) {
    merged[path] = normalizeConfigReplicaEntry(existingRaw, path);
  }
  const changed: string[] = [];
  for (const [path, incomingRaw] of Object.entries(remote.entries)) {
    const incoming = normalizeConfigReplicaEntry(incomingRaw, path);
    const classification = classifyConfigPath(path);
    if (!classification.replicate) continue;
    if (incoming.value !== undefined) assertNoRawSecretInReplica(path, incoming.value);
    const existing = Object.prototype.hasOwnProperty.call(merged, path) ? merged[path] : undefined;
    if (!existing) {
      merged[path] = incoming;
      changed.push(path);
      continue;
    }
    const winner = mergeConfigEntry(existing, incoming);
    if (winner !== existing) {
      merged[path] = winner;
      changed.push(path);
    }
  }
  return { state: { entries: merged }, changedPaths: changed };
}

export interface SealedConfigSecretPayload {
  readonly secretKey: string;
  readonly value: string;
  readonly revision: number;
  readonly origin: string;
}

export interface SealedConfigSecretBundle {
  readonly secretKey: string;
  readonly revision: number;
  readonly origin: string;
  readonly sealedByMember: Readonly<Record<string, WrappedKeyEnvelope>>;
}

export function sealReplicatedSecretForMembers(params: {
  readonly secretKey: string;
  readonly value: string;
  readonly revision: number;
  readonly origin: string;
  readonly members: ReadonlyArray<{ readonly nodeId: string; readonly agreementPublicPem: string }>;
}): SealedConfigSecretBundle {
  assertReplicableConfigSecretKey(params.secretKey);
  if (!Number.isSafeInteger(params.revision) || params.revision < 0) {
    throw new Error(`Invalid replicated secret revision: ${String(params.revision)}`);
  }
  if (!params.origin || typeof params.origin !== 'string') {
    throw new Error('Replicated secret origin cannot be empty');
  }
  const sealedByMember: Record<string, WrappedKeyEnvelope> = {};
  const payload = JSON.stringify({
    secretKey: params.secretKey,
    value: params.value,
    revision: params.revision,
    origin: params.origin,
  } satisfies SealedConfigSecretPayload);
  const sealAad = `${params.origin}:${params.secretKey}:${params.revision}`;
  for (const member of params.members) {
    sealedByMember[member.nodeId] = sealForMember(
      member.agreementPublicPem,
      payload,
      CONFIG_SECRET_SEAL_CONTEXT,
      sealAad,
    );
  }
  return {
    secretKey: params.secretKey,
    revision: params.revision,
    origin: params.origin,
    sealedByMember,
  };
}

export function openReplicatedSecretForMember(params: {
  readonly bundle: SealedConfigSecretBundle;
  readonly localNodeId: string;
  readonly localAgreementPrivatePem: string;
}): SealedConfigSecretPayload | null {
  if (
    !params.bundle ||
    typeof params.bundle !== 'object' ||
    Array.isArray(params.bundle) ||
    !params.bundle.sealedByMember ||
    typeof params.bundle.sealedByMember !== 'object' ||
    Array.isArray(params.bundle.sealedByMember)
  ) {
    throw new Error('Malformed sealed config secret bundle');
  }
  for (const key of Object.getOwnPropertyNames(params.bundle)) {
    if (!ALLOWED_SEALED_CONFIG_SECRET_BUNDLE_KEYS.has(key)) {
      throw new Error(`Unexpected property "${key}" on sealed config secret bundle`);
    }
  }
  if (!Object.prototype.hasOwnProperty.call(params.bundle.sealedByMember, params.localNodeId)) {
    return null;
  }
  const env = params.bundle.sealedByMember[params.localNodeId];
  if (!isWrappedKeyEnvelope(env)) {
    throw new Error('Malformed wrapped key envelope in sealed config secret bundle');
  }
  if (
    typeof params.bundle.secretKey !== 'string' ||
    typeof params.bundle.origin !== 'string' ||
    params.bundle.origin.length === 0 ||
    typeof params.bundle.revision !== 'number' ||
    !Number.isSafeInteger(params.bundle.revision) ||
    params.bundle.revision < 0
  ) {
    throw new Error('Malformed sealed config secret bundle metadata');
  }
  const sealAad = `${params.bundle.origin}:${params.bundle.secretKey}:${params.bundle.revision}`;
  const raw = openSealedEnvelope(
    params.localAgreementPrivatePem,
    env,
    CONFIG_SECRET_SEAL_CONTEXT,
    sealAad,
  ).toString('utf8');
  const parsedRaw = JSON.parse(raw) as unknown;
  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    throw new Error('Malformed sealed config secret payload');
  }
  for (const key of Object.getOwnPropertyNames(parsedRaw)) {
    if (!ALLOWED_SEALED_CONFIG_SECRET_PAYLOAD_KEYS.has(key)) {
      throw new Error(`Unexpected property "${key}" on sealed config secret payload`);
    }
  }
  const parsed = parsedRaw as Partial<SealedConfigSecretPayload>;
  if (
    typeof parsed.secretKey !== 'string' ||
    typeof parsed.value !== 'string' ||
    typeof parsed.revision !== 'number' ||
    !Number.isSafeInteger(parsed.revision) ||
    parsed.revision < 0 ||
    typeof parsed.origin !== 'string' ||
    parsed.origin.length === 0
  ) {
    throw new Error('Malformed sealed config secret payload');
  }
  assertReplicableConfigSecretKey(parsed.secretKey);
  if (parsed.secretKey !== params.bundle.secretKey) {
    throw new Error(`Sealed config secret key mismatch ("${parsed.secretKey}" !== "${params.bundle.secretKey}")`);
  }
  if (parsed.origin !== params.bundle.origin) {
    throw new Error(`Sealed config secret origin mismatch ("${parsed.origin}" !== "${params.bundle.origin}")`);
  }
  if (parsed.revision !== params.bundle.revision) {
    throw new Error(`Sealed config secret revision mismatch (${parsed.revision} !== ${params.bundle.revision})`);
  }
  return {
    secretKey: parsed.secretKey,
    value: parsed.value,
    revision: parsed.revision,
    origin: parsed.origin,
  };
}

/** Held queue for local config edits made before initial cluster sync completes. */
export interface HeldConfigEdit {
  readonly path: string;
  readonly deleted: boolean;
  readonly value?: unknown;
  readonly queuedAt: number;
}

export const SNAPSHOT_CHUNK_BYTES = 12 * 1024;
export const SNAPSHOT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const SNAPSHOT_MAX_SENDER_BYTES = 8 * 1024 * 1024;
export const SNAPSHOT_TRANSFER_TTL_MS = 30_000;
export const SNAPSHOT_MAX_CHUNKS = Math.ceil(SNAPSHOT_MAX_SENDER_BYTES / SNAPSHOT_CHUNK_BYTES) + 1;
export const SNAPSHOT_MAX_PENDING_TRANSFERS = 64;
export const SNAPSHOT_MAX_PENDING_PER_SENDER = 4;
export const SNAPSHOT_MAX_RETIRED_ENTRIES = 1024;
export const SNAPSHOT_MAX_RETIRED_PER_SENDER = 64;

const SNAPSHOT_MAX_BASE64_LENGTH = 4 * Math.ceil(SNAPSHOT_CHUNK_BYTES / 3);
const SNAPSHOT_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SNAPSHOT_SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface ConfigSnapshotChunk {
  readonly transferId: string;
  readonly senderId: string;
  readonly epoch: number;
  readonly index: number;
  readonly totalChunks: number;
  readonly sha256: string;
  readonly dataBase64: string;
}

/** Strict runtime validator for inbound `ConfigSnapshotChunk` wire payloads. */
export function isValidConfigSnapshotChunk(value: unknown): value is ConfigSnapshotChunk {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(c)) {
    if (!ALLOWED_CONFIG_SNAPSHOT_CHUNK_KEYS.has(key)) return false;
  }
  if (
    typeof c.transferId !== 'string' ||
    c.transferId.trim().length === 0 ||
    c.transferId !== c.transferId.trim() ||
    c.transferId.length > 128
  ) {
    return false;
  }
  if (!isValidConfigActorId(c.senderId)) return false;
  if (typeof c.epoch !== 'number' || !Number.isSafeInteger(c.epoch) || c.epoch < 1) return false;
  if (
    typeof c.totalChunks !== 'number' ||
    !Number.isSafeInteger(c.totalChunks) ||
    c.totalChunks < 1 ||
    c.totalChunks > SNAPSHOT_MAX_CHUNKS
  ) {
    return false;
  }
  if (
    typeof c.index !== 'number' ||
    !Number.isSafeInteger(c.index) ||
    c.index < 0 ||
    c.index >= c.totalChunks
  ) {
    return false;
  }
  if (typeof c.sha256 !== 'string' || !SNAPSHOT_SHA256_PATTERN.test(c.sha256)) return false;
  if (
    typeof c.dataBase64 !== 'string' ||
    c.dataBase64.length === 0 ||
    c.dataBase64.length > SNAPSHOT_MAX_BASE64_LENGTH ||
    !SNAPSHOT_BASE64_PATTERN.test(c.dataBase64)
  ) {
    return false;
  }
  return true;
}

export function encodeConfigSnapshotChunks(params: {
  readonly transferId: string;
  readonly senderId: string;
  readonly snapshot: ConfigReplicaState;
  readonly epoch?: number | undefined;
  readonly chunkBytes?: number | undefined;
}): ConfigSnapshotChunk[] {
  if (
    typeof params.transferId !== 'string' ||
    params.transferId.trim().length === 0 ||
    params.transferId !== params.transferId.trim() ||
    params.transferId.length > 128
  ) {
    throw new Error(`Invalid snapshot transferId: "${String(params.transferId)}"`);
  }
  if (!isValidConfigActorId(params.senderId)) {
    throw new Error(`Invalid snapshot senderId: "${String(params.senderId)}"`);
  }
  const epoch = params.epoch ?? 1;
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 1) {
    throw new Error(`Invalid snapshot epoch: ${String(epoch)}`);
  }
  if (
    params.chunkBytes !== undefined &&
    (typeof params.chunkBytes !== 'number' || !Number.isFinite(params.chunkBytes) || params.chunkBytes <= 0)
  ) {
    throw new Error(`Invalid snapshot chunkBytes: ${String(params.chunkBytes)}`);
  }
  // Fail-closed privacy & policy validation before encoding outbound snapshot
  assertValidConfigReplicaStateShape(params.snapshot, 'outbound');
  const normalizedEntries: Record<string, ConfigReplicaEntry> = {};
  for (const [path, entry] of Object.entries(params.snapshot.entries)) {
    const normalized = normalizeConfigReplicaEntry(entry, path);
    const cls = classifyConfigPath(path);
    if (!cls.replicate) throw new Error(cls.reason);
    if (normalized.value !== undefined) assertNoRawSecretInReplica(path, normalized.value);
    normalizedEntries[path] = normalized;
  }
  const raw = Buffer.from(JSON.stringify({ entries: normalizedEntries } satisfies ConfigReplicaState), 'utf8');
  if (raw.length > SNAPSHOT_MAX_SENDER_BYTES) {
    throw new Error(`Config snapshot exceeds per-sender limit (${SNAPSHOT_MAX_SENDER_BYTES} bytes)`);
  }
  const chunkSize = Math.max(
    256,
    Math.min(SNAPSHOT_CHUNK_BYTES, Math.floor(params.chunkBytes ?? SNAPSHOT_CHUNK_BYTES)),
  );
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const totalChunks = Math.max(1, Math.ceil(raw.length / chunkSize));
  if (totalChunks > SNAPSHOT_MAX_CHUNKS) {
    throw new Error(`Config snapshot exceeds maximum chunk count (${SNAPSHOT_MAX_CHUNKS})`);
  }
  const chunks: ConfigSnapshotChunk[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    const slice = raw.subarray(i * chunkSize, (i + 1) * chunkSize);
    chunks.push({
      transferId: params.transferId,
      senderId: params.senderId,
      epoch,
      index: i,
      totalChunks,
      sha256,
      dataBase64: slice.toString('base64'),
    });
  }
  return chunks;
}

interface PendingTransfer {
  readonly transferId: string;
  readonly senderId: string;
  readonly epoch: number;
  readonly totalChunks: number;
  readonly sha256: string;
  /** When the last piece of it arrived. */
  heardAt: number;
  readonly chunks: Map<number, Buffer>;
  bytesBuffered: number;
}

export type SnapshotReceiveResult =
  | { readonly status: 'pending'; readonly received: number; readonly total: number }
  | {
      readonly status: 'complete';
      readonly snapshot: ConfigReplicaState;
      readonly epoch: number;
      readonly commit?: (() => void) | undefined;
      readonly abort?: (() => void) | undefined;
    }
  | { readonly status: 'rejected'; readonly reason: string };

/**
 * Bounded reassembler for chunked config snapshot transfers:
 * - Enforces 32 MiB total & 8 MiB per-sender byte ceilings, 30s TTL.
 * - Enforces monotonic anti-downgrade epoch checks (`chunk.epoch >= minAcceptedEpoch`).
 * - Verifies SHA-256 checksum and fail-closed privacy/policy compliance before completing.
 * - Retires completed or inconsistent transfer IDs so replay/conflicting chunks are rejected.
 */
interface RetiredTransferEntry {
  readonly senderId: string;
  readonly retiredAt: number;
}

export class ConfigSnapshotTransfers {
  private readonly pending = new Map<string, PendingTransfer>();
  private readonly retired = new Map<string, RetiredTransferEntry>(); // JSON.stringify([senderId, transferId]) -> { senderId, retiredAt }
  private totalBytesBuffered = 0;
  private minAcceptedEpoch = 0;

  constructor(private readonly nowFn: () => number = () => Date.now(), initialEpoch = 0) {
    if (
      typeof initialEpoch === 'number' &&
      Number.isFinite(initialEpoch) &&
      initialEpoch >= 0 &&
      Number.isSafeInteger(Math.floor(initialEpoch))
    ) {
      this.minAcceptedEpoch = Math.floor(initialEpoch);
    } else {
      this.minAcceptedEpoch = 0;
    }
  }

  getMinAcceptedEpoch(): number {
    return this.minAcceptedEpoch;
  }

  private transferKey(senderId: string, transferId: string): string {
    return JSON.stringify([senderId, transferId]);
  }

  private pruneExpired(now: number): void {
    for (const [key, t] of this.pending.entries()) {
      if (now - t.heardAt > SNAPSHOT_TRANSFER_TTL_MS || now < t.heardAt) {
        this.totalBytesBuffered -= t.bytesBuffered;
        this.pending.delete(key);
        this.recordRetired(key, t.senderId, now);
      }
    }
    for (const [key, entry] of this.retired.entries()) {
      if (now - entry.retiredAt > SNAPSHOT_TRANSFER_TTL_MS * 4 || now < entry.retiredAt) {
        this.retired.delete(key);
      }
    }
  }

  private recordRetired(key: string, senderId: string, now: number): void {
    if (this.retired.has(key)) {
      this.retired.delete(key);
      this.retired.set(key, { senderId, retiredAt: now });
      return;
    }
    let senderCount = 0;
    let oldestForSender: string | undefined;
    for (const [existingKey, existing] of this.retired.entries()) {
      if (existing.senderId === senderId) {
        if (oldestForSender === undefined) oldestForSender = existingKey;
        senderCount += 1;
      }
    }
    if (senderCount >= SNAPSHOT_MAX_RETIRED_PER_SENDER && oldestForSender !== undefined) {
      this.retired.delete(oldestForSender);
    }
    while (this.retired.size >= SNAPSHOT_MAX_RETIRED_ENTRIES) {
      const oldest = this.retired.keys().next().value;
      if (oldest === undefined) break;
      this.retired.delete(oldest);
    }
    this.retired.set(key, { senderId, retiredAt: now });
  }

  private senderBytes(senderId: string): number {
    let sum = 0;
    for (const t of this.pending.values()) {
      if (t.senderId === senderId) sum += t.bytesBuffered;
    }
    return sum;
  }

  private senderPendingCount(senderId: string): number {
    let count = 0;
    for (const t of this.pending.values()) {
      if (t.senderId === senderId) count += 1;
    }
    return count;
  }

  private retire(key: string, senderId: string, now: number): void {
    const existing = this.pending.get(key);
    if (existing) {
      this.totalBytesBuffered -= existing.bytesBuffered;
      this.pending.delete(key);
    }
    this.recordRetired(key, senderId, now);
  }

  receiveChunk(
    chunk: ConfigSnapshotChunk,
    options?: { readonly deferCommit?: boolean | undefined },
  ): SnapshotReceiveResult {
    const now = this.nowFn();
    this.pruneExpired(now);
    if (
      !chunk ||
      typeof chunk !== 'object' ||
      Array.isArray(chunk)
    ) {
      return { status: 'rejected', reason: 'Malformed snapshot chunk senderId or transferId' };
    }
    for (const key of Object.getOwnPropertyNames(chunk)) {
      if (!ALLOWED_CONFIG_SNAPSHOT_CHUNK_KEYS.has(key)) {
        return { status: 'rejected', reason: `Unexpected property "${key}" on snapshot chunk` };
      }
    }
    if (
      !isValidConfigActorId(chunk.senderId) ||
      typeof chunk.transferId !== 'string' ||
      chunk.transferId.trim().length === 0 ||
      chunk.transferId !== chunk.transferId.trim() ||
      chunk.transferId.length > 128
    ) {
      return { status: 'rejected', reason: 'Malformed snapshot chunk senderId or transferId' };
    }
    const key = this.transferKey(chunk.senderId, chunk.transferId);

    if (this.retired.has(key)) {
      return { status: 'rejected', reason: `Snapshot transfer "${chunk.transferId}" already retired` };
    }
    if (typeof chunk.epoch !== 'number' || !Number.isSafeInteger(chunk.epoch) || chunk.epoch < 1) {
      this.retire(key, chunk.senderId, now);
      return { status: 'rejected', reason: `Invalid snapshot epoch ${String(chunk.epoch)}` };
    }
    if (chunk.epoch < this.minAcceptedEpoch) {
      this.retire(key, chunk.senderId, now);
      return {
        status: 'rejected',
        reason: `Snapshot epoch downgrade rejected (incoming ${chunk.epoch} < accepted ${this.minAcceptedEpoch})`,
      };
    }
    if (
      typeof chunk.totalChunks !== 'number' ||
      !Number.isSafeInteger(chunk.totalChunks) ||
      chunk.totalChunks < 1 ||
      chunk.totalChunks > SNAPSHOT_MAX_CHUNKS ||
      typeof chunk.index !== 'number' ||
      !Number.isSafeInteger(chunk.index) ||
      chunk.index < 0 ||
      chunk.index >= chunk.totalChunks
    ) {
      this.retire(key, chunk.senderId, now);
      return { status: 'rejected', reason: 'Invalid snapshot chunk index or totalChunks' };
    }
    if (typeof chunk.sha256 !== 'string' || !SNAPSHOT_SHA256_PATTERN.test(chunk.sha256)) {
      this.retire(key, chunk.senderId, now);
      return { status: 'rejected', reason: 'Invalid snapshot chunk SHA-256 digest' };
    }
    if (
      typeof chunk.dataBase64 !== 'string' ||
      chunk.dataBase64.length === 0 ||
      chunk.dataBase64.length > SNAPSHOT_MAX_BASE64_LENGTH ||
      !SNAPSHOT_BASE64_PATTERN.test(chunk.dataBase64)
    ) {
      this.retire(key, chunk.senderId, now);
      return { status: 'rejected', reason: 'Invalid or empty snapshot chunk base64 payload' };
    }

    const decoded = Buffer.from(chunk.dataBase64, 'base64');
    if (decoded.length === 0) {
      this.retire(key, chunk.senderId, now);
      return { status: 'rejected', reason: 'Empty snapshot chunk rejected' };
    }
    if (decoded.length > SNAPSHOT_CHUNK_BYTES) {
      this.retire(key, chunk.senderId, now);
      return { status: 'rejected', reason: `Chunk exceeds ${SNAPSHOT_CHUNK_BYTES} bytes` };
    }

    let state = this.pending.get(key);
    if (!state) {
      if (this.pending.size >= SNAPSHOT_MAX_PENDING_TRANSFERS) {
        return { status: 'rejected', reason: 'Too many concurrent pending snapshot transfers' };
      }
      if (this.senderPendingCount(chunk.senderId) >= SNAPSHOT_MAX_PENDING_PER_SENDER) {
        return { status: 'rejected', reason: 'Per-sender concurrent snapshot transfer limit exceeded' };
      }
      state = {
        transferId: chunk.transferId,
        senderId: chunk.senderId,
        epoch: chunk.epoch,
        totalChunks: chunk.totalChunks,
        sha256: chunk.sha256,
        heardAt: now,
        chunks: new Map(),
        bytesBuffered: 0,
      };
      this.pending.set(key, state);
    } else if (state.totalChunks !== chunk.totalChunks || state.sha256 !== chunk.sha256 || state.epoch !== chunk.epoch) {
      this.retire(key, chunk.senderId, now);
      return { status: 'rejected', reason: 'Inconsistent snapshot transfer metadata; transfer retired' };
    }
    state.heardAt = now;

    const prev = state.chunks.get(chunk.index);
    if (prev) {
      if (!prev.equals(decoded)) {
        this.retire(key, chunk.senderId, now);
        return { status: 'rejected', reason: 'Conflicting duplicate snapshot chunk; transfer retired' };
      }
      if (state.chunks.size < state.totalChunks) {
        return { status: 'pending', received: state.chunks.size, total: state.totalChunks };
      }
      // All chunks are already buffered (e.g. a previous `deferCommit: true` call completed
      // reassembly but persistence threw before `commit()` and the sender retransmitted).
      // Fall through to reassemble, validate, and re-return `{ status: 'complete', ... }`.
    } else {
      if (this.senderBytes(chunk.senderId) + decoded.length > SNAPSHOT_MAX_SENDER_BYTES) {
        this.retire(key, chunk.senderId, now);
        return { status: 'rejected', reason: 'Per-sender snapshot buffer limit exceeded' };
      }
      if (this.totalBytesBuffered + decoded.length > SNAPSHOT_MAX_TOTAL_BYTES) {
        this.retire(key, chunk.senderId, now);
        return { status: 'rejected', reason: 'Total snapshot buffer limit exceeded' };
      }

      state.chunks.set(chunk.index, decoded);
      state.bytesBuffered += decoded.length;
      this.totalBytesBuffered += decoded.length;

      if (state.chunks.size < state.totalChunks) {
        return { status: 'pending', received: state.chunks.size, total: state.totalChunks };
      }
    }

    // Reassemble in exact order and verify SHA-256
    const ordered: Buffer[] = [];
    for (let i = 0; i < state.totalChunks; i += 1) {
      ordered.push(state.chunks.get(i)!);
    }
    const full = Buffer.concat(ordered);

    const actualHash = createHash('sha256').update(full).digest('hex');
    if (actualHash !== state.sha256) {
      this.retire(key, chunk.senderId, now);
      return { status: 'rejected', reason: 'Snapshot SHA-256 checksum mismatch' };
    }
    try {
      const parsed = JSON.parse(full.toString('utf8')) as unknown;
      assertValidConfigReplicaStateShape(parsed, 'snapshot');
      // Enforce fail-closed path, entry integrity & privacy rules on reassembled snapshot
      const normalizedEntries: Record<string, ConfigReplicaEntry> = {};
      for (const [path, entry] of Object.entries(parsed.entries)) {
        const normalized = normalizeConfigReplicaEntry(entry, path);
        const cls = classifyConfigPath(path);
        if (!cls.replicate) {
          this.retire(key, chunk.senderId, now);
          return { status: 'rejected', reason: `Snapshot contains disallowed config path "${path}": ${cls.reason}` };
        }
        if (normalized.value !== undefined) {
          assertNoRawSecretInReplica(path, normalized.value);
        }
        normalizedEntries[path] = normalized;
      }
      let finalized = false;
      const commitTransfer = (): void => {
        if (finalized) return;
        finalized = true;
        this.retire(key, chunk.senderId, this.nowFn());
        if (state.epoch > this.minAcceptedEpoch) {
          this.minAcceptedEpoch = state.epoch;
        }
      };
      const abortTransfer = (): void => {
        if (finalized) return;
        finalized = true;
        const existing = this.pending.get(key);
        if (existing === state) {
          this.totalBytesBuffered = Math.max(0, this.totalBytesBuffered - existing.bytesBuffered);
          this.pending.delete(key);
        }
      };
      if (options?.deferCommit) {
        return {
          status: 'complete',
          snapshot: { entries: normalizedEntries },
          epoch: state.epoch,
          commit: commitTransfer,
          abort: abortTransfer,
        };
      }
      commitTransfer();
      return { status: 'complete', snapshot: { entries: normalizedEntries }, epoch: state.epoch };
    } catch (err) {
      this.retire(key, chunk.senderId, now);
      return {
        status: 'rejected',
        reason: err instanceof Error ? err.message : 'Failed to parse reassembled config snapshot JSON',
      };
    }
  }

  pendingCount(): number {
    this.pruneExpired(this.nowFn());
    return this.pending.size;
  }

  bufferedBytes(): number {
    this.pruneExpired(this.nowFn());
    return this.totalBytesBuffered;
  }

  retiredCount(): number {
    this.pruneExpired(this.nowFn());
    return this.retired.size;
  }
}
