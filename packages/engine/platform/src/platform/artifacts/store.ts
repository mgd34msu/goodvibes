import { assertCrossProcessLockCurrent, tryAcquireCrossProcessLock } from '../workspace/checkpoint/cross-process-lock.js';
import { freezeArtifactRecord, parseArtifactRecord } from './record-snapshot.js';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { chmodSync, closeSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFile as writeFileDescriptor } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { ArtifactStorageOwner, type ArtifactCreatedLeaf } from './storage-ownership.js';
import { finished } from 'node:stream/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { logger } from '../utils/logger.js';
import { classifyHostTrustTier, extractHostname } from '../tools/fetch/trust-tiers.js';
import type { ConfigKey } from '../config/schema.js';
import { summarizeError } from '../utils/error-display.js';
import type {
  ArtifactAcquisitionMode,
  ArtifactAttachment,
  ArtifactCreateInput,
  ArtifactContentRead,
  ArtifactDescriptor,
  ArtifactFetchMode,
  ArtifactRecord,
  ArtifactOriginalObservation,
  ArtifactReference,
  ArtifactStreamCreateInput,
} from './types.js';
import {
  ARTIFACT_ACQUISITION_MODES,
  ARTIFACT_FETCH_MODES,
  guessMimeType,
  inferArtifactKind,
  sanitizeArtifactFilename,
} from './types.js';
import { isIP } from 'node:net';
import { withTurnMaker } from './turn-maker.js';
import { keepReachable } from '@goodvibes/engine/daemon-api';
import {
  checkDestination,
  classifyResolvedAddress,
  DestinationRefusedError,
  isCloudMetadataAddress,
  pinnedFetch,
  systemResolver,
  type CheckedDestination,
  type ResolvedAddress,
  type ResolvedAddressRange,
} from '../runtime/network/destination.js';

/** Caller-owned publication fence; never populated from artifact metadata. */
export interface ArtifactWriteOwnership {
  readonly signal?: AbortSignal | undefined;
  readonly assertCurrent?: (() => void) | undefined;
}

function assertArtifactWriteCurrent(owner: { readonly assertCurrent?: (() => void) | undefined }): void {
  assertSynchronousJudgmentGuard(() => owner.assertCurrent?.(), () => new TypeError('Artifact write owner must complete synchronously and return no value.'));
}

export interface ArtifactStoreConfig {
  readonly rootDir?: string | undefined;
  readonly configManager?: {
    getControlPlaneConfigDir?: (() => string) | undefined;
    get?: ((key: ConfigKey) => unknown) | undefined;
  };
  readonly maxBytes?: number | undefined;
  readonly defaultRetentionMs?: number | undefined;
  readonly maxRetentionMs?: number | undefined;
  readonly trustedHosts?: readonly string[] | undefined;
  readonly blockedHosts?: readonly string[] | undefined;
  readonly allowPrivateHostFetches?: boolean | undefined;
  /** Told of each artifact this store wrote: the daemon announces its Artifacts list's change (LIST_CHANGED `artifacts`). */
  readonly onCreated?: ((created: ArtifactDescriptor) => void) | undefined;
}

const DEFAULT_ARTIFACT_MAX_BYTES = 512 * 1024 * 1024;
/** How often a listing may sweep the store for expired or vanished artifacts. */
const PRUNE_INTERVAL_MS = 60_000;
function isExpired(record: ArtifactRecord, now: number): boolean {
  return typeof record.expiresAt === 'number' && record.expiresAt <= now;
}
const DEFAULT_ARTIFACT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const REMOTE_FETCH_MODES = new Set<ArtifactFetchMode>(['public-only', 'allow-private-hosts']);
const REMOTE_ARTIFACT_FETCH_TIMEOUT_MS = 30_000;
const PRIVATE_ARTIFACT_ALLOWED_RANGES: ReadonlySet<ResolvedAddressRange> = new Set(['loopback', 'private', 'unique-local', 'shared']);
const STORAGE_ARTIFACT_MAX_BYTES_KEY = 'storage.artifacts.maxBytes' as ConfigKey;

function trimC0AndSpace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function stripTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 46 /* '.' */) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Reject encoded IPv4 spellings (hex, octal, decimal integer, short form) before
 * `new URL()` silently normalizes them to dotted IPv4.
 */
