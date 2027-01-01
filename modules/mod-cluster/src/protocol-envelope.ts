import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  decryptGroupPayload,
  deriveEpochSubkey,
  encryptGroupPayload,
  isValidSymmetricGroupKey,
  secretsMatch,
  type EncryptedGroupPayload,
} from './group-crypto.ts';

/**
 * Authenticated & AEAD-Encrypted Cluster Protocol Envelope, Dual-Generation Keyring
 * with Grace Window, and Bounded Replay Protection.
 *
 * SECURITY PROPERTIES:
 * - Confidentiality: wire payloads are AES-256-GCM encrypted using HKDF-SHA-256 epoch `'aead'` subkeys
 *   with header-bound AAD (`v, groupId, gen, senderId, seq, sentAt, kind, nonce`). Plaintext never hits the wire.
 * - Integrity: outer HMAC-SHA-256 (`mac`) using HKDF-SHA-256 epoch `'mac'` subkey over canonical header + ciphertext.
 * - Replay & skew protection: rejects frames outside `MAX_DATAGRAM_SKEW_MS` (5 minutes) by the time of the group, which no
 *   clock that is set changes (`group-clock.ts`), and rejects replayed `(senderId, nonce)` / `(senderId, seq)` pairs via a
 *   bounded replay cache populated ONLY after auth succeeds. A machine that remembers nothing of a sender, such as after a
 *   restart, rejects all that this one had sent before the two were linked: the signed handshake says up to which `seq`.
 * - Dual-generation cutover with grace window: signs with `currentGen`; accepts `currentGen - 1` ONLY while
 *   unrevoked and within `graceWindowMs`. Evicting a member sets `revokePrevious: true`, immediately closing
 *   prior generations so the evicted peer cannot inject traffic.
 */

export const MAX_ENVELOPE_BYTES = 32 * 1024;
export const MAX_ENVELOPE_NONCE_LENGTH = 128;
export const MAX_ENVELOPE_KIND_LENGTH = 128;
export const MAX_CANONICAL_JSON_DEPTH = 32;
export const MAX_DATAGRAM_SKEW_MS = 5 * 60_000;
export const MAX_KEY_GENERATIONS = 16;
export const DEFAULT_KEY_ROTATION_GRACE_MS = 60_000;
export const MAX_REPLAY_WINDOW_ENTRIES = 4096;
export const MAX_REPLAY_SENDERS = 1024;

const ENVELOPE_PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function isValidEnvelopeSenderId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 256 &&
    value === trimmed &&
    trimmed !== '*' &&
    !trimmed.includes('@') &&
    !ENVELOPE_PROTOTYPE_KEYS.has(trimmed) &&
    !ENVELOPE_PROTOTYPE_KEYS.has(trimmed.toLowerCase())
  );
}

const ALLOWED_WIRE_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'v',
  'groupId',
  'gen',
  'senderId',
  'seq',
  'sentAt',
  'kind',
  'nonce',
  'encryptedPayload',
  'mac',
]);

const ALLOWED_ENCRYPTED_GROUP_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'v',
  'ivBase64Url',
  'tagBase64Url',
  'ciphertextBase64Url',
]);

export interface ClusterEnvelopeHeader {
  readonly v: 1;
  readonly groupId: string;
  readonly gen: number;
  readonly senderId: string;
  readonly seq: number;
  readonly sentAt: number;
  readonly kind: string;
  readonly nonce: string;
}

/** Wire-encoded envelope: ciphertext only, zero plaintext payload on the wire. */
export interface WireClusterEnvelope extends ClusterEnvelopeHeader {
  readonly encryptedPayload: EncryptedGroupPayload;
  readonly mac: string;
}

/** Verified & decrypted envelope returned to cluster handlers. */
export interface ClusterEnvelope<T = unknown> extends WireClusterEnvelope {
  readonly payload: T;
}