function assertNoEncodedIpHost(rawUrl: string, parsed: URL): void {
  const sanitized = trimC0AndSpace(rawUrl).replace(/[\t\r\n]/g, '');
  const match = /^https?:[\/\\]*([^/?#\\]+)/i.exec(sanitized);
  if (!match?.[1]) return;
  const authority = match[1];
  const atIndex = authority.lastIndexOf('@');
  const hostPort = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
  if (hostPort.startsWith('[')) return;
  const colonIndex = hostPort.indexOf(':');
  const rawHost = stripTrailingDots((colonIndex >= 0 ? hostPort.slice(0, colonIndex) : hostPort).trim().toLowerCase());
  const parsedHost = stripTrailingDots(parsed.hostname.toLowerCase().replace(/^\[|\]$/g, ''));
  if (rawHost && isIP(parsedHost) === 4 && rawHost !== parsedHost) {
    throw Object.assign(
      new Error(`Artifact URI blocked by SSRF policy: host "${rawHost}" uses encoded IP representation`),
      { status: 400 },
    );
  }
}

function resolveArtifactRootDir(config: ArtifactStoreConfig): string {
  const controlPlaneDir = typeof config.configManager?.getControlPlaneConfigDir === 'function'
    ? config.configManager.getControlPlaneConfigDir()
    : undefined;
  const rootDir = config.rootDir ?? (controlPlaneDir ? join(controlPlaneDir, 'artifacts') : undefined);
  if (!rootDir) {
    throw new Error('ArtifactStore requires an explicit rootDir or configManager.getControlPlaneConfigDir().');
  }
  return rootDir;
}

function assertWithinArtifactRoot(rootDir: string, targetPath: string, label: string): string {
  const root = resolve(rootDir);
  const target = resolve(targetPath);
  const rel = relative(root, target);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return target;
  throw Object.assign(new Error(`${label} is outside the artifact storage root.`), { status: 400 });
}

function normalizeMimeType(value: string | undefined, fallbackFilename?: string): string {
  const normalized = value?.split(';')[0]?.trim().toLowerCase();
  if (normalized && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(normalized)) {
    return normalized;
  }
  return guessMimeType(fallbackFilename);
}

function sanitizeRetentionMs(
  requested: number | undefined,
  defaultRetentionMs: number,
  maxRetentionMs: number,
): number | undefined {
  // An explicit 0 keeps the artifact until it is removed. Any other value that
  // is not a positive number asks for nothing usable and gets the default, so
  // a negative value cannot step around the retention cap.
  if (requested === 0) return undefined;
  const candidate = requested !== undefined && Number.isFinite(requested) && requested > 0 ? requested : defaultRetentionMs;
  // Only a configured default of 0 means keep forever.
  if (candidate <= 0) return undefined;
  return Math.min(candidate, maxRetentionMs);
}

function readConfiguredArtifactMaxBytes(config: ArtifactStoreConfig): number {
  const configured = config.configManager?.get?.(STORAGE_ARTIFACT_MAX_BYTES_KEY);
  const candidate = typeof configured === 'number' && Number.isFinite(configured)
    ? configured
    : config.maxBytes;
  return Math.max(1, candidate ?? DEFAULT_ARTIFACT_MAX_BYTES);
}

function filenameFromUrl(input: string): string | undefined {
  try {
    const url = new URL(input);
    const candidate = basename(url.pathname);
    return candidate && candidate !== '/' ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function normalizeExistingRecord(record: ArtifactRecord): ArtifactRecord {
  const sourceUri = typeof record.sourceUri === 'string' ? record.sourceUri : undefined;
  // A saved record keeps a mode only when it is one this build knows, so every
  // descriptor served matches the published enum; anything else reads as unknown.
  const savedAcquisition: unknown = record.acquisitionMode;
  const savedFetch: unknown = record.fetchMode;
  const acquisitionMode: ArtifactAcquisitionMode = (ARTIFACT_ACQUISITION_MODES as readonly unknown[]).includes(savedAcquisition)
    ? savedAcquisition as ArtifactAcquisitionMode
    : savedAcquisition === undefined && typeof sourceUri === 'string' && /^https?:\/\//i.test(sourceUri)
      ? 'remote-fetch'
      : 'unknown';
  const fetchMode: ArtifactFetchMode = (ARTIFACT_FETCH_MODES as readonly unknown[]).includes(savedFetch)
    ? savedFetch as ArtifactFetchMode
    : savedFetch === undefined && acquisitionMode !== 'remote-fetch'
        ? 'not-applicable'
        : 'unknown';
  return {
    ...record,
    metadata: record.metadata ?? {},
    acquisitionMode,
    fetchMode,
  };
}

function resolveArtifactIntent(input: ArtifactCreateInput): {
  acquisitionMode: ArtifactAcquisitionMode;
  fetchMode: ArtifactFetchMode;
  allowPrivateHosts: boolean;
} {
  // The same order resolveInput reads the input in (inline data, then text, then a path,
  // then a remote address), so the recorded mode names the source actually used.
  const hasInline = typeof input.dataBase64 === 'string' || typeof input.text === 'string';
  const hasLocalPath = typeof input.path === 'string' && input.path.trim().length > 0;
  const hasRemoteUri = typeof input.uri === 'string' && input.uri.trim().length > 0;
  const derivedAcquisitionMode: ArtifactAcquisitionMode = hasInline
    ? 'inline-data'
    : hasLocalPath
      ? 'local-path'
      : hasRemoteUri ? 'remote-fetch' : 'inline-data';
  const acquisitionMode = input.acquisitionMode ?? derivedAcquisitionMode;
  if (acquisitionMode !== 'unknown' && acquisitionMode !== derivedAcquisitionMode) {
    throw Object.assign(new Error(`Artifact acquisitionMode "${acquisitionMode}" does not match the provided artifact input.`), { status: 400 });
  }

  const derivedFetchMode: ArtifactFetchMode = derivedAcquisitionMode === 'remote-fetch'
    ? input.allowPrivateHosts === true ? 'allow-private-hosts' : 'public-only'
    : 'not-applicable';
  const fetchMode = input.fetchMode ?? derivedFetchMode;

  if (acquisitionMode === 'remote-fetch') {
    if (!REMOTE_FETCH_MODES.has(fetchMode)) {
      throw Object.assign(new Error('Remote artifact fetches require fetchMode "public-only" or "allow-private-hosts".'), { status: 400 });
    }
  } else if (fetchMode !== 'not-applicable' && fetchMode !== 'unknown') {
    throw Object.assign(new Error('Non-remote artifact inputs require fetchMode "not-applicable" or "unknown".'), { status: 400 });
  }

  const allowPrivateHosts = fetchMode === 'allow-private-hosts'
    || (fetchMode === 'unknown' && input.allowPrivateHosts === true);
  return {
    acquisitionMode,
    fetchMode,
    allowPrivateHosts,
  };
}

function isWebReadableStream(
  stream: ArtifactStreamCreateInput['stream'],
): stream is ReadableStream<Uint8Array> {
  return typeof (stream as ReadableStream<Uint8Array>).getReader === 'function';
}

function isAsyncIterable(
  stream: ArtifactStreamCreateInput['stream'],
): stream is AsyncIterable<Uint8Array | Buffer | string> {
  return typeof (stream as AsyncIterable<Uint8Array | Buffer | string>)[Symbol.asyncIterator] === 'function';
}

async function* iterateWebStream(stream: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncIterable<Uint8Array> {
  const reader = stream.getReader();
  const abort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  } finally {
    signal.removeEventListener('abort', abort);
    try {
      reader.releaseLock();
    } catch (error) {
      logger.warn('[artifacts] upload stream reader release failed', {
        error: summarizeError(error),
      });
    }
  }
}

function streamToAsyncIterable(
  stream: ArtifactStreamCreateInput['stream'],
  signal: AbortSignal,
): AsyncIterable<Uint8Array | Buffer | string> {
  if (isWebReadableStream(stream)) return iterateWebStream(stream, signal);
  if (isAsyncIterable(stream)) return stream;
  return (async function* iterateSyncIterable(): AsyncIterable<Uint8Array | Buffer | string> {
    for (const chunk of stream) yield chunk;
  })();
}

function chunkToBuffer(chunk: Uint8Array | Buffer | string): Buffer {
  return typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
}

async function waitForDrain(writer: ReturnType<typeof createWriteStream>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      writer.off('drain', onDrain);
      writer.off('error', onError);
    };
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    writer.once('drain', onDrain);
    writer.once('error', onError);
  });
}

async function finishWriter(writer: ReturnType<typeof createWriteStream>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      writer.off('finish', onFinish);
      writer.off('error', onError);
    };
    const onFinish = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    writer.once('finish', onFinish);
    writer.once('error', onError);
    writer.end();
  });
}

interface ResolvedArtifactInput {
  readonly buffer?: Buffer | undefined;
  readonly stream?: ArtifactStreamCreateInput['stream'] | undefined;
  readonly sizeBytes?: number | undefined;
  readonly mimeType: string;
  readonly filename: string;
  readonly sourceUri?: string | undefined;
}

const nativeApply = Reflect.apply, nativeMapGet = Map.prototype.get, nativeMapSet = Map.prototype.set, nativeMapDelete = Map.prototype.delete;
const nativeWeakGet = WeakMap.prototype.get, nativeWeakSet = WeakMap.prototype.set;
const nativeStoragePrototype = ArtifactStorageOwner.prototype;
const nativeStorageMethods = Object.freeze(['assertCurrent', 'assertOriginalDirectory', 'importedStamp', 'assertImported'].map(key => Object.freeze({ key, value: Object.getOwnPropertyDescriptor(nativeStoragePrototype, key)?.value as unknown })));
const cleanupInspectors = new WeakMap<ArtifactStore, () => { readonly candidates: readonly ArtifactOriginalObservation[]; readonly preserved: number; readonly more: boolean }>();
const originalObservations = new WeakMap<ArtifactOriginalObservation, { readonly id: string; readonly store: ArtifactStore; readonly root: string; readonly assertOriginal: () => void; readonly assertDirectory: () => void; readonly metadataPath: string; readonly remove: () => boolean }>();
/** Internal native cleanup selectors; neither takes an arbitrary artifact ID. */
export function artifactOriginalId(observation: ArtifactOriginalObservation): string {
  const original = nativeApply(nativeWeakGet, originalObservations, [observation]) as { readonly id: string } | undefined;
  if (!original) throw new Error('Original artifact observation is unavailable.'); return original.id;
}
/** Actual private receipt owner; parsed flags or an overridden public getter
 * cannot bind another ArtifactStore to a configured cleanup ensemble. */
export function artifactOriginalOwner(observation: ArtifactOriginalObservation): { readonly store: ArtifactStore; readonly root: string; readonly assertCurrent: () => void } {
  const original = nativeApply(nativeWeakGet, originalObservations, [observation]) as { readonly store: ArtifactStore; readonly root: string; readonly assertOriginal: () => void } | undefined;
  if (!original) throw new Error('Original artifact observation is unavailable.');
  original.assertOriginal(); return Object.freeze({ store: original.store, root: original.root, assertCurrent: original.assertOriginal });
}
export function removeOriginalArtifact(observation: ArtifactOriginalObservation): boolean {
  const original = nativeApply(nativeWeakGet, originalObservations, [observation]) as { readonly remove: () => boolean } | undefined;
  if (!original) throw new Error('Original artifact observation is unavailable.'); return original.remove();
}
/** Metadata classification only; deletion still needs the complete configured
 * reference policy and original file custody. No metadata authenticates a producer. */
export function inspectGeneratedArtifactCleanupCandidates(store: ArtifactStore): { readonly candidates: readonly ArtifactOriginalObservation[]; readonly preserved: number; readonly more: boolean } {
  const inspect = nativeApply(nativeWeakGet, cleanupInspectors, [store]) as (() => { readonly candidates: readonly ArtifactOriginalObservation[]; readonly preserved: number; readonly more: boolean }) | undefined;
  if (!inspect) throw new Error('Original artifact cleanup inventory is unavailable.'); return inspect();
}
export interface ArtifactPublicationLease {
  assertCurrent(): void;
  release(): void;
}
function claimArtifactPublication(path: string, assertOwner: () => void): ArtifactPublicationLease | null {
  assertOwner(); const release = tryAcquireCrossProcessLock(`${path}.projection-lock`, { assertCurrent: assertOwner });
  if (!release) return null;
  let released = false, releaseFailed = false;
  let releaseFailure: unknown;
  return Object.freeze({ assertCurrent: () => { assertOwner(); assertCrossProcessLockCurrent(release); }, release() {
    if (released) { if (releaseFailed) throw releaseFailure; return; }
    released = true;
    // The lock primitive tolerates an already absent lock leaf. Parent-owner
    // retirement can also throw ENOENT; keep that distinct and always close
    // the original lock descriptor without adopting a replacement directory.
    let ownerFailed = false, ownerFailure: unknown;
    try { assertOwner(); } catch (error) { ownerFailed = true; ownerFailure = error; }
    try { release(); }
    catch (error) {
      releaseFailed = true;
      releaseFailure = ownerFailed ? new AggregateError([ownerFailure, error], 'Original artifact publication release failed.') : error;
      throw releaseFailure;
    }
    if (ownerFailed) { releaseFailed = true; releaseFailure = ownerFailure; throw releaseFailure; }
  } });
}
/** Cleanup and current-code publishers share this native metadata-file lock.
 * It is mutual exclusion, not a serialized receipt or permission grant. */
export function tryAcquireArtifactPublication(observation: ArtifactOriginalObservation): ArtifactPublicationLease | null {
  const original = nativeApply(nativeWeakGet, originalObservations, [observation]) as { readonly metadataPath: string; readonly assertOriginal: () => void; readonly assertDirectory: () => void } | undefined;
  if (!original) throw new Error('Original artifact publication is unavailable.');
  original.assertOriginal(); const lease = claimArtifactPublication(original.metadataPath, original.assertDirectory);
  if (!lease) return null;
  try { original.assertOriginal(); return lease; } catch (error) {
    try { lease.release(); } catch { /* Preserve the original observation failure; the release closes its FD. */ }
    throw error;
  }
}
export async function acquireArtifactPublication(observation: ArtifactOriginalObservation, signal?: AbortSignal): Promise<ArtifactPublicationLease> {
  const deadline = Date.now() + 1_000;
  for (;;) {
    signal?.throwIfAborted(); const lease = tryAcquireArtifactPublication(observation);
    if (lease) return lease;
    if (Date.now() >= deadline) throw new Error('Original artifact publication is currently owned.');
    await new Promise<void>(resolveWait => { const timer = setTimeout(resolveWait, 25); timer.unref?.(); });
  }
}
/** How long a content spool without metadata must sit idle before it counts as crash residue. */
const ORPHAN_ARTIFACT_CONTENT_AGE_MS = 24 * 60 * 60 * 1000;