function isOmittedJsonValue(value: unknown): boolean {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function serializeCanonicalJson(value: unknown, key: string, seen: Set<object>, depth: number): string | undefined {
  if (depth > MAX_CANONICAL_JSON_DEPTH) {
    throw new RangeError(`Canonical JSON exceeds maximum nesting depth (${MAX_CANONICAL_JSON_DEPTH})`);
  }
  let resolved: unknown = value;
  if (
    resolved !== null &&
    typeof resolved === 'object' &&
    typeof (resolved as { toJSON?: unknown }).toJSON === 'function'
  ) {
    resolved = (resolved as { toJSON(k: string): unknown }).toJSON(key);
  }
  if (isOmittedJsonValue(resolved)) {
    return undefined;
  }
  if (resolved === null || typeof resolved !== 'object') {
    return JSON.stringify(resolved);
  }
  if (seen.has(resolved)) {
    throw new TypeError('Converting circular structure to JSON');
  }
  seen.add(resolved);
  try {
    if (Array.isArray(resolved)) {
      const items = Array.from(resolved, (item, idx) => {
        const encoded = serializeCanonicalJson(item, String(idx), seen, depth + 1);
        return encoded === undefined ? 'null' : encoded;
      });
      return `[${items.join(',')}]`;
    }
    if (resolved instanceof Number || resolved instanceof String || resolved instanceof Boolean) {
      return JSON.stringify(resolved);
    }
    const rec = resolved as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    const parts: string[] = [];
    for (const k of keys) {
      const encoded = serializeCanonicalJson(rec[k], k, seen, depth + 1);
      if (encoded !== undefined) {
        parts.push(`${JSON.stringify(k)}:${encoded}`);
      }
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(resolved);
  }
}

export function canonicalJson(value: unknown): string {
  return serializeCanonicalJson(value, '', new Set<object>(), 0) ?? 'null';
}

function headerAad(header: ClusterEnvelopeHeader): string {
  return canonicalJson({
    v: header.v,
    groupId: header.groupId,
    gen: Math.trunc(header.gen),
    senderId: header.senderId,
    seq: Math.trunc(header.seq),
    sentAt: Math.trunc(header.sentAt),
    kind: header.kind,
    nonce: header.nonce,
  });
}

function envelopeSigningInput(env: Omit<WireClusterEnvelope, 'mac'>): string {
  return canonicalJson({
    v: env.v,
    groupId: env.groupId,
    gen: Math.trunc(env.gen),
    senderId: env.senderId,
    seq: Math.trunc(env.seq),
    sentAt: Math.trunc(env.sentAt),
    kind: env.kind,
    nonce: env.nonce,
    encryptedPayload: env.encryptedPayload,
  });
}

export function computeEnvelopeMac(
  keyBase64Url: string,
  env: Omit<WireClusterEnvelope, 'mac'>,
): string {
  const macSubkey = deriveEpochSubkey(keyBase64Url, env.groupId, env.gen, 'mac');
  return createHmac('sha256', macSubkey).update(envelopeSigningInput(env)).digest('base64url');
}

export interface KeyEpochEntry {
  readonly gen: number;
  readonly keyBase64Url: string;
  readonly createdAt: number;
  readonly rotatedOutAt?: number | undefined;
  readonly revoked?: boolean | undefined;
}

export const movedKeyEpoch = (entry: KeyEpochEntry, by: number): KeyEpochEntry => ({
  ...entry, createdAt: entry.createdAt + by, ...(entry.rotatedOutAt === undefined ? {} : { rotatedOutAt: entry.rotatedOutAt + by }),
});

export const SEQ_PERSIST_BLOCK = 10_000;

export interface ClusterKeyringOptions {
  readonly graceWindowMs?: number | undefined;
  readonly maxReplayEntries?: number | undefined;
  readonly maxReplaySenders?: number | undefined;
  readonly initialMinSeq?: number | undefined;
  readonly onSeqFloorAdvance?: ((newFloor: number) => void) | undefined;
}

export interface VerifyEnvelopeOptions {
  readonly expectedSenderId?: string | undefined;
}

interface SenderReplayState {
  readonly gen: number;
  highWaterSeq: number;
  lastSeenAt: number;
  readonly windowSeenSeqs: Set<number>;
  readonly seenNonces: Map<string, number>; // nonce -> local nowMs when verified
}

/**
 * Dual-generation encrypted cluster keyring with grace-window cutover,
 * immediate revocation on eviction, and bounded per-(sender, gen) sliding-window replay protection.
 */
export class ClusterKeyring {
  private readonly keys = new Map<number, KeyEpochEntry>();
  private currentGen = 0;
  private nextSeq: number | null = null;
  private persistedSeqFloor = 0;
  private readonly onSeqFloorAdvance: ((newFloor: number) => void) | undefined;
  private readonly graceWindowMs: number;
  private readonly maxReplayEntries: number;
  private readonly maxReplaySenders: number;
  private readonly senderReplay = new Map<string, SenderReplayState>(); // `${senderId}:${gen}` -> sliding window state
  /** Up to which number a machine had numbered its envelopes when it was linked and nothing was known here of those before. */
  private readonly sentBefore = new Map<string, number>();

  constructor(initial?: readonly KeyEpochEntry[], options?: ClusterKeyringOptions) {
    const rawGrace = options?.graceWindowMs;
    this.graceWindowMs =
      typeof rawGrace === 'number' && Number.isFinite(rawGrace)
        ? Math.max(0, rawGrace)
        : DEFAULT_KEY_ROTATION_GRACE_MS;
    const rawMaxReplay = options?.maxReplayEntries;
    this.maxReplayEntries =
      typeof rawMaxReplay === 'number' && Number.isFinite(rawMaxReplay)
        ? Math.max(64, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(rawMaxReplay)))
        : MAX_REPLAY_WINDOW_ENTRIES;
    const rawMaxSenders = options?.maxReplaySenders;
    this.maxReplaySenders =
      typeof rawMaxSenders === 'number' && Number.isFinite(rawMaxSenders)
        ? Math.max(16, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(rawMaxSenders)))
        : MAX_REPLAY_SENDERS;
    const rawMinSeq = options?.initialMinSeq;
    this.persistedSeqFloor =
      typeof rawMinSeq === 'number' && Number.isFinite(rawMinSeq) && rawMinSeq > 0
        ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(rawMinSeq))
        : 0;
    this.onSeqFloorAdvance = options?.onSeqFloorAdvance;
    if (initial && initial.length > 0) {
      this.bootstrapPersistedEpochs(initial);
    }
  }

  /**
   * Explicit bootstrap loader invoked ONLY during startup reconstruction from persisted vault epochs.
   * Never exposed as a runtime delta path, and preserves any persisted revocation / rotation timestamps.
   */
  private bootstrapPersistedEpochs(initial: readonly KeyEpochEntry[]): void {
    const sorted = [...initial].sort((a, b) => a.gen - b.gen);
    for (const entry of sorted) {
      if (!Number.isSafeInteger(entry.gen) || entry.gen < 1) {
        throw new Error(`Invalid key generation: ${entry.gen}`);
      }
      if (!isValidSymmetricGroupKey(entry.keyBase64Url)) {
        throw new Error(`Invalid key material for generation ${entry.gen} (expected 32-byte base64url key)`);
      }
      if (typeof entry.createdAt !== 'number' || !Number.isFinite(entry.createdAt)) {
        throw new Error(`Invalid createdAt timestamp for generation ${entry.gen}`);
      }
      if (entry.rotatedOutAt !== undefined && (typeof entry.rotatedOutAt !== 'number' || !Number.isFinite(entry.rotatedOutAt))) {
        throw new Error(`Invalid rotatedOutAt timestamp for generation ${entry.gen}`);
      }
      const existing = this.keys.get(entry.gen);
      const revoked = Boolean(existing?.revoked || entry.revoked);
      const rotatedOutAt = existing?.rotatedOutAt ?? entry.rotatedOutAt;
      this.keys.set(entry.gen, {
        gen: entry.gen,
        keyBase64Url: existing?.revoked ? existing.keyBase64Url : entry.keyBase64Url,
        createdAt: existing ? Math.min(existing.createdAt, entry.createdAt) : entry.createdAt,
        ...(rotatedOutAt !== undefined ? { rotatedOutAt } : {}),
        ...(revoked ? { revoked: true } : {}),
      });
      if (entry.gen > this.currentGen) {
        this.currentGen = entry.gen;
      }
    }
    // Backfill missing `rotatedOutAt` on superseded generations (`gen < currentGen`) using the
    // superseding epoch's `createdAt` so grace windows can never remain open indefinitely after restore.
    const sortedGens = [...this.keys.keys()].sort((a, b) => a - b);
    for (let i = 0; i < sortedGens.length - 1; i += 1) {
      const gen = sortedGens[i]!;
      const nextGen = sortedGens[i + 1]!;
      const cur = this.keys.get(gen)!;
      const next = this.keys.get(nextGen)!;
      if (cur.rotatedOutAt === undefined) {
        this.keys.set(gen, {
          ...cur,
          rotatedOutAt: next.createdAt,
        });
      }
    }
    this.pruneOldGenerations();
  }

  private pruneOldGenerations(): void {
    if (this.keys.size > MAX_KEY_GENERATIONS) {
      const sorted = [...this.keys.keys()].sort((a, b) => a - b);
      while (sorted.length > MAX_KEY_GENERATIONS) {
        const drop = sorted.shift()!;
        this.keys.delete(drop);
      }
    }
  }

  installKey(
    gen: number,
    keyBase64Url: string,
    createdAt = Date.now(),
    options?: {
      readonly revokePrevious?: boolean | undefined;
      readonly rotatedOutAt?: number | undefined;
      readonly revoked?: boolean | undefined;
    },
  ): void {
    if (!Number.isSafeInteger(gen) || gen < 1) throw new Error(`Invalid key generation: ${gen}`);
    if (!isValidSymmetricGroupKey(keyBase64Url)) {
      throw new Error(`Invalid key material for generation ${gen} (expected 32-byte base64url key)`);
    }
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
      throw new Error(`Invalid createdAt timestamp for generation ${gen}`);
    }
    if (options?.rotatedOutAt !== undefined && (typeof options.rotatedOutAt !== 'number' || !Number.isFinite(options.rotatedOutAt))) {
      throw new Error(`Invalid rotatedOutAt timestamp for generation ${gen}`);
    }
    const existing = this.keys.get(gen);
    if (existing?.revoked) {
      throw new Error(`Cannot overwrite revoked key generation ${gen}`);
    }
    if (gen <= this.currentGen) {
      throw new Error(
        `Cannot install key generation ${gen} <= current generation ${this.currentGen}`,
      );
    }
    for (const [oldGen, oldEntry] of this.keys.entries()) {
      if (oldGen < gen) {
        this.keys.set(oldGen, {
          ...oldEntry,
          rotatedOutAt: oldEntry.rotatedOutAt ?? createdAt,
          ...(options?.revokePrevious || oldEntry.revoked ? { revoked: true } : {}),
        });
      }
    }
    this.currentGen = gen;
    this.keys.set(gen, {
      gen,
      keyBase64Url,
      createdAt,
      ...(options?.rotatedOutAt !== undefined ? { rotatedOutAt: options.rotatedOutAt } : {}),
      ...(options?.revoked !== undefined ? { revoked: options.revoked } : {}),
    });
    this.pruneOldGenerations();
  }

  /**
   * Replace the active `currentGen` symmetric key when a concurrent same-generation `key-epoch:<currentGen>`
   * wins CRDT authority merge over the local unrevoked key. Never resurrects a revoked generation or downgrades `currentGen`.
   */
  replaceCurrentGeneration(
    gen: number,
    keyBase64Url: string,
    createdAt = Date.now(),
    options?: { readonly revokePrevious?: boolean | undefined },
  ): void {
    if (!Number.isSafeInteger(gen) || gen < 1 || gen !== this.currentGen) {
      throw new Error(`Can only replace current key generation ${this.currentGen} (got ${gen})`);
    }
    if (!isValidSymmetricGroupKey(keyBase64Url)) {
      throw new Error(`Invalid key material for generation ${gen} (expected 32-byte base64url key)`);
    }
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
      throw new Error(`Invalid createdAt timestamp for generation ${gen}`);
    }
    const existing = this.keys.get(gen);
    if (!existing || existing.revoked) {
      throw new Error(`Cannot replace missing or revoked key generation ${gen}`);
    }
    const keyChanged = !secretsMatch(existing.keyBase64Url, keyBase64Url);
    if (options?.revokePrevious) {
      for (const [oldGen, oldEntry] of this.keys.entries()) {
        if (oldGen < gen) {
          this.keys.set(oldGen, {
            ...oldEntry,
            rotatedOutAt: oldEntry.rotatedOutAt ?? createdAt,
            revoked: true,
          });
        }
      }
    }
    this.keys.set(gen, {
      gen,
      keyBase64Url,
      createdAt,
    });
    if (keyChanged) {
      const suffix = `:${gen}`;
      for (const key of [...this.senderReplay.keys()]) {
        if (key.endsWith(suffix)) {
          this.senderReplay.delete(key);
        }
      }
    }
  }

  /** Explicitly revoke a single key generation (e.g. when a `key-epoch` authority tombstone arrives). */
  revokeGeneration(gen: number): boolean {
    if (!Number.isSafeInteger(gen) || gen < 1) return false;
    const entry = this.keys.get(gen);
    if (!entry || entry.revoked) return false;
    this.keys.set(gen, { ...entry, revoked: true });
    return true;
  }

  /** Explicitly revoke all key generations strictly older than `minGen` (e.g. after member eviction). */
  revokeGenerationsBelow(minGen: number): boolean {
    let changed = false;
    for (const [gen, entry] of this.keys.entries()) {
      if (gen < minGen && !entry.revoked) {
        this.keys.set(gen, { ...entry, revoked: true });
        changed = true;
      }
    }
    return changed;
  }

  /** Explicitly revoke every key generation in the keyring without integer-overflow risk at MAX_SAFE_INTEGER. */
  revokeAllGenerations(): boolean {
    let changed = false;
    for (const [gen, entry] of this.keys.entries()) {
      if (!entry.revoked) {
        this.keys.set(gen, { ...entry, revoked: true });
        changed = true;
      }
    }
    return changed;
  }

  /** Return an isolated deep copy of this keyring (keys, sequence counter, and replay windows) for staged commits. */
  clone(): ClusterKeyring {
    const copy = new ClusterKeyring(undefined, {
      graceWindowMs: this.graceWindowMs,
      maxReplayEntries: this.maxReplayEntries,
      maxReplaySenders: this.maxReplaySenders,
      initialMinSeq: this.persistedSeqFloor,
      onSeqFloorAdvance: this.onSeqFloorAdvance,
    });
    for (const [gen, entry] of this.keys.entries()) {
      copy.keys.set(gen, { ...entry });
    }
    copy.currentGen = this.currentGen;
    copy.nextSeq = this.nextSeq;
    for (const [k, state] of this.senderReplay.entries()) {
      copy.senderReplay.set(k, {
        gen: state.gen,
        highWaterSeq: state.highWaterSeq,
        lastSeenAt: state.lastSeenAt,
        windowSeenSeqs: new Set(state.windowSeenSeqs),
        seenNonces: new Map(state.seenNonces),
      });
    }
    for (const [senderId, upTo] of this.sentBefore) copy.sentBefore.set(senderId, upTo);
    return copy;
  }

  /** The time of this machine has moved by so much. How long ago everything here was stays the same. */
  moveTimes(by: number): void {
    for (const [gen, entry] of this.keys) this.keys.set(gen, movedKeyEpoch(entry, by));
    for (const state of this.senderReplay.values()) {
      state.lastSeenAt += by;
      for (const [nonce, at] of state.seenNonces) state.seenNonces.set(nonce, at + by);
    }
  }

  /** The number of the last envelope this machine may have sent. All later ones have higher ones, also after a restart. */
  sentUpTo(): number {
    return this.nextSeq === null ? this.persistedSeqFloor : this.nextSeq - 1;
  }

  /**
   * That machine has just proved who it is, and says up to which number it has sent envelopes. Where nothing is remembered
   * of those any more, such as after a restart, they are taken for old ones from now on.
   */
  begunWith(senderId: string, upTo: number, nowMs: number): void {
    this.pruneReplayCache(nowMs);
    if ([...this.senderReplay.keys()].some((key) => key.startsWith(`${senderId}:`))) return;
    this.sentBefore.set(senderId, Math.max(upTo, this.sentBefore.get(senderId) ?? 0));
  }

  getPersistedSeqFloor(): number {
    return this.persistedSeqFloor;
  }

  getCurrentGeneration(): number {
    return this.currentGen;
  }

  getCurrentKey(): KeyEpochEntry | null {
    return this.keys.get(this.currentGen) ?? null;
  }

  listKeys(): KeyEpochEntry[] {
    return [...this.keys.values()].sort((a, b) => a.gen - b.gen);
  }

  /** Return all generations currently accepted for verification at `nowMs`. */
  acceptedGenerations(nowMs: number): number[] {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return [];
    const out: number[] = [];
    for (const candidate of [this.currentGen - 1, this.currentGen]) {
      if (candidate < 1) continue;
      const entry = this.keys.get(candidate);
      if (!entry || entry.revoked) continue;
      if (candidate === this.currentGen - 1) {
        if (entry.rotatedOutAt === undefined || nowMs - entry.rotatedOutAt > this.graceWindowMs) {
          continue;
        }
      }
      out.push(candidate);
    }
    return out;
  }

  private allocateSeq(nowMs: number): number {
    if (this.nextSeq === null) {
      if (this.persistedSeqFloor >= Number.MAX_SAFE_INTEGER) {
        throw new Error('Exhausted safe cluster envelope sequence space');
      }
      const clockSeed =
        Number.isFinite(nowMs) && nowMs > 0
          ? Math.max(1, Math.min(Math.floor(nowMs) * 1000, Number.MAX_SAFE_INTEGER - 1_000_000))
          : 1;
      const persistedStart = this.persistedSeqFloor > 0 ? this.persistedSeqFloor + 1 : 1;
      this.nextSeq = Math.max(clockSeed, persistedStart);
    }
    if (!Number.isSafeInteger(this.nextSeq) || this.nextSeq > Number.MAX_SAFE_INTEGER) {
      throw new Error('Exhausted safe cluster envelope sequence space');
    }
    const seq = this.nextSeq;
    this.nextSeq += 1;
    if (seq > this.persistedSeqFloor) {
      const nextFloor = Math.min(Number.MAX_SAFE_INTEGER, seq + SEQ_PERSIST_BLOCK);
      this.persistedSeqFloor = nextFloor;
      try {
        this.onSeqFloorAdvance?.(nextFloor);
      } catch {
        // Isolate non-fatal persistence errors from envelope sealing
      }
    }
    return seq;
  }

  seal<T>(params: {
    readonly groupId: string;
    readonly senderId: string;
    readonly kind: string;
    readonly payload: T;
    readonly nowMs: number;
    readonly seq?: number | undefined;
    readonly nonce?: string | undefined;
  }): WireClusterEnvelope {
    const active = this.getCurrentKey();
    if (!active || active.revoked) throw new Error('ClusterKeyring has no active symmetric group key');
    if (typeof params.nowMs !== 'number' || !Number.isFinite(params.nowMs)) {
      throw new Error(`Invalid cluster envelope timestamp: ${String(params.nowMs)}`);
    }
    const sentAt = Math.trunc(params.nowMs);
    if (!Number.isSafeInteger(sentAt)) {
      throw new Error(`Unsafe cluster envelope timestamp: ${String(params.nowMs)}`);
    }
    if (
      params.seq !== undefined &&
      (typeof params.seq !== 'number' || !Number.isSafeInteger(params.seq) || params.seq < 1)
    ) {
      throw new Error(`Invalid cluster envelope sequence number: ${String(params.seq)}`);
    }
    const seq = params.seq ?? this.allocateSeq(sentAt);
    const nonce = params.nonce ?? randomBytes(12).toString('base64url');
    const header: ClusterEnvelopeHeader = {
      v: 1,
      groupId: params.groupId,
      gen: active.gen,
      senderId: params.senderId,
      seq,
      sentAt,
      kind: params.kind,
      nonce,
    };
    const encryptedPayload = encryptGroupPayload({
      groupKeyBase64Url: active.keyBase64Url,
      groupId: header.groupId,
      gen: header.gen,
      plaintext: JSON.stringify(params.payload),
      aad: headerAad(header),
    });
    const unsigned: Omit<WireClusterEnvelope, 'mac'> = {
      ...header,
      encryptedPayload,
    };
    const mac = computeEnvelopeMac(active.keyBase64Url, unsigned);
    const full: WireClusterEnvelope = { ...unsigned, mac };
    if (Buffer.byteLength(JSON.stringify(full), 'utf8') > MAX_ENVELOPE_BYTES) {
      throw new Error(`ClusterEnvelope exceeds maximum size (${MAX_ENVELOPE_BYTES} bytes)`);
    }
    return full;
  }

  private pruneReplayCache(nowMs: number): void {
    const cutoff = nowMs - MAX_DATAGRAM_SKEW_MS * 2;
    const futureCutoff = nowMs + MAX_DATAGRAM_SKEW_MS * 2;
    const activeGens = new Set(this.acceptedGenerations(nowMs));
    for (const [k, state] of this.senderReplay.entries()) {
      if (state.lastSeenAt < cutoff || state.lastSeenAt > futureCutoff || !activeGens.has(state.gen)) {
        this.senderReplay.delete(k);
      }
    }
  }

  verify(
    raw: string | WireClusterEnvelope,
    expectedGroupId: string,
    nowMs: number,
    options?: VerifyEnvelopeOptions,
  ): { readonly ok: true; readonly envelope: ClusterEnvelope } | {
    readonly ok: false;
    readonly reason: string;
    /** It comes from that machine, where it is later than here. */
    readonly isAhead?: boolean;
  } {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
      return { ok: false, reason: 'Invalid verification timestamp' };
    }
    if (typeof raw === 'string') {
      if (Buffer.byteLength(raw, 'utf8') > MAX_ENVELOPE_BYTES) {
        return { ok: false, reason: 'Envelope exceeds MAX_ENVELOPE_BYTES' };
      }
    } else if (raw && typeof raw === 'object') {
      try {
        if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_ENVELOPE_BYTES) {
          return { ok: false, reason: 'Envelope exceeds MAX_ENVELOPE_BYTES' };
        }
      } catch {
        return { ok: false, reason: 'Malformed JSON envelope' };
      }
    }
    let env: WireClusterEnvelope;
    try {
      env = typeof raw === 'string' ? (JSON.parse(raw) as WireClusterEnvelope) : raw;
    } catch {
      return { ok: false, reason: 'Malformed JSON envelope' };
    }
    if (
      !env ||
      typeof env !== 'object' ||
      Array.isArray(env) ||
      env.v !== 1 ||
      env.groupId !== expectedGroupId ||
      !isValidEnvelopeSenderId(env.senderId) ||
      typeof env.kind !== 'string' ||
      env.kind.trim().length === 0 ||
      env.kind !== env.kind.trim() ||
      env.kind.length > MAX_ENVELOPE_KIND_LENGTH ||
      typeof env.nonce !== 'string' ||
      env.nonce.trim().length < 4 ||
      env.nonce !== env.nonce.trim() ||
      env.nonce.length > MAX_ENVELOPE_NONCE_LENGTH ||
      typeof env.seq !== 'number' ||
      !Number.isSafeInteger(env.seq) ||
      env.seq < 1 ||
      typeof env.sentAt !== 'number' ||
      !Number.isSafeInteger(env.sentAt) ||
      typeof env.mac !== 'string' ||
      !env.encryptedPayload ||
      typeof env.encryptedPayload !== 'object' ||
      Array.isArray(env.encryptedPayload)
    ) {
      return { ok: false, reason: 'Envelope header or version invalid' };
    }
    for (const key of Object.getOwnPropertyNames(env)) {
      if (!ALLOWED_WIRE_ENVELOPE_KEYS.has(key)) {
        return { ok: false, reason: `Unexpected property "${key}" on cluster envelope` };
      }
    }
    for (const key of Object.getOwnPropertyNames(env.encryptedPayload)) {
      if (!ALLOWED_ENCRYPTED_GROUP_PAYLOAD_KEYS.has(key)) {
        return { ok: false, reason: `Unexpected property "${key}" on encryptedPayload` };
      }
    }
    // Dual-generation acceptance window with grace period and immediate revocation enforcement
    if (env.gen !== this.currentGen && env.gen !== this.currentGen - 1) {
      return {
        ok: false,
        reason: `Envelope key generation ${env.gen} outside active window [${Math.max(1, this.currentGen - 1)}, ${this.currentGen}]`,
      };
    }
    const keyEntry = this.keys.get(env.gen);
    if (!keyEntry) {
      return { ok: false, reason: `Unknown key generation ${env.gen}` };
    }
    if (keyEntry.revoked) {
      return { ok: false, reason: `Key generation ${env.gen} has been revoked` };
    }
    if (
      env.gen === this.currentGen - 1 &&
      (keyEntry.rotatedOutAt === undefined || nowMs - keyEntry.rotatedOutAt > this.graceWindowMs)
    ) {
      return { ok: false, reason: `Key generation ${env.gen} grace window expired` };
    }
    if (options?.expectedSenderId !== undefined && env.senderId !== options.expectedSenderId) {
      return {
        ok: false,
        reason: `Envelope senderId "${env.senderId}" does not match transport peer "${options.expectedSenderId}"`,
      };
    }

    const header: ClusterEnvelopeHeader = {
      v: env.v,
      groupId: env.groupId,
      gen: env.gen,
      senderId: env.senderId,
      seq: env.seq,
      sentAt: env.sentAt,
      kind: env.kind,
      nonce: env.nonce,
    };
    let expectedMac: string;
    try {
      expectedMac = computeEnvelopeMac(keyEntry.keyBase64Url, {
        ...header,
        encryptedPayload: env.encryptedPayload,
      });
    } catch {
      return { ok: false, reason: 'Envelope HMAC verification failed' };
    }
    const a = Buffer.from(expectedMac, 'utf8');
    const b = Buffer.from(env.mac, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, reason: 'Envelope HMAC verification failed' };
    }
    if (Math.abs(nowMs - env.sentAt) > MAX_DATAGRAM_SKEW_MS) {
      return { ok: false, reason: 'Envelope timestamp outside allowed 5-minute skew window', isAhead: env.sentAt > nowMs };
    }
    if (env.seq <= (this.sentBefore.get(env.senderId) ?? 0)) {
      return { ok: false, reason: `Replay rejected for sender "${env.senderId}" (seq=${env.seq} was sent before this link)` };
    }

    let payload: unknown;
    try {
      const decrypted = decryptGroupPayload({
        groupKeyBase64Url: keyEntry.keyBase64Url,
        groupId: env.groupId,
        gen: env.gen,
        encrypted: env.encryptedPayload,
        aad: headerAad(header),
      });
      payload = JSON.parse(decrypted.toString('utf8'));
    } catch {
      return { ok: false, reason: 'Envelope AEAD decryption failed (tampered ciphertext or header)' };
    }

    // Per-(senderId, gen) sliding-window replay check (recorded only AFTER cryptographic authentication succeeds)
    this.pruneReplayCache(nowMs);
    const senderKey = `${env.senderId}:${env.gen}`;
    let state = this.senderReplay.get(senderKey);
    if (!state) {
      if (this.senderReplay.size >= this.maxReplaySenders) {
        return {
          ok: false,
          reason: 'Replay cache capacity reached for active skew window; refusing to evict active sender replay state',
        };
      }
      state = {
        gen: env.gen,
        highWaterSeq: env.seq,
        lastSeenAt: nowMs,
        windowSeenSeqs: new Set<number>([env.seq]),
        seenNonces: new Map<string, number>([[env.nonce, nowMs]]),
      };
      this.senderReplay.set(senderKey, state);
    } else {
      const nonceCutoff = nowMs - MAX_DATAGRAM_SKEW_MS * 2;
      const nonceFutureCutoff = nowMs + MAX_DATAGRAM_SKEW_MS * 2;
      for (const [n, ts] of state.seenNonces.entries()) {
        if (ts < nonceCutoff || ts > nonceFutureCutoff) state.seenNonces.delete(n);
      }
      if (state.seenNonces.has(env.nonce)) {
        return { ok: false, reason: `Replay detected for sender "${env.senderId}" (duplicate nonce)` };
      }
      const windowFloor = state.highWaterSeq - this.maxReplayEntries;
      if (env.seq <= windowFloor) {
        return {
          ok: false,
          reason: `Replay or stale sequence rejected for sender "${env.senderId}" (seq=${env.seq} <= floor=${windowFloor})`,
        };
      }
      if (env.seq <= state.highWaterSeq) {
        if (state.windowSeenSeqs.has(env.seq)) {
          return { ok: false, reason: `Replay detected for sender "${env.senderId}" (seq=${env.seq})` };
        }
        state.windowSeenSeqs.add(env.seq);
      } else {
        state.highWaterSeq = env.seq;
        state.windowSeenSeqs.add(env.seq);
        const newFloor = state.highWaterSeq - this.maxReplayEntries;
        state.windowSeenSeqs.delete(newFloor);
        if (state.windowSeenSeqs.size > this.maxReplayEntries) {
          for (const s of state.windowSeenSeqs) {
            if (s <= newFloor) state.windowSeenSeqs.delete(s);
          }
        }
      }
      if (nowMs > state.lastSeenAt) {
        state.lastSeenAt = nowMs;
      }
      state.seenNonces.set(env.nonce, nowMs);
      while (state.seenNonces.size > this.maxReplayEntries) {
        const oldest = state.seenNonces.keys().next().value;
        if (oldest === undefined) break;
        state.seenNonces.delete(oldest);
      }
    }

    return {
      ok: true,
      envelope: {
        ...header,
        encryptedPayload: {
          v: env.encryptedPayload.v,
          ivBase64Url: env.encryptedPayload.ivBase64Url,
          tagBase64Url: env.encryptedPayload.tagBase64Url,
          ciphertextBase64Url: env.encryptedPayload.ciphertextBase64Url,
        },
        mac: env.mac,
        payload,
      },
    };
  }
}