/** Whether a leaf exists, without following a link. Only "no such file" counts as absent. */
function leafPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export class ArtifactStore {
  #cleanupIterator: Iterator<ArtifactRecord> | undefined;
  readonly #originalOwner: { readonly slots: readonly { readonly key: string; readonly descriptor: PropertyDescriptor }[]; readonly records: Map<string, ArtifactRecord>; readonly files: Map<string, { readonly content: string; readonly metadata: string }>; readonly storage: ArtifactStorageOwner; readonly storageSlots: readonly { readonly key: string; readonly descriptor: PropertyDescriptor }[]; readonly entries: WeakMap<ArtifactRecord, { readonly content: string; readonly metadata: string }> };
  private readonly rootDir: string;
  private readonly storageOwner: ArtifactStorageOwner;
  /** Only actual earlier persisted checksum rows enter this pending set. */
  private readonly recordFiles = new Map<string, { readonly content: string; readonly metadata: string }>();
  private readonly records = new Map<string, ArtifactRecord>();
  private lastPrunedAt = 0;
  /** Read at each use, so `storage.artifacts.maxBytes` and `network.remoteFetch.allowPrivateHosts` apply as soon as they change. */
  private readonly config: ArtifactStoreConfig;
  private readonly defaultRetentionMs: number;
  private readonly maxRetentionMs: number;
  private readonly trustedHosts: readonly string[];
  private readonly blockedHosts: readonly string[];

  constructor(config: ArtifactStoreConfig) {
    this.rootDir = resolve(resolveArtifactRootDir(config));
    this.config = config;
    this.defaultRetentionMs = Math.max(0, config.defaultRetentionMs ?? DEFAULT_ARTIFACT_RETENTION_MS);
    this.maxRetentionMs = Math.max(this.defaultRetentionMs, config.maxRetentionMs ?? DEFAULT_MAX_RETENTION_MS);
    this.trustedHosts = [...(config.trustedHosts ?? [])];
    this.blockedHosts = [...(config.blockedHosts ?? [])];
    mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    // Existing stores receive the same directory boundary as new stores.
    chmodSync(this.rootDir, 0o700);
    this.storageOwner = new ArtifactStorageOwner(this.rootDir);
    this.#originalOwner = Object.freeze({ records: this.records, files: this.recordFiles, storage: this.storageOwner, storageSlots: Object.freeze(Object.entries(Object.getOwnPropertyDescriptors(this.storageOwner)).map(([key, descriptor]) => Object.freeze({ key, descriptor: Object.freeze(descriptor) }))), entries: new WeakMap<ArtifactRecord, { readonly content: string; readonly metadata: string }>(), slots: Object.freeze(['rootDir', 'storageOwner', 'records', 'recordFiles'].map(key => { const descriptor = Object.getOwnPropertyDescriptor(this, key); if (!descriptor || !('value' in descriptor)) throw new Error('Artifact original owner is unavailable.'); return Object.freeze({ key, descriptor: Object.freeze(descriptor) }); })) });
    this.loadExisting();
    nativeApply(nativeWeakSet, cleanupInspectors, [this, () => this.#inspectCleanupCandidates()]);
  }

  get storagePath(): string {
    return this.rootDir;
  }

  /** The upload limit now: the live `storage.artifacts.maxBytes`, else the constructed limit, else the default. */
  getMaxBytes(): number {
    return readConfiguredArtifactMaxBytes(this.config);
  }

  /** Whether a fetch may reach a private host now: an explicit constructor value wins over the live setting. */
  private allowsPrivateHostFetches(): boolean {
    return this.config.allowPrivateHostFetches
      ?? Boolean(this.config.configManager?.get?.('network.remoteFetch.allowPrivateHosts'));
  }

  list(limit = 100): ArtifactDescriptor[] {
    const now = Date.now();
    this.pruneExpired(now);
    // Served for a caller that is not the owner in person (daemon-api withRecordReach): only the files it may reach, before
    // the newest `limit` are cut (control-plane/caller-reach.ts). Every reader of this list is filtered the same way:
    // the method, the Agent's artifacts capability and its tool.
    return keepReachable([...this.records.values()].filter((record) => !isExpired(record, now)), 'artifact', (record) => record.id)
      .slice().sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .slice(0, Math.max(1, limit))
      .map((record) => this.toDescriptor(record));
  }

  /** Every live artifact a producer saved under this `metadata.purpose`, newest first; nothing else is described. */
  listByPurpose(purpose: string): ArtifactDescriptor[] {
    const now = Date.now();
    this.pruneExpired(now);
    return [...this.records.values()]
      .filter((record) => !isExpired(record, now) && record.metadata?.['purpose'] === purpose)
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map((record) => this.toDescriptor(record));
  }

  get(id: string): ArtifactDescriptor | null {
    const record = this.liveRecord(id);
    return record ? this.toDescriptor(record) : null;
  }

  getRecord(id: string): ArtifactRecord | null {
    return this.liveRecord(id) ?? null;
  }

  delete(id: string): boolean {
    const record = this.records.get(id);
    if (!record) return false;
    return this.#removeRecordFiles(record);
  }

  /** One map lookup; an expired record found here is removed and reads as absent. */
  private liveRecord(id: string, now = Date.now()): ArtifactRecord | undefined {
    const record = this.records.get(id);
    if (!record || !isExpired(record, now)) return record;
    this.#removeRecordFiles(record);
    return undefined;
  }

  deleteMany(ids: Iterable<string>): number {
    let deleted = 0;
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (this.delete(id)) deleted += 1;
    }
    return deleted;
  }

  #assertOriginalStorage(): void {
    const owner = this.#originalOwner;
      for (const { key, descriptor } of owner.slots) {
        const current = Object.getOwnPropertyDescriptor(this, key);
        if (!current || !('value' in current) || current.value !== descriptor.value || current.writable !== descriptor.writable || current.enumerable !== descriptor.enumerable || current.configurable !== descriptor.configurable) throw new Error('Artifact original owner changed.');
      }
      if (Object.getPrototypeOf(owner.storage) !== nativeStoragePrototype || Reflect.ownKeys(owner.storage).length !== owner.storageSlots.length) throw new Error('Artifact original storage changed.');
      for (const { key, descriptor } of owner.storageSlots) {
        const actual = Object.getOwnPropertyDescriptor(owner.storage, key);
        if (!actual || !('value' in actual) || actual.value !== descriptor.value || actual.writable !== descriptor.writable || actual.enumerable !== descriptor.enumerable || actual.configurable !== descriptor.configurable) throw new Error('Artifact original storage changed.');
      }
      for (const { key, value } of nativeStorageMethods) if (Object.hasOwn(owner.storage, key) || Object.getOwnPropertyDescriptor(nativeStoragePrototype, key)?.value !== value) throw new Error('Artifact original storage method changed.');
    owner.storage.assertCurrent();
  }

  /** Capture only actual private record/file facts. No prune, content read,
   * serialization or digest occurs in this readonly observation. */
  captureOriginal(id: string): ArtifactOriginalObservation { return this.#captureOriginal(id); }
  #captureOriginal(id: string): ArtifactOriginalObservation {
    const owner = this.#originalOwner;
    const record = nativeApply(nativeMapGet, owner.records, [id]) as ArtifactRecord | undefined;
    const files = nativeApply(nativeMapGet, owner.files, [id]) as { readonly content: string; readonly metadata: string } | undefined;
    if (!record || !files || nativeApply(nativeWeakGet, owner.entries, [record]) !== files || !Object.isFrozen(record)) throw new Error('Original artifact record is unavailable.');
    const original = () => {
      this.#assertOriginalStorage();
      if (nativeApply(nativeMapGet, owner.records, [id]) !== record || nativeApply(nativeMapGet, owner.files, [id]) !== files) throw new Error('Artifact original record changed.');
      owner.storage.assertImported(record.contentPath, files.content); owner.storage.assertImported(record.metadataPath, files.metadata);
    };
    const current = () => { original(); if (typeof record.expiresAt === 'number' && record.expiresAt <= Date.now()) throw new Error('Original artifact expired.'); };
    const remove = () => { original(); if (!this.#removeRecordFiles(record)) throw new Error('Original artifact removal was not confirmed.'); return true; };
    original(); const observation = Object.freeze({ id: record.id, assertCurrent: current, deleteOriginal: remove });
    nativeApply(nativeWeakSet, originalObservations, [observation, Object.freeze({ id: record.id, store: this, root: this.rootDir, metadataPath: record.metadataPath, assertOriginal: original, assertDirectory: () => this.#assertOriginalStorage(), remove })]); return observation;
  }

  #inspectCleanupCandidates(): { readonly candidates: readonly ArtifactOriginalObservation[]; readonly preserved: number; readonly more: boolean } {
    this.#assertOriginalStorage(); const candidates: ArtifactOriginalObservation[] = []; let preserved = 0;
    const kinds = new Set(['overview', 'bundle', 'source', 'node', 'issue', 'dashboard', 'rollup']);
    this.#cleanupIterator ??= this.#originalOwner.records.values();
    let more = true;
    for (let index = 0; index < 128; index++) {
      const next = this.#cleanupIterator.next();
      if (next.done) { this.#cleanupIterator = undefined; more = false; break; }
      const record = next.value;
      const metadata = record.metadata;
      if (metadata.generatedKnowledgePage !== true || metadata.generatedProjection !== true) continue;
      const scope = metadata.projectionScopeKind, space = metadata.projectionSpaceId, kind = metadata.targetKind;
      const current = record.kind === 'document' && record.mimeType === 'text/markdown' && record.acquisitionMode === 'inline-data'
        && record.fetchMode === 'not-applicable' && record.expiresAt === undefined && metadata.projectionIdentityVersion === 1
        && (scope === 'space' || scope === 'all') && typeof space === 'string' && space !== '' && space.trim() === space
        && (scope === 'all' ? space === 'goodvibes:projection:all-spaces' : space !== 'goodvibes:projection:all-spaces')
        && typeof kind === 'string' && kinds.has(kind) && typeof metadata.targetId === 'string' && metadata.targetId !== ''
        && metadata.projectionKind === `knowledge-${kind}` && metadata.knowledgeSpaceId === space && metadata.namespace === space
        && metadata.includeAllSpaces === (scope === 'all');
      if (!current) { preserved++; continue; }
      try { candidates.push(this.#captureOriginal(record.id)); } catch { preserved++; }
    }
    return Object.freeze({ candidates: Object.freeze(candidates), preserved, more });
  }

  async readContent(id: string): Promise<ArtifactContentRead> {
    const record = this.liveRecord(id);
    if (!record) throw new Error(`Unknown artifact: ${id}`);
    const observation = this.captureOriginal(id), assertCurrent = observation.assertCurrent;
    assertCurrent(); const buffer = await readFile(record.contentPath); assertCurrent();
    if (buffer.byteLength !== record.sizeBytes) throw new Error('Artifact original size changed.');
    return Object.freeze({ record, buffer, assertCurrent });
  }

  async create(input: ArtifactCreateInput, ownership: ArtifactWriteOwnership = {}): Promise<ArtifactDescriptor> {
    ownership.signal?.throwIfAborted(); assertArtifactWriteCurrent(ownership); this.storageOwner.assertCurrent();
    // A terminal program's save goes to the daemon (routeCreate): text or data held in the request, never a path or a fetch.
    const route = this.#createRoute;
    if (route && input.path === undefined && input.uri === undefined && (input.text !== undefined || input.dataBase64 !== undefined)) {
      const saved = await route(input);
      ownership.signal?.throwIfAborted();
      return saved;
    }
    const intent = resolveArtifactIntent(input);
    const resolved = await this.resolveInput(input, intent, ownership.signal);
    const created = await this.writeResolvedArtifact(input, intent, resolved, ownership);
    this.#tellCreated(created);
    return created;
  }

  /** Told of each artifact this store wrote (the daemon announces its Artifacts list's change); never throws into the save. */
  #tellCreated(created: ArtifactDescriptor): void {
    try { this.config.onCreated?.(created); } catch { /* a listener cannot fail a save */ }
  }

  /** Atomic creation-to-publication handoff: the lock exists before the first
   * data write await and stays owned while the caller awaits this result. */
  async createForPublication(input: ArtifactCreateInput, ownership: ArtifactWriteOwnership = {}): Promise<{ readonly artifact: ArtifactDescriptor; readonly original: ArtifactOriginalObservation; readonly lease: ArtifactPublicationLease }> {
    ownership.signal?.throwIfAborted(); assertArtifactWriteCurrent(ownership); this.storageOwner.assertCurrent();
    const intent = resolveArtifactIntent(input), resolved = await this.resolveInput(input, intent, ownership.signal);
    let lease: ArtifactPublicationLease | undefined;
    try {
      const artifact = await this.writeResolvedArtifact(input, intent, resolved, ownership, acquired => { lease = acquired; });
      if (!lease) throw new Error('Original artifact publication was not acquired.');
      const original = this.#captureOriginal(artifact.id); original.assertCurrent(); lease.assertCurrent();
      this.#tellCreated(artifact);
      return Object.freeze({ artifact, original, lease });
    } catch (error) {
      try { lease?.release(); } catch { logger.warn('Original artifact publication release could not be confirmed; the primary creation failure was preserved.'); }
      throw error;
    }
  }

  async createFromStream(input: ArtifactStreamCreateInput, ownership: ArtifactWriteOwnership = {}): Promise<ArtifactDescriptor> {
    const created = await this.#createFromStream(input, ownership);
    this.#tellCreated(created);
    return created;
  }
  async #createFromStream(input: ArtifactStreamCreateInput, ownership: ArtifactWriteOwnership, retainLease?: (lease: ArtifactPublicationLease) => void): Promise<ArtifactDescriptor> {
    const check = () => { ownership.signal?.throwIfAborted(); assertArtifactWriteCurrent(ownership); this.storageOwner.assertCurrent(); };
    check();
    // A store that is written to but never listed still drops expired files.
    this.pruneExpired();
    const id = `artifact-${crypto.randomUUID()}`;
    const filename = sanitizeArtifactFilename(input.filename, 'artifact');
    const contentPath = assertWithinArtifactRoot(this.rootDir, join(this.rootDir, `${id}.data`), 'Artifact content path');
    const metadataPath = assertWithinArtifactRoot(this.rootDir, join(this.rootDir, `${id}.json`), 'Artifact metadata path');
    const retentionMs = sanitizeRetentionMs(input.retentionMs, this.defaultRetentionMs, this.maxRetentionMs);
    const content = this.storageOwner.leaf(`${id}.data`), metadata = this.storageOwner.leaf(`${id}.json`);
    let record: ArtifactRecord;
    const lease = retainLease ? claimArtifactPublication(metadataPath, () => this.#assertOriginalStorage()) : null;
    if (retainLease && !lease) throw new Error('New artifact publication path is already owned.');
    if (lease) retainLease!(lease);
    try {
      check();
      const { sizeBytes } = await this.writeStreamContent({
        leaf: content, stream: input.stream, expectedSizeBytes: input.sizeBytes, assertCurrent: check, signal: ownership.signal,
      });
      check();
      // Kind inference is a judgment call and can reject after the bytes were
      // spooled. It belongs to the same cleanup boundary as metadata writing.
      record = {
        id,
        kind: input.kind ?? await inferArtifactKind(normalizeMimeType(input.mimeType, filename), filename),
        mimeType: normalizeMimeType(input.mimeType, filename),
        filename,
        sizeBytes,
        createdAt: Date.now(),
        ...(retentionMs ? { expiresAt: Date.now() + retentionMs } : {}),
        ...(input.sourceUri ? { sourceUri: input.sourceUri } : {}),
        acquisitionMode: input.acquisitionMode ?? 'inline-data',
        fetchMode: input.fetchMode ?? 'not-applicable',
        // A file a daemon turn makes is its chat's: that chat's maker and project (turn-maker.ts).
        metadata: withTurnMaker(input.metadata ?? {}),
        contentPath,
        metadataPath,
      };
      check();
      content.assertSealed();
      const serializedRecord = `${JSON.stringify(record, null, 2)}\n`; record = parseArtifactRecord(serializedRecord);
      const fd = metadata.open();
      try {
        metadata.claim(fd); check(); content.assertSealed();
        await new Promise<void>((resolve, reject) => writeFileDescriptor(fd, serializedRecord, { encoding: 'utf8' }, error => error ? reject(error) : resolve()));
        check(); content.assertSealed(); metadata.seal(fd);
      } finally { closeSync(fd); }
      check(); content.assertSealed(); metadata.assertSealed();
    } catch (error) {
      try { content.cleanup(); } catch { /* A retired original parent withholds pathname cleanup. */ }
      try { metadata.cleanup(); } catch { /* Preserve the original write failure and foreign replacement. */ }
      try { lease?.release(); } catch { logger.warn('Original artifact publication release could not be confirmed; the primary write failure was preserved.'); }
      // An admission/open failure may precede acquiring a stream reader. A
      // waiting web producer must still hear cancellation, without making an
      // ignored cancel promise ownership of a file it never opened.
      try { if (isWebReadableStream(input.stream)) void input.stream.cancel(error).catch(() => {}); } catch { /* Preserve the original file failure. */ }
      throw error;
    }
    const publishedFiles = Object.freeze({ content: this.storageOwner.importedStamp(contentPath), metadata: this.storageOwner.importedStamp(metadataPath) });
    nativeApply(nativeMapSet, this.recordFiles, [id, publishedFiles]); nativeApply(nativeWeakSet, this.#originalOwner.entries, [record, publishedFiles]);
    nativeApply(nativeMapSet, this.records, [id, record]);
    return this.toDescriptor(record);
  }

  private async writeResolvedArtifact(
    input: ArtifactCreateInput,
    intent: {
      acquisitionMode: ArtifactAcquisitionMode;
      fetchMode: ArtifactFetchMode;
      allowPrivateHosts: boolean;
    },
    resolved: ResolvedArtifactInput,
    ownership: ArtifactWriteOwnership,
    retainLease?: (lease: ArtifactPublicationLease) => void,
  ): Promise<ArtifactDescriptor> {
    const streamInput = resolved.stream
      ? {
          stream: resolved.stream,
          ...(typeof resolved.sizeBytes === 'number' ? { sizeBytes: resolved.sizeBytes } : {}),
        }
      : {
          stream: [resolved.buffer ?? Buffer.alloc(0)],
          ...(typeof resolved.buffer?.byteLength === 'number' ? { sizeBytes: resolved.buffer.byteLength } : {}),
        };
    return this.#createFromStream({
      ...streamInput,
      ...(input.kind ? { kind: input.kind } : {}),
      mimeType: resolved.mimeType,
      filename: resolved.filename,
      ...(resolved.sourceUri ? { sourceUri: resolved.sourceUri } : {}),
      ...(typeof input.retentionMs === 'number' ? { retentionMs: input.retentionMs } : {}),
      acquisitionMode: intent.acquisitionMode,
      fetchMode: intent.fetchMode,
      metadata: input.metadata ?? {},
    }, ownership, retainLease);
  }

  private async writeStreamContent(input: {
    readonly leaf: ArtifactCreatedLeaf;
    readonly stream: ArtifactStreamCreateInput['stream'];
    readonly expectedSizeBytes?: number | undefined;
    readonly assertCurrent?: (() => void) | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ sizeBytes: number }> {
    const maxBytes = this.getMaxBytes();
    if (typeof input.expectedSizeBytes === 'number' && input.expectedSizeBytes > maxBytes) {
      throw new Error(`Artifact exceeds the ${maxBytes}-byte limit.`);
    }
    const writer = createWriteStream(input.leaf.path, { flags: 'wx', mode: 0o600 });
    let descriptor: number | undefined;
    writer.once('open', fd => {
      descriptor = fd;
      try { input.leaf.claim(fd); assertArtifactWriteCurrent(input); }
      catch (error) { writer.destroy(error instanceof Error ? error : new Error('Artifact storage owner changed')); }
    });
    writer.once('finish', () => {
      try { if (descriptor === undefined) throw new Error('Artifact writer did not open'); input.leaf.seal(descriptor); }
      catch (error) { writer.destroy(error instanceof Error ? error : new Error('Artifact storage owner changed')); }
    });
    // Observe errors for the writer's whole lifetime, including while the
    // producer has no chunk ready. An EventEmitter error is not caught by try.
    const settled = finished(writer, { cleanup: true });
    void settled.catch(() => {});
    let onWriterError!: (error: Error) => void;
    const writerFailure = new Promise<never>((_, reject) => { onWriterError = reject; });
    void writerFailure.catch(() => {});
    writer.on('error', onWriterError);
    const producer = new AbortController();
    const onAbort = () => {
      const error = input.signal?.reason ?? new DOMException('Artifact write cancelled', 'AbortError');
      producer.abort(error);
      onWriterError(error);
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    let iterator: AsyncIterator<Uint8Array | Buffer | string> | undefined;
    let sizeBytes = 0;
    try {
      iterator = streamToAsyncIterable(input.stream, producer.signal)[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([iterator.next(), writerFailure]);
        if (next.done) break;
        assertArtifactWriteCurrent(input);
        const buffer = chunkToBuffer(next.value);
        sizeBytes += buffer.byteLength;
        if (sizeBytes > maxBytes) {
          writer.destroy();
          throw new Error(`Artifact exceeds the ${maxBytes}-byte limit.`);
        }
        if (!writer.write(buffer)) {
          await Promise.race([waitForDrain(writer), writerFailure]);
        }
      }
      await Promise.race([finishWriter(writer), writerFailure]);
      await settled;
      assertArtifactWriteCurrent(input); input.leaf.assertSealed();
      return { sizeBytes };
    } catch (error) {
      // Destruction can race the asynchronous open. Wait for actual closure
      // before unlinking this operation's spool or allowing owner cleanup.
      producer.abort(error);
      writer.destroy();
      try { await settled; } catch { /* Preserve the initiating failure. */ }
      input.leaf.cleanup();
      throw error;
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      writer.off('error', onWriterError);
      // A generic async producer may be awaiting its own external source;
      // request its cleanup without delaying the spool error indefinitely.
      try { void iterator?.return?.().catch(() => {}); } catch { /* Preserve the writer failure. */ }
    }
  }

  async toAttachment(
    reference: ArtifactReference,
    options: {
      readonly contentUrl?: string | undefined;
      readonly includeBase64IfSmallerThan?: number | undefined;
    } = {},
  ): Promise<ArtifactAttachment> {
    // An expired artifact reads as absent here as everywhere else.
    const record = this.liveRecord(reference.artifactId);
    if (!record) throw new Error(`Unknown artifact: ${reference.artifactId}`);
    const relativeContentPath = `/api/artifacts/${encodeURIComponent(record.id)}/content`;
    const attachment: ArtifactAttachment = {
      artifactId: record.id,
      label: reference.label,
      metadata: {
        ...record.metadata,
        ...(reference.metadata ?? {}),
      },
      id: record.id,
      kind: record.kind,
      mimeType: record.mimeType,
      filename: record.filename,
      sizeBytes: record.sizeBytes,
      createdAt: record.createdAt,
      acquisitionMode: record.acquisitionMode,
      fetchMode: record.fetchMode,
      contentPath: relativeContentPath,
      ...(options.contentUrl ? { contentUrl: options.contentUrl } : {}),
    };
    if (
      typeof options.includeBase64IfSmallerThan === 'number'
      && record.sizeBytes <= Math.max(0, options.includeBase64IfSmallerThan)
    ) {
      const { buffer } = await this.readContent(record.id);
      return {
        ...attachment,
        dataBase64: buffer.toString('base64'),
      };
    }
    return attachment;
  }

  private toDescriptor(record: ArtifactRecord): ArtifactDescriptor {
    return {
      id: record.id,
      kind: record.kind,
      mimeType: record.mimeType,
      filename: record.filename,
      sizeBytes: record.sizeBytes,
      createdAt: record.createdAt,
      ...(typeof record.expiresAt === 'number' ? { expiresAt: record.expiresAt } : {}),
      ...(typeof record.sourceUri === 'string' ? { sourceUri: record.sourceUri } : {}),
      acquisitionMode: record.acquisitionMode,
      fetchMode: record.fetchMode,
      metadata: record.metadata,
    };
  }

  private loadExisting(): void {
    if (!existsSync(this.rootDir)) return;
    for (const entry of readdirSync(this.rootDir)) {
      if (!entry.endsWith('.json')) continue;
      this.#importEntry(entry);
    }
    this.#reclaimOrphanContent();
  }

  /** One metadata file of the root taken into this store's records, as at load; false when it is not a live artifact. */
  #importEntry(entry: string): boolean {
    const metadataPath = join(this.rootDir, entry);
    try {
      const metadataStamp = this.storageOwner.importedStamp(metadataPath);
      const parsed = freezeArtifactRecord(normalizeExistingRecord(JSON.parse(readFileSync(metadataPath, 'utf-8')) as ArtifactRecord));
      this.storageOwner.assertImported(metadataPath, metadataStamp);
      if (!parsed?.id || typeof parsed.contentPath !== 'string' || !existsSync(parsed.contentPath)) {
        if (parsed?.id && !existsSync(join(this.rootDir, `${entry.slice(0, -5)}.data`))) this.#reclaimOrphanMetadata(entry);
        return false;
      }
      if (parsed.id !== entry.slice(0, -5) || resolve(parsed.contentPath) !== join(this.rootDir, `${parsed.id}.data`)
        || typeof parsed.metadataPath !== 'string' || resolve(parsed.metadataPath) !== metadataPath) throw new Error('Artifact metadata does not own this file pair');
      const files = Object.freeze({ content: this.storageOwner.importedStamp(parsed.contentPath), metadata: metadataStamp });
      nativeApply(nativeMapSet, this.recordFiles, [parsed.id, files]);
      if (typeof parsed.expiresAt === 'number' && parsed.expiresAt <= Date.now()) {
        this.#removeRecordFiles(parsed);
        return false;
      }
      nativeApply(nativeWeakSet, this.#originalOwner.entries, [parsed, files]);
      nativeApply(nativeMapSet, this.records, [parsed.id, parsed]);
      return true;
    } catch (error) {
      logger.warn('[artifacts] skipping unreadable artifact metadata', {
        path: metadataPath,
        error: summarizeError(error),
      });
      return false;
    }
  }

  /**
   * An artifact another process saved into this same root (the daemon, through its `artifacts.save` capability) taken
   * into this store's records, so this process reads it as its own. Null when no live artifact has that id there.
   */
  takeUp(id: string): ArtifactDescriptor | null {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
    const known = this.liveRecord(id);
    if (known) return this.toDescriptor(known);
    return this.#importEntry(`${id}.json`) ? this.get(id) : null;
  }

  /**
   * How a new artifact is saved instead of written here: a terminal program routes every save of its turns through the
   * daemon's `artifacts.save` capability, so the daemon's store holds it and announces it (an open Artifacts list follows
   * with no key), then takes it up (`takeUp`). Set once by the program; the daemon sets none.
   */
  routeCreate(route: (input: ArtifactCreateInput) => Promise<ArtifactDescriptor>): void {
    this.#createRoute = route;
  }

  #createRoute: ((input: ArtifactCreateInput) => Promise<ArtifactDescriptor>) | undefined;

  /**
   * Remove a metadata file whose content file is gone, once it has sat idle for
   * a day (a write in progress in another process sharing this root has content
   * first, so a pair this old is broken for good). Such a file otherwise stays
   * on disk forever, since load skips it.
   */
  #reclaimOrphanMetadata(entry: string, now = Date.now()): void {
    if (!/^artifact-[A-Za-z0-9-]+\.json$/.test(entry)) return;
    const path = join(this.rootDir, entry);
    try {
      const info = lstatSync(path);
      if (!info.isFile() || info.nlink !== 1 || now - info.mtimeMs < ORPHAN_ARTIFACT_CONTENT_AGE_MS) return;
      unlinkSync(path);
      logger.info('[artifacts] removed metadata whose content is missing', { path });
    } catch (error) {
      logger.warn('[artifacts] could not remove metadata whose content is missing', { path, error: summarizeError(error) });
    }
  }

  /**
   * Remove content spools a crashed write left without metadata. A spool is
   * only touched once it has been idle for a day, so a write still streaming
   * in another process sharing this root is never cut short.
   */
  #reclaimOrphanContent(now = Date.now()): void {
    for (const entry of readdirSync(this.rootDir)) {
      if (!/^artifact-[A-Za-z0-9-]+\.data$/.test(entry) || existsSync(join(this.rootDir, `${entry.slice(0, -5)}.json`))) continue;
      const path = join(this.rootDir, entry);
      try {
        const info = lstatSync(path);
        if (!info.isFile() || info.nlink !== 1 || now - info.mtimeMs < ORPHAN_ARTIFACT_CONTENT_AGE_MS) continue;
        unlinkSync(path);
        logger.info('[artifacts] removed content left by an interrupted write', { path });
      } catch (error) {
        logger.warn('[artifacts] could not remove content left by an interrupted write', { path, error: summarizeError(error) });
      }
    }
  }

  /**
   * Sweep the whole store at most once per {@link PRUNE_INTERVAL_MS}, from a
   * listing or a write. One `stat` per stored artifact is paid by a list or a
   * write now and then (otherwise one integer compare), never by a lookup; a
   * lookup checks only its own record's expiry.
   */
  private pruneExpired(now = Date.now()): void {
    if (now - this.lastPrunedAt < PRUNE_INTERVAL_MS) return;
    this.lastPrunedAt = now;
    for (const record of this.records.values()) {
      // Another process sharing this root may have removed the files; a record
      // with no content behind it is dropped rather than listed forever.
      if ((typeof record.expiresAt === 'number' && record.expiresAt <= now) || !existsSync(record.contentPath)) {
        this.#removeRecordFiles(record);
      }
    }
  }

  #removeRecordFiles(record: ArtifactRecord): boolean {
    const owner = this.#originalOwner, files = nativeApply(nativeMapGet, owner.files, [record.id]) as { readonly content: string; readonly metadata: string } | undefined;
    try {
      if (!files) throw new Error('Artifact original file ownership is unavailable');
      const contentPath = assertWithinArtifactRoot(this.rootDir, record.contentPath, 'Artifact content deletion path');
      const metadataPath = assertWithinArtifactRoot(this.rootDir, record.metadataPath, 'Artifact metadata deletion path');
      // A file already gone (removed by another process) needs no unlink; one
      // still present must be the exact file this store imported.
      const contentPresent = leafPresent(contentPath), metadataPresent = leafPresent(metadataPath);
      if (contentPresent) this.storageOwner.assertImported(record.contentPath, files.content);
      if (metadataPresent) this.storageOwner.assertImported(record.metadataPath, files.metadata);
      if (contentPresent) { this.storageOwner.assertImported(contentPath, files.content); unlinkSync(contentPath); }
      if (metadataPresent) { this.storageOwner.assertImported(metadataPath, files.metadata); unlinkSync(metadataPath); }
      nativeApply(nativeMapDelete, owner.records, [record.id]); nativeApply(nativeMapDelete, owner.files, [record.id]); return true;
    } catch (error) {
      logger.warn('[artifacts] failed to prune expired artifact files', {
        artifactId: record.id,
        error: summarizeError(error),
      });
      return false;
    }
  }

  private async resolveInput(
    input: ArtifactCreateInput,
    intent: {
      acquisitionMode: ArtifactAcquisitionMode;
      fetchMode: ArtifactFetchMode;
      allowPrivateHosts: boolean;
    },
    signal?: AbortSignal,
  ): Promise<ResolvedArtifactInput> {
    signal?.throwIfAborted();
    if (typeof input.dataBase64 === 'string') {
      const filename = sanitizeArtifactFilename(input.filename, 'artifact');
      return {
        buffer: Buffer.from(input.dataBase64, 'base64'),
        mimeType: normalizeMimeType(input.mimeType, filename),
        filename,
        ...(typeof input.sourceUri === 'string' && input.sourceUri.trim().length > 0 ? { sourceUri: input.sourceUri.trim() } : {}),
      };
    }
    if (typeof input.text === 'string') {
      const filename = sanitizeArtifactFilename(input.filename, 'artifact.txt');
      return {
        buffer: Buffer.from(input.text, 'utf-8'),
        mimeType: normalizeMimeType(input.mimeType ?? guessMimeType(filename) ?? 'text/plain', filename),
        filename,
        ...(typeof input.sourceUri === 'string' && input.sourceUri.trim().length > 0 ? { sourceUri: input.sourceUri.trim() } : {}),
      };
    }
    if (typeof input.path === 'string' && input.path.trim().length > 0) {
      const normalizedPath = input.path.trim();
      const filename = sanitizeArtifactFilename(input.filename ?? basename(normalizedPath), 'artifact');
      let mimeType = input.mimeType;
      if (!mimeType) {
        const bunType = Bun.file(normalizedPath).type;
        mimeType = bunType && bunType.trim().length > 0 ? bunType : guessMimeType(filename);
      }
      const fileStat = await stat(normalizedPath).catch((error: unknown) => {
        const code = (error as { readonly code?: unknown } | null)?.code;
        // A path the caller named that is missing or not a file is theirs to fix; any other stat failure is the host's.
        if (code === 'ENOENT' || code === 'ENOTDIR') throw Object.assign(new Error(`Artifact path not found: ${normalizedPath}`), { status: 400 });
        throw error;
      });
      const maxBytes = this.getMaxBytes();
      if (fileStat.size > maxBytes) {
        throw Object.assign(new Error(`Artifact exceeds the ${maxBytes}-byte limit.`), { status: 400 });
      }
      return {
        stream: createReadStream(normalizedPath),
        sizeBytes: fileStat.size,
        mimeType: normalizeMimeType(mimeType ?? 'application/octet-stream', filename),
        filename,
        ...(typeof input.sourceUri === 'string' && input.sourceUri.trim().length > 0 ? { sourceUri: input.sourceUri.trim() } : {}),
      };
    }
    if (typeof input.uri === 'string' && input.uri.trim().length > 0) {
      return this.resolveRemoteInput(input.uri.trim(), input.mimeType, input.filename, intent.fetchMode, intent.allowPrivateHosts, signal);
    }
    throw Object.assign(new Error('Artifact input requires dataBase64, text, path, or uri'), { status: 400 });
  }

  private async resolveRemoteInput(
    uri: string,
    mimeTypeOverride?: string,
    filenameOverride?: string,
    fetchMode: ArtifactFetchMode = 'public-only',
    allowPrivateHosts = false,
    signal?: AbortSignal,
  ): Promise<ResolvedArtifactInput> {
    const parsed = URL.canParse(uri)
      ? new URL(uri)
      : (() => { throw Object.assign(new Error(`Artifact URI is not a valid URL: ${uri}`), { status: 400 }); })();
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw Object.assign(new Error(`Unsupported artifact URI scheme: ${parsed.protocol}`), { status: 400 });
    }
    assertNoEncodedIpHost(uri, parsed);

    let currentUrl = parsed;
    let sawPublicHop = false;
    for (let redirectCount = 0; redirectCount < 5; redirectCount += 1) {
      if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
        throw Object.assign(new Error(`Unsupported artifact URI scheme: ${currentUrl.protocol}`), { status: 400 });
      }
      if (currentUrl.username || currentUrl.password) {
        throw Object.assign(
          new Error('Artifact URI blocked by SSRF policy: URL must not include credentials'),
          { status: 400, code: 'DESTINATION_REFUSED' },
        );
      }
      const current = currentUrl.toString();
      const effectiveMode: ArtifactFetchMode = fetchMode === 'allow-private-hosts' && !sawPublicHop
        ? 'allow-private-hosts'
        : 'public-only';
      if (allowPrivateHosts && !this.allowsPrivateHostFetches()) {
        throw Object.assign(new Error('Private-host remote artifact fetches are disabled by config.'), { status: 400 });
      }
      this.assertRemoteHostAllowed(current, effectiveMode);
      const timeoutSignal = AbortSignal.timeout(REMOTE_ARTIFACT_FETCH_TIMEOUT_MS);
      const hopSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const init: RequestInit = { method: 'GET', redirect: 'manual', signal: hopSignal };
      // Public-only (and any redirect after a public origin): every DNS answer
      // must be public. In allow-private-hosts mode, DNS answers are still
      // resolved, pinned, and refused for cloud metadata, link-local,
      // unspecified, multicast, or reserved ranges.
      let addresses: readonly ResolvedAddress[];
      if (effectiveMode === 'public-only') {
        addresses = (await this.checkPublicDestination(current, hopSignal)).addresses;
        sawPublicHop = true;
      } else {
        const resolved = await this.checkPrivateAllowedDestination(currentUrl, hopSignal);
        addresses = resolved.addresses;
        if (resolved.isPublic) sawPublicHop = true;
      }
      const response = await pinnedFetch(current, init, addresses);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        if (!location) throw new Error(`Artifact URI redirect missing location header: ${current}`);
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw Object.assign(new Error(`Artifact URI redirect pointed to an invalid URL: ${current}`), { status: 400 });
        }
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          throw Object.assign(new Error(`Unsupported artifact URI redirect scheme: ${nextUrl.protocol}`), { status: 400 });
        }
        const sanitizedLocation = trimC0AndSpace(location).replace(/[\t\r\n]/g, '');
        const schemeMatch = /^(https?):([\/\\]*)/i.exec(sanitizedLocation);
        if (schemeMatch) {
          const targetScheme = `${schemeMatch[1]!.toLowerCase()}:`;
          const slashes = schemeMatch[2]!;
          if (slashes.length >= 2 || targetScheme !== currentUrl.protocol) {
            assertNoEncodedIpHost(sanitizedLocation, nextUrl);
          }
        } else if (/^[\/\\]{2}/.test(sanitizedLocation)) {
          assertNoEncodedIpHost(`${currentUrl.protocol}//${sanitizedLocation.replace(/^[\/\\]+/, '')}`, nextUrl);
        }
        currentUrl = nextUrl;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Artifact URI fetch failed (${response.status}) for ${current}`);
      }
      const maxBytes = this.getMaxBytes();
      let contentLength: number | undefined;
      if (!response.headers.has('transfer-encoding')) {
        const rawLength = response.headers.get('content-length')?.trim();
        if (rawLength && /^\d+$/.test(rawLength)) {
          const parsedLength = Number(rawLength);
          if (!Number.isSafeInteger(parsedLength) || parsedLength > maxBytes) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`Remote artifact exceeds the ${maxBytes}-byte limit.`);
          }
          contentLength = parsedLength;
        }
      }
      const filename = sanitizeArtifactFilename(
        filenameOverride
          ?? this.filenameFromContentDisposition(response.headers.get('content-disposition'))
          ?? filenameFromUrl(current),
        'artifact',
      );
      if (!response.body) {
        const arrayBuffer = await response.arrayBuffer();
        if (arrayBuffer.byteLength > maxBytes) {
          throw new Error(`Remote artifact exceeds the ${maxBytes}-byte limit.`);
        }
        return {
          buffer: Buffer.from(arrayBuffer),
          mimeType: normalizeMimeType(mimeTypeOverride ?? response.headers.get('content-type') ?? undefined, filename),
          filename,
          sourceUri: current,
        };
      }
      return {
        stream: response.body,
        ...(contentLength !== undefined ? { sizeBytes: contentLength } : {}),
        mimeType: normalizeMimeType(mimeTypeOverride ?? response.headers.get('content-type') ?? undefined, filename),
        filename,
        sourceUri: current,
      };
    }
    throw new Error(`Artifact URI exceeded redirect limit: ${uri}`);
  }

  private filenameFromContentDisposition(header: string | null): string | undefined {
    if (!header) return undefined;
    const match = header.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i);
    if (!match?.[1]) return undefined;
    try {
      return decodeURIComponent(match[1].replace(/^"|"$/g, ''));
    } catch (err) {
      logger.warn('filenameFromContentDisposition: failed to decode URI component', { error: summarizeError(err) });
      return match[1].replace(/^"|"$/g, '');
    }
  }

  /** Resolve a public-only hop's host and check every answer; a refusal is the caller's 400. */
  private async checkPublicDestination(uri: string, signal: AbortSignal | undefined): Promise<CheckedDestination> {
    try {
      return await checkDestination(uri, 'artifact-fetch', { ...(signal ? { signal } : {}) });
    } catch (error) {
      if (error instanceof DestinationRefusedError) {
        throw Object.assign(new Error(`Artifact URI blocked by SSRF policy: ${error.message.replace(/^Request blocked: /, '')}. ${error.next}`), { status: 400, code: error.code });
      }
      throw error;
    }
  }

  /** Resolve an allow-private-hosts hop, refusing cloud metadata, link-local, unspecified, multicast, and reserved addresses. */
  private async checkPrivateAllowedDestination(
    parsed: URL,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly addresses: readonly ResolvedAddress[]; readonly isPublic: boolean }> {
    if (parsed.username || parsed.password) {
      throw Object.assign(
        new Error('Artifact URI blocked by SSRF policy: URL must not include credentials'),
        { status: 400, code: 'DESTINATION_REFUSED' },
      );
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    signal?.throwIfAborted();
    let answers: readonly ResolvedAddress[];
    const ipFamily = isIP(host);
    if (ipFamily !== 0) {
      answers = [{ address: host, family: ipFamily }];
    } else {
      try {
        answers = await systemResolver(host);
      } catch (error) {
        throw Object.assign(
          new Error(`Artifact URI host "${host}" did not resolve (${error instanceof Error ? error.message : String(error)})`),
          { status: 400, code: 'DESTINATION_REFUSED' },
        );
      }
    }
    if (answers.length === 0) {
      throw Object.assign(
        new Error(`Artifact URI host "${host}" resolved to no address`),
        { status: 400, code: 'DESTINATION_REFUSED' },
      );
    }
    let allPublic = true;
    for (const answer of answers) {
      const range = classifyResolvedAddress(answer.address);
      if (range === null) continue;
      allPublic = false;
      if (isCloudMetadataAddress(answer.address) || !PRIVATE_ARTIFACT_ALLOWED_RANGES.has(range)) {
        const effectiveRange = isCloudMetadataAddress(answer.address) ? 'metadata' : range;
        throw Object.assign(
          new Error(`Artifact URI blocked by SSRF policy: host "${host}" resolves to ${answer.address}, a ${effectiveRange} address`),
          { status: 400, code: 'DESTINATION_REFUSED' },
        );
      }
    }
    return { addresses: answers, isPublic: allPublic };
  }

  private assertRemoteHostAllowed(uri: string, fetchMode: ArtifactFetchMode): void {
    const hostname = extractHostname(uri);
    if (!hostname) {
      throw Object.assign(new Error(`Could not resolve artifact URI host: ${uri}`), { status: 400 });
    }
    const result = classifyHostTrustTier(hostname, {
      trustedHosts: [...this.trustedHosts],
      blockedHosts: [...this.blockedHosts],
    });
    const allowPrivateHosts = fetchMode === 'allow-private-hosts';
    if (result.tier === 'blocked') {
      if (!allowPrivateHosts || !result.isSsrf) {
        throw Object.assign(new Error(`Artifact URI blocked by SSRF policy: ${result.reason}`), { status: 400 });
      }
      const bare = stripTrailingDots(hostname.toLowerCase().replace(/^\[|\]$/g, ''));
      if (isIP(bare) === 0) {
        // Encoded IP bypasses or other non-literal SSRF blocks are never allowed.
        throw Object.assign(new Error(`Artifact URI blocked by SSRF policy: ${result.reason}`), { status: 400 });
      }
      const range = classifyResolvedAddress(bare);
      if (isCloudMetadataAddress(bare) || (range !== null && !PRIVATE_ARTIFACT_ALLOWED_RANGES.has(range))) {
        throw Object.assign(new Error(`Artifact URI blocked by SSRF policy: ${result.reason}`), { status: 400 });
      }
    }
    // A loopback host is not a public host: 'public-only' refuses it, and
    // only 'allow-private-hosts' lets the store reach this machine.
    if (result.tier === 'localhost' && !allowPrivateHosts) {
      throw Object.assign(new Error(`Artifact URI blocked by SSRF policy: ${result.reason}`), { status: 400 });
    }
  }
}
