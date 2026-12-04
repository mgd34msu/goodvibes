import { tryAcquireCrossProcessLock } from '../workspace/checkpoint/cross-process-lock.js';
import { withVerifiedUpdateStage, type VerifiedUpdateStage, type VerifiedUpdateMember } from './verified-update-stage.js';
export { verifiedUpdateStageMembers } from './verified-update-stage.js';
export type { VerifiedUpdateStage, VerifiedUpdateMember } from './verified-update-stage.js';
export { applySuiteUpdate, assertSuiteUpdateCurrent, rollbackSuiteUpdate, configuredSuiteWebuiDirectory, retainSuiteUpdateConfiguration, installedSuiteNeedsRepair, suiteUpdateRequiresRecovery, SuiteUpdateRecoveryError, SuiteUpdatePreparationError } from './suite-update.js';
export type { SuiteUpdateOptions, SuiteUpdateResult, SuiteRollbackOptions, SuiteUpdateConfigurationSource } from './suite-update.js';
export { resolveSuiteUpdatePlan } from './suite-update-plan.js';
export type { SuiteUpdatePlan, SuiteProgram } from './suite-update-plan.js';
export { createInstalledReaderCohort } from './native-reader-cohort.js';
export { isCompiledBunModuleUrl } from '../utils/bun-module.js';
export { parseClientReaderArtifact, clientReaderAsset, clientReaderPayloadPaths, clientReaderMemberPath, clientReaderMemberAsset, assertClientReaderPayload } from './client-reader-artifact.js';
export { RELEASE_EVIDENCE_PRODUCT_IDS, TUI_RELEASE_EVIDENCE_ID, AGENT_RELEASE_EVIDENCE_ID, DAEMON_RELEASE_EVIDENCE_ID } from './native-cohort-table.js';
export type { ReleaseEvidenceProductId } from './native-cohort-table.js';
import { DAEMON_RELEASE_EVIDENCE_ID } from './native-cohort-table.js';
export { resolveDarwinDaemonTargets, inspectDarwinDaemonInstallation } from './darwin-daemon-installation.js';
export type { DarwinDaemonInstallation, DarwinDaemonSqliteOwner } from './darwin-daemon-installation.js';
export { resolveDaemonUpdateTargets, inspectDaemonUpdateInstallation } from './daemon-update-installation.js';
export type { ClientReaderArtifact, ClientReaderPackage, ClientReaderTarget } from './client-reader-artifact.js';
export { assertStagedClientReaderCompatible } from './client-reader-update.js';
export { admitInstalledClientDataWriter, installedReaderCommand, InstallReaderUsageError, INSTALL_READER_CHECK_RESULT } from './installed-client-data-writer.js';
export type { InstalledClientDataOptions } from './installed-client-data-writer.js';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
/**
 * Verified binary updates with owned staging and compensating cohort renames.
 * Individual same-filesystem renames are atomic; the cohort and the brief gap
 * between parking and replacing a live file are NOT filesystem-wide atomic.
 * Failed commits restore their prior state or retain an explicit recovery fence.
 * A crashed update whose claims are the only thing left is released by the next
 * update (releaseAbandonedUpdateClaim); anything partial is retained for
 * inspection. This is not a power-loss durable journal or a guarantee against
 * unrelated writers.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, openSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { captureUpdateFileIo, createOwnedNativeUpdateFile, createUpdateDownloadDirectory, digestUpdateFile, retainNativeUpdateDirectory, observesUpdateFiles, realUpdateFileIo, releaseAbandonedUpdateClaim, updatePayloadBytes, UPDATE_CLAIM_SUFFIX, UPDATE_TRANSIENT_SLOT_SUFFIXES, type OwnedNativeUpdateFile, type NativeUpdateDirectoryOwner, type UpdateFileIo, type UpdatePayload } from './update-file-io.js';
export { captureUpdateFileIo, realUpdateFileIo, releaseAbandonedUpdateClaim, retainNativeUpdateDirectory, UPDATE_TRANSACTION_SUFFIXES, type NativeUpdateDirectoryOwner, type UpdateFileIo } from './update-file-io.js';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { runProcess } from '../utils/process-runner.js';
import { formatReceiptTime } from '../daemon/receipts.js';
import { compareSemanticVersions, parseSemanticVersion } from './semantic-version.js';
import { assertDaemonNativePayloadPins, createDaemonNativeRenameGuard, inspectDaemonNativeInstallation, parseDaemonCiArtifact, resolveDaemonNativeTargets, retainDaemonNativeFiles, type DaemonNativeTarget, type DaemonNativeRenameGuard, type DaemonPreviousReader, type DaemonInstallationReceipt, type DaemonCiArtifact } from './daemon-native-cohort.js';
import { assertNativeReaderCompatible, NATIVE_READER_REQUIREMENT_FILE, NATIVE_PREVIOUS_READER_RECEIPT_FORMAT, parseNativeReaderCapabilities, type NativeReaderCapabilities } from './native-reader-compatibility.js';
export { DAEMON_NATIVE_TARGETS, DAEMON_INSTALLATION_RECEIPT, assertDaemonNativePayloadBytes, assertDaemonNativePayloadPins, inspectDaemonNativeInstallation,
  parseDaemonCiArtifact, parseDaemonInstallationReceipt, resolveDaemonInstallationReaders, resolveDaemonNativePayloads, resolveDaemonNativeTargets, retainDaemonNativeFiles,
  type DaemonNativeTarget, type DaemonNativePayload, type DaemonArtifactSource, type DaemonCiArtifact, type DaemonInstallationReceipt, type DaemonPreviousReader } from './daemon-native-cohort.js';
export { createNativeDataWriteOwner, assertNativeReaderCompatible, nativeReaderCapabilities, parseNativeReaderCapabilities, NativeDataCompatibilityError, NATIVE_READER_REQUIREMENT_FILE } from './native-reader-compatibility.js';
export type { NativeDataFormat, NativeDataWriteOwner, AdmittedNativeDataPublisher, NativeReaderCapabilities } from './native-reader-compatibility.js';

/**
 * The cadence half of the same mechanism, re-exported here so every consumer
 * reaches "when to look" and "what to do when something is found" through one
 * module instead of two competing update stories. See update-schedule.ts.
 */
export {
  BOOT_SETTLE_CHECK_DELAY_MS,
  DEFAULT_UPDATE_BUSY_RETRY_MS,
  DEFAULT_UPDATE_CHECK_INTERVAL_MS,
  PeriodicUpdateLoop,
  type PeriodicCheckOutcome,
  type PeriodicUpdateLoopOptions,
} from './update-schedule.js';

// ---------------------------------------------------------------------------
// Version + release-tag logic
// ---------------------------------------------------------------------------

export function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, '');
}

/** SemVer precedence, retaining the historical short-core `1.2` == `1.2.0` form. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const parse = (raw: string) => {
    const normalized = normalizeVersion(raw);
    const padded = normalized.replace(/^(\d+(?:\.\d+)?)(?=[-+]|$)/, (core) => core + (core.includes('.') ? '.0' : '.0.0'));
    const parsed = parseSemanticVersion(padded);
    if (!parsed) throw new Error(`invalid update version: ${raw}`);
    return parsed;
  };
  return compareSemanticVersions(parse(a), parse(b));
}

/** Extract only a valid SemVer tag from a releases/tag path, never a login page. */
export function parseReleaseTagFromLocation(location: string | null | undefined): string | null {
  if (!location) return null;
  try {
    const url = new URL(location, 'https://release.invalid');
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    const match = /\/releases\/tag\/([^/]+)\/?$/.exec(url.pathname);
    const tag = match?.[1];
    return tag && parseSemanticVersion(normalizeVersion(tag)) ? tag : null;
  } catch {
    return null;
  }
}

/** Minimal fetch shape; injected implementations must not make filesystem changes. */
export interface UpdateFetchLike {
  (url: string, init?: { method?: string; redirect?: 'manual' | 'follow' | 'error'; signal?: AbortSignal }): Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly url: string;
    readonly headers: { get(name: string): string | null };
    /** The body as it arrives; release files are read from it in pieces and never held whole. */
    readonly body?: ReadableStream<Uint8Array> | null;
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
  }>;
}

/**
 * An update runs until it finishes, the release server or the connection fails
 * (an error status, a closed or reset connection, a transfer the transport
 * itself gives up on), the caller cancels it through `signal`, or the program
 * stops. No clock ends it: a slow connection is not a failed update.
 */
export interface UpdateRequestOptions {
  readonly signal?: AbortSignal;
  /**
   * Told the size of each piece of a release file as it arrives, and the
   * file's whole size when the server sent one, so a long download can show
   * its progress.
   */
  readonly onReceived?: ((assetName: string, bytes: number, totalBytes?: number) => void) | undefined;
}

/** End even injected fetch/body implementations that ignore AbortSignal when the caller cancels. */
export async function withUpdateCancellation<T>(options: UpdateRequestOptions, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason ?? new Error('update cancelled'));
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener('abort', abort, { once: true });
  let rejectAbort: (() => void) | undefined;
  try {
    controller.signal.throwIfAborted();
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_resolve, reject) => {
        rejectAbort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', rejectAbort, { once: true });
        if (controller.signal.aborted) rejectAbort();
      }),
    ]);
  } finally {
    options.signal?.removeEventListener('abort', abort);
    if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort);
    // Release a native transport/body left unread after a rejected response,
    // and stop any adapter that is still completing after losing the race.
    controller.abort(new Error('update request scope ended'));
  }
}

/** Validate a manual latest redirect against the caller's exact origin/repository. */
export async function resolveLatestReleaseTag(
  fetchImpl: UpdateFetchLike,
  releasesLatestUrl: string,
  options: UpdateRequestOptions = {},
): Promise<string> {
  const latest = new URL(releasesLatestUrl);
  if (!['https:', 'http:'].includes(latest.protocol) || latest.username || latest.password || latest.search || latest.hash
    || !latest.pathname.endsWith('/releases/latest')) throw new Error('invalid releases/latest URL');
  return await withUpdateCancellation(options, async (signal) => {
    const response = await fetchImpl(releasesLatestUrl, { method: 'HEAD', redirect: 'manual', signal });
    signal.throwIfAborted();
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location || response.url !== releasesLatestUrl) {
      throw new Error(`could not resolve the latest release tag from ${releasesLatestUrl} (expected manual release redirect; status ${response.status})`);
    }
    const redirected = new URL(location, latest);
    const tag = parseReleaseTagFromLocation(redirected.href);
    const prefix = latest.pathname.slice(0, -'latest'.length) + 'tag/';
    if (!tag || redirected.origin !== latest.origin || redirected.pathname !== `${prefix}${tag}`) {
      throw new Error('could not resolve the latest release tag: untrusted or malformed release redirect');
    }
    return tag;
  });
}

// ---------------------------------------------------------------------------
// Release-artifact naming + checksum verification
// ---------------------------------------------------------------------------

export const CHECKSUM_MANIFEST_NAME = 'SHA256SUMS.txt';

export interface ReleaseArtifactNames {
  readonly app: string;
  readonly daemon: string;
}

/** Release-asset platform tag as used in artifact filenames ("linux" | "macos"). */
const PLATFORM_TAGS: Record<string, string> = {
  linux: 'linux',
  darwin: 'macos',
};

export function resolveArtifactNames(platform: string, arch: string): ReleaseArtifactNames | null {
  const platformTag = PLATFORM_TAGS[platform];
  if (!platformTag || (arch !== 'x64' && arch !== 'arm64')) {
    return null;
  }
  const suffix = `${platformTag}-${arch}`;
  return {
    app: `goodvibes-${suffix}`,
    daemon: `goodvibes-daemon-${suffix}`,
  };
}

export interface SqliteVecAsset {
  /** Release asset filename, e.g. `sqlite-vec-linux-x64.so`. */
  readonly assetName: string;
  /** Directory name the loader resolves, e.g. `sqlite-vec-linux-x64`. */
  readonly dirName: string;
  /** File the loader opens inside that directory, e.g. `vec0.so`. */
  readonly fileName: string;
}

/**
 * Names the sqlite-vec native addon for a platform/arch. Unlike the binaries
 * (whose release tag maps darwin to "macos"), the addon keeps the Node-style
 * platform tag because that is exactly what the extension loader resolves at
 * `<execDir>/lib/sqlite-vec-<platform>-<arch>/vec0.<suffix>`.
 */
export function resolveSqliteVecAsset(platform: string, arch: string): SqliteVecAsset | null {
  if ((platform !== 'linux' && platform !== 'darwin') || (arch !== 'x64' && arch !== 'arm64')) {
    return null;
  }
  const suffix = platform === 'darwin' ? 'dylib' : 'so';
  const dirName = `sqlite-vec-${platform}-${arch}`;
  return {
    assetName: `${dirName}.${suffix}`,
    dirName,
    fileName: `vec0.${suffix}`,
  };
}

export function sha256(buffer: Buffer | Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export function parseChecksumFile(contents: string): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (!match) continue;
    const name = match[2]!;
    const digest = match[1]!.toLowerCase();
    if (checksums.has(name) && checksums.get(name) !== digest) throw new Error(`conflicting checksum entries for ${name}`);
    checksums.set(name, digest);
  }
  return checksums;
}

/** Require a manifest pin before fetching or hashing an artifact. */
export function requireChecksum(
  artifactName: string,
  expected: string | undefined,
  manifestName: string = CHECKSUM_MANIFEST_NAME,
): string {
  if (expected === undefined) {
    throw new Error(`no checksum entry for ${artifactName} in ${manifestName}, refusing to install an unverified binary`);
  }
  return expected;
}

/**
 * Verify a downloaded artifact's checksum against the parsed manifest.
 * An artifact with no entry in the manifest is a hard failure, identical
 * in severity to a mismatching entry, never treated as "unverifiable, so
 * skip the check". Throws naming the artifact and the manifest.
 */
export function verifyChecksum(
  artifactName: string,
  actual: string,
  expected: string | undefined,
  manifestName: string = CHECKSUM_MANIFEST_NAME,
): void {
  requireChecksum(artifactName, expected, manifestName);
  if (expected !== actual) {
    throw new Error(`checksum mismatch for ${artifactName}: expected ${expected}, got ${actual}`);
  }
}

/** A release file downloaded to the update's private directory, with the digest of the bytes that arrived. */
export interface DownloadedUpdateFile {
  readonly file: string;
  readonly size: number;
  readonly sha256: string;
}

/**
 * Write a response body to `file` piece by piece as it arrives, hashing it on
 * the way, so memory holds one piece at a time whatever the file's size. The
 * transfer ends when the body ends, the connection fails, or `signal` aborts.
 */
async function downloadToFile(
  response: Awaited<ReturnType<UpdateFetchLike>>, file: string, assetName: string, signal: AbortSignal,
  onReceived: UpdateRequestOptions['onReceived'],
): Promise<DownloadedUpdateFile> {
  const body = response.body;
  if (!body) throw new Error(`the download of ${assetName} has no body`);
  const reader = body.getReader();
  const fd = openSync(file, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  const hash = createHash('sha256');
  const declared = Number(response.headers.get('content-length') ?? '');
  const totalBytes = Number.isSafeInteger(declared) && declared > 0 ? declared : undefined;
  let size = 0, finished = false;
  try {
    for (let piece = await reader.read(); !piece.done; piece = await reader.read()) {
      signal.throwIfAborted();
      const bytes = piece.value;
      hash.update(bytes);
      for (let offset = 0; offset < bytes.byteLength;) offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
      size += bytes.byteLength;
      if (totalBytes === undefined) onReceived?.(assetName, bytes.byteLength);
      else onReceived?.(assetName, bytes.byteLength, totalBytes);
    }
    finished = true;
  } finally {
    closeSync(fd);
    if (!finished) await reader.cancel().catch(() => undefined);
  }
  signal.throwIfAborted();
  return { file, size, sha256: hash.digest('hex') };
}

// ---------------------------------------------------------------------------
// Owned staging, reversible cohort commit, and kept-previous rollback
// ---------------------------------------------------------------------------

export const PREVIOUS_FILE_SUFFIX = '.previous';

export interface UpdateTarget {
  readonly label: string;
  /** Absolute, normalized install path. */
  readonly path: string;
  readonly assetName: string;
  readonly executable: boolean;
}

export interface UpdateTransactionReceipt {
  readonly operation: 'update' | 'rollback';
  readonly phase: 'claim' | 'stage' | 'admission' | 'commit' | 'cleanup';
  /** True only if the complete requested cohort reached its new state. */
  readonly committed: boolean;
  readonly recoveryRequired: boolean;
  readonly targets: readonly string[];
  /** Owned paths retained for inspection; never automatically overwrite these. */
  readonly recoveryPaths: readonly string[];
  readonly recoveryErrors: readonly string[];
}

/**
 * Another live process (an installer, a CLI or TUI apply, a second daemon)
 * holds the installation's transaction claim. Nothing was changed; the
 * attempt is retryable, unlike a claim left by a process that died.
 */
export class UpdateTransactionContendedError extends Error {
  constructor(readonly holderPid: number, readonly startedAt: number) {
    super(`another goodvibes update or install (process ${holderPid}, started ${formatReceiptTime(startedAt)}) holds the installation;`
      + ' this attempt changed nothing and can be retried once it finishes.');
    this.name = 'UpdateTransactionContendedError';
  }
}

const TRANSIENT_SLOT_SUFFIXES = UPDATE_TRANSIENT_SLOT_SUFFIXES;
const CLAIM_SUFFIX = UPDATE_CLAIM_SUFFIX;

/**
 * One operator-facing sentence for a fenced transaction: which retained files
 * exist, and the one action that is safe. Fences are never removed
 * automatically; this only tells a person when removing them by hand is safe.
 */
export function describeTransactionRecovery(receipt: UpdateTransactionReceipt): string {
  const paths = receipt.recoveryPaths;
  if (paths.length === 0) return 'Inspect the installation directory before retrying.';
  const listed = `Retained files: ${paths.join(', ')}.`;
  const transient = paths.some(path => TRANSIENT_SLOT_SUFFIXES.some(suffix => path.endsWith(suffix)));
  const claims = paths.filter(path => path.endsWith(CLAIM_SUFFIX));
  if (!receipt.committed && receipt.phase === 'claim' && receipt.recoveryErrors.length === 0 && !transient && claims.length > 0) {
    // A claim this attempt could not take and could not release (see
    // releaseAbandonedUpdateClaim): a fence left by a failed update, a
    // rollback, or a holder that may still run. A rollback exchanges target
    // by target with no slot between them, so nothing on disk says how far it got.
    return `${listed} An earlier update, rollback or install stopped while holding the installation and its claim could not be released automatically.`
      + ' Check that no goodvibes install or update is running and that each program reports the version you expect (--version);'
      + ` then remove ${claims.join(', ')} and re-run the installer, which puts one complete version in place.`;
  }
  return `${listed} Inspect them before retrying; never remove a .update-transaction file while a .update-download, .update-previous or .rollback-exchange file remains beside its target.`;
}

/** How long a claim held by a live process counts as an update in progress rather than one that hung or whose pid was reused. */
const CLAIM_CONTENTION_WINDOW_MS = 10 * 60 * 1000;

/** The live process holding a claim written by this module, or null when the claim is stale, foreign or unreadable. */
function liveClaimHolder(path: string, io: UpdateFileIo): { readonly pid: number; readonly startedAt: number } | null {
  try {
    const raw = io.readFile?.(path);
    if (!raw || raw.byteLength > 64 * 1024) return null;
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { pid, startedAt, fenced } = parsed as { pid?: unknown; startedAt?: unknown; fenced?: unknown };
    // A recovery fence is written by a transaction that already failed; its holder is idle, so no
    // attempt is "in progress" and nothing will finish for a caller to wait on.
    if (fenced === true) return null;
    // A claim from this process cannot belong to a live transaction: transact is synchronous.
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return null;
    if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null;
    const age = Date.now() - startedAt;
    if (age < -60_000 || age > CLAIM_CONTENTION_WINDOW_MS) return null;
    try { process.kill(pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') return null; }
    return { pid, startedAt };
  } catch { return null; }
}

export class UpdateTransactionError extends Error {
  constructor(readonly receipt: UpdateTransactionReceipt, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`${receipt.operation} ${receipt.phase} failed: ${detail}; `
      + (receipt.committed ? 'cohort committed' : 'cohort not committed')
      + (receipt.recoveryRequired ? '; recovery required, blind retry is fenced' : '; prior state restored'), { cause });
    this.name = 'UpdateTransactionError';
  }
}

interface TransactionPaths {
  readonly target: string;
  readonly previous: string;
  readonly stage: string;
  readonly saved: string;
  readonly exchange: string;
  readonly claim: string;
}
function assertSynchronousCurrent(current: (() => void) | undefined): void {
  assertSynchronousJudgmentGuard(current, () => new Error('update current restriction must complete synchronously without returning a value'));
}

function transactionPaths(target: string): TransactionPaths {
  return { target, previous: `${target}.previous`, stage: `${target}.update-download`,
    saved: `${target}.update-previous`, exchange: `${target}.rollback-exchange`, claim: `${target}.update-transaction` };
}

/** Reject duplicate, aliased lexical, ancestor, and reserved-slot target overlap. */
function validateTargets(targets: readonly { readonly path: string }[]): TransactionPaths[] {
  const paths = targets.map(({ path }) => {
    if (!isAbsolute(path) || resolve(path) !== path) throw new Error(`update target must be an absolute normalized path: ${path}`);
    return transactionPaths(path);
  });
  const claimed: string[] = [];
  for (const path of paths) {
    for (const value of Object.values(path)) {
      if (claimed.some((other) => other === value || other.startsWith(value + sep) || value.startsWith(other + sep))) {
        throw new Error(`overlapping update target namespace: ${value}`);
      }
      claimed.push(value);
    }
  }
  return paths;
}

/**
 * Synchronous after staging: no await can admit a second operation between
 * renames. Exclusive per-target claim files also fence cooperating processes.
 * Claims left by a crash or incomplete undo require inspection, never replay.
 */
/** Borrowed logical adapters still prove their original successful exclusive
 * creation through their own observations/bytes. This does not confer native
 * filesystem provenance or a verified native staging receipt. */
function createLogicalUpdateFile(path: string, payload: UpdatePayload, mode: number, io: UpdateFileIo): OwnedNativeUpdateFile {
  if (!io.writeExclusive || !io.remove) throw new Error('Exclusive update I/O is unavailable');
  // An adapter that writes only bytes takes the whole file; native I/O stages a download in pieces.
  const bytes = updatePayloadBytes(payload);
  const expectedBytes = Buffer.from(bytes);
  io.writeExclusive(path, bytes);
  let selected = path, observed = io.observe?.(path);
  const body = () => { if (io.readFile && !io.readFile(selected).equals(expectedBytes)) throw new Error('Update source bytes changed'); };
  body(); const originalOwner = observed?.ownerIdentity;
  io.chmod(path, mode);
  if (io.observe) { const after = io.observe(path); if (!after || after.ownerIdentity !== originalOwner) throw new Error('Update creation source changed'); observed = after; }
  const assertAt = (path: string) => {
    if (path !== selected || !io.exists(path)) throw new Error('Update source is unavailable');
    if (io.observe) { const current = io.observe(path); if (!current || !observed || current.identity !== observed.identity || current.ownerIdentity !== observed.ownerIdentity || current.mode !== observed.mode) throw new Error('Update original source changed'); }
    body();
  };
  return { assertAt, renamed(from, to) {
    if (from !== selected || io.exists(from)) throw new Error('Update rename source changed'); selected = to;
    if (io.observe) { const after = io.observe(to); if (!after || after.ownerIdentity !== originalOwner) throw new Error('Update rename ownership changed'); observed = after; }
    assertAt(to);
  }, removeAt(path) { assertAt(path); io.remove!(path); }, close() {} };
}
function acquireUpdateReaderLease(execPath: string, io: UpdateFileIo, physical: () => void): () => void {
  const path = join(dirname(execPath), NATIVE_READER_REQUIREMENT_FILE + '.lock'); physical();
  if (observesUpdateFiles(io)) {
    const release = tryAcquireCrossProcessLock(path, { assertCurrent: physical });
    if (!release) throw new Error('Another native reader requirement publication is active');
    return release;
  }
  const bytes = Buffer.from(JSON.stringify({ pid: process.pid, token: randomUUID().replace(/-/g, '').slice(0, 16), acquiredAt: Date.now() }));
  const lease = createLogicalUpdateFile(path, bytes, 0o600, io); let released = false;
  return () => { if (released) return; released = true; physical(); lease.removeAt(path); lease.close(); };
}

function transact(
  operation: 'update' | 'rollback',
  paths: readonly TransactionPaths[],
  io: UpdateFileIo,
  stage: (write: (path: string, payload: UpdatePayload, mode: number) => void) => void,
  beforeCommit: (() => void) | undefined,
  commit: (rename: (from: string, to: string) => void) => void,
  restrictions: { readonly current?: () => void; readonly directory?: NativeUpdateDirectoryOwner; readonly readerExecPath?: string; readonly prepareNativeGuard?: () => DaemonNativeRenameGuard; readonly retainPublication?: ((assertCurrent: () => void) => void) | undefined } = {},
): void {
  if (paths.length === 0) return;
  if (!io.writeExclusive || !io.remove) throw new Error('update I/O adapter must support writeExclusive and remove; refusing mutation');
  const claims: string[] = [], staged: string[] = [];
  const created = new Map<string, OwnedNativeUpdateFile>();
  const creators = new Set<OwnedNativeUpdateFile>(), activeClaims = new Set<string>();
  const journal: Array<{ from: string; to: string }> = [];
  let phase: UpdateTransactionReceipt['phase'] = 'claim', committed = false, blockedClaim = false, blockedStage = false;
  let nativeGuard: DaemonNativeRenameGuard | undefined, readerLease: (() => void) | undefined;
  const nativeIo = observesUpdateFiles(io);
  const physical = () => restrictions.directory?.assertCurrent();
  const assertClaims = () => { for (const claim of activeClaims) { const owner = created.get(claim); if (!owner) throw new Error('Native update claim is unavailable'); owner.assertAt(claim); } };
  const current = () => { physical(); assertClaims(); assertSynchronousCurrent(restrictions.current); physical(); assertClaims(); };
  const claimFields = { operation, targets: paths, pid: process.pid, startedAt: Date.now(),
    instruction: 'Interrupted transaction: inspect retained files before removing any fence. Do not blindly retry.' };
  const claimData = Buffer.from(JSON.stringify(claimFields));
  // The same claim, marked as a recovery fence, for a failed transaction to leave behind.
  const fenceData = Buffer.from(JSON.stringify({ ...claimFields, fenced: true }));
  const create = (path: string, bytes: UpdatePayload, mode: number) => {
    current();
    const owner = nativeIo ? createOwnedNativeUpdateFile(path, bytes, mode, physical) : createLogicalUpdateFile(path, bytes, mode, io);
    created.set(path, owner); creators.add(owner); return owner;
  };
  const move = (from: string, to: string, recovering: boolean) => {
    if (recovering) { physical(); assertClaims(); } else current();
    nativeGuard?.beforeRename(from, to, recovering);
    const owner = created.get(from); owner?.assertAt(from);
    if (io.exists(to)) throw new Error(`transaction destination is occupied: ${to}`);
    io.rename(from, to); if (!recovering) journal.push({ from, to });
    if (owner) { owner.renamed(from, to); created.delete(from); created.set(to, owner); }
    nativeGuard?.afterRename(from, to, recovering); physical();
  };
  const removeCreated = (path: string) => {
    physical();
    const owner = created.get(path);
    if (owner) { owner.removeAt(path); created.delete(path); activeClaims.delete(path); }
    else if (io.exists(path)) throw new Error('Update cleanup source is foreign or unconfirmed');
  };
  const removeBackup = (path: string) => {
    physical(); if (!io.exists(path)) return;
    nativeGuard?.beforeRemove(path); io.remove!(path); nativeGuard?.afterRemove(path); physical();
  };
  try {
    for (const path of [...paths].sort((a, b) => a.target.localeCompare(b.target))) {
      current();
      if (restrictions.directory) restrictions.directory.ensure(dirname(path.target)); else io.mkdir(dirname(path.target));
      current();
      try { create(path.claim, claimData, 0o600); }
      catch (error) {
        blockedClaim = true;
        try { physical(); blockedClaim = io.exists(path.claim); } catch { /* Unknown creation retains its fence. */ }
        // A claim held by another live updater is contention, not a crash:
        // nothing here was touched, and this attempt is simply retryable.
        const holder = blockedClaim ? liveClaimHolder(path.claim, io) : null;
        if (holder) { blockedClaim = false; throw new UpdateTransactionContendedError(holder.pid, holder.startedAt); }
        // A claim left by an update whose process is gone, with nothing partial beside its targets, is released and taken.
        physical();
        if (!blockedClaim || !releaseAbandonedUpdateClaim(path.claim, io)) throw error;
        create(path.claim, claimData, 0o600); blockedClaim = false;
      }
      claims.push(path.claim); activeClaims.add(path.claim); current();
    }
    for (const path of paths) for (const slot of [path.stage, path.saved, path.exchange]) {
      physical(); if (io.exists(slot)) throw new Error(`unresolved update recovery file: ${slot}`);
    }
    phase = 'stage';
    stage((path, bytes, mode) => {
      try { create(path, bytes, mode); staged.push(path); current(); }
      catch (error) { if (!created.has(path)) { blockedStage = true; try { physical(); blockedStage = io.exists(path); } catch { /* Unknown stage is retained. */ } } throw error; }
    });
    phase = 'admission';
    nativeGuard = restrictions.prepareNativeGuard?.();
    if (restrictions.readerExecPath) readerLease = acquireUpdateReaderLease(restrictions.readerExecPath, io, physical);
    assertSynchronousJudgmentGuard(beforeCommit, () => new Error('beforeCommit must complete synchronously without returning a value'));
    current();
    phase = 'commit'; commit((from, to) => move(from, to, false)); committed = true;
    phase = 'cleanup';
    for (const path of paths) removeBackup(path.saved);
    for (const path of staged) removeCreated(path);
    const retainPublication = restrictions.retainPublication;
    if (retainPublication) {
      const guard = nativeGuard;
      if (!guard) throw new Error('Native publication observation is unavailable');
      guard.assertCurrent();
      assertSynchronousJudgmentGuard(() => retainPublication(guard.assertCurrent.bind(guard)), () => new Error('Publication observation must complete synchronously'));
      guard.assertCurrent();
    }
    for (const claim of claims) removeCreated(claim);
    readerLease?.(); readerLease = undefined;
  } catch (cause) {
    const recoveryErrors: string[] = [];
    const attempt = (action: () => void) => { try { action(); } catch (error) { recoveryErrors.push(error instanceof Error ? error.message : String(error)); } };
    if (!committed) for (const { from, to } of [...journal].reverse()) attempt(() => move(to, from, true));
    if (recoveryErrors.length === 0 && !committed) for (const path of staged) attempt(() => removeCreated(path));
    const staleSlot = phase === 'claim' && claims.length === paths.length;
    const needsFence = committed || recoveryErrors.length > 0 || staleSlot || blockedStage;
    if (!needsFence) for (const claim of claims) attempt(() => removeCreated(claim));
    // The claim this attempt wrote is unfenced and names a live pid, so a second updater
    // would be told to wait; replace it with the fenced copy rather than leave it.
    if (needsFence) for (const claim of claims) attempt(() => {
      physical();
      if (io.exists(claim)) removeCreated(claim);
      try { create(claim, fenceData, 0o600); activeClaims.add(claim); }
      catch (error) { if (io.exists(claim)) throw error; io.writeExclusive!(claim, fenceData); }
    });
    const recoveryRequired = needsFence || recoveryErrors.length > 0 || blockedClaim;
    const recoveryPaths: string[] = [];
    for (const path of paths) for (const slot of Object.values(path)) {
      try { physical(); if (io.exists(slot)) recoveryPaths.push(slot); } catch { recoveryPaths.push(slot); }
    }
    throw new UpdateTransactionError({ operation, phase, committed, recoveryRequired,
      targets: paths.map(path => path.target), recoveryPaths: recoveryRequired ? recoveryPaths : [], recoveryErrors }, cause);
  } finally {
    try { readerLease?.(); } catch { /* The transaction receipt already retains physical ambiguity. */ }
    for (const owner of creators) try { owner.close(); } catch { /* Never close a different reused descriptor. */ }
  }
}

interface StagedUpdate {
  readonly target: UpdateTarget;
  /** A verified download on disk, or bytes this update generated. */
  readonly payload: DownloadedUpdateFile | Buffer;
}

/** Whether the staged file at `path` holds exactly the verified payload. */
function stagedMatches(path: string, payload: StagedUpdate['payload'], io: UpdateFileIo): boolean {
  if (Buffer.isBuffer(payload)) return io.readFile!(path).equals(payload);
  const staged = digestUpdateFile(path);
  return staged.size === payload.size && staged.sha256 === payload.sha256;
}

function installVerifiedPayloads(
  verified: readonly StagedUpdate[], io: UpdateFileIo, _platform: NodeJS.Platform, beforeCommit?: () => void,
  restrictions: { readonly current?: () => void; readonly directory?: NativeUpdateDirectoryOwner; readonly readerExecPath?: string; readonly prepareNativeGuard?: () => DaemonNativeRenameGuard; readonly retainPublication?: ((assertCurrent: () => void) => void) | undefined } = {},
): void {
  const paths = validateTargets(verified.map(({ target }) => target));
  transact('update', paths, io, (write) => {
    for (let index = 0; index < verified.length; index += 1) {
      const { target, payload } = verified[index]!;
      const path = paths[index]!;
      write(path.stage, payload, target.executable ? 0o755 : 0o644);
    }
  }, beforeCommit, (rename) => {
    for (const path of paths) {
      if (io.exists(path.target)) {
        if (io.exists(path.previous)) rename(path.previous, path.saved);
        rename(path.target, path.previous);
      }
      rename(path.stage, path.target);
    }
  }, restrictions);
}

/**
 * Legacy public name. Stages beside the target and compensates failed renames;
 * parking then installing is NOT a gapless atomic replacement.
 */
export function swapFileAtomically(
  targetPath: string,
  buffer: Buffer,
  options: { executable: boolean; io?: UpdateFileIo; platform?: NodeJS.Platform },
): void {
  installVerifiedPayloads([{ target: { label: targetPath, path: targetPath, assetName: '', executable: options.executable }, payload: Buffer.from(buffer) }],
    options.io ?? realUpdateFileIo, options.platform ?? process.platform);
}

export interface DaemonCurrentReader {
  readonly readers: NativeReaderCapabilities;
  readonly assertCurrent: () => void;
}

export interface ApplyVerifiedUpdateOptions extends UpdateRequestOptions {
  readonly fetchImpl: UpdateFetchLike;
  readonly downloadBaseUrl: string;
  readonly targets: readonly UpdateTarget[];
  readonly io?: UpdateFileIo;
  readonly platform?: NodeJS.Platform;
  /** Final synchronous admission/cancellation check AFTER all staging, BEFORE live renames. This is not a work-admission lease. */
  readonly beforeCommit?: (stage: VerifiedUpdateStage) => void;
  /** Native daemon publication requires its complete payload and source-receipt cohort. */
  readonly daemonNative?: { readonly execPath: string; readonly platform: string; readonly arch: string; readonly version: string; readonly allowLegacyBinary?: boolean;
    /** Explicit host-owned extra suite members. The complete fixed daemon
     * cohort still comes first and retains its original receipt semantics. */
    readonly additionalTargets?: readonly UpdateTarget[];
    /** Actual outgoing program's compiled readers and original installation
     * owner. Host-only input; candidate version strings establish no support. */
    readonly currentReader?: DaemonCurrentReader };
  /** Offline first-install companion. All five payloads still require their
   * independently expected source pins. The updater itself derives the sixth
   * fixed receipt after payload admission; it has no synthetic release pin. */
  readonly generatedDaemonReceipt?: { readonly artifact: DaemonCiArtifact; readonly version: string };
  /** Preserve physical ownership for an already admitted complete native cohort. */
  readonly native?: boolean;
  /** Explicit installation root for the shared saved-data reader lease. */
  readonly readerExecPath?: string;
  /** Synchronous native publication observation while the original claims are
   * held. Failure retains a committed recovery receipt; it is not a UI notification. */
  readonly retainPublication?: ((assertCurrent: () => void) => void) | undefined;
  /** Construction-owned effect lifetime, checked before each forward native filesystem mutation. */
  readonly assertCurrent?: () => void;
}

/** Download and verify the entire cohort before staging; stage it all before commit. */
export async function applyVerifiedUpdate(options: ApplyVerifiedUpdateOptions): Promise<void> {
  // TypeScript readonly is not runtime ownership. Capture every effect-bearing
  // value before the first await, including adapter methods and each member.
  options = { ...options, io: captureUpdateFileIo(options.io ?? realUpdateFileIo),
    targets: options.targets.map((target) => ({ ...target })), ...(options.daemonNative ? { daemonNative: { ...options.daemonNative,
      ...(options.daemonNative.additionalTargets ? { additionalTargets: options.daemonNative.additionalTargets.map(target => ({ ...target })) } : {}) } } : {}) };
  validateTargets(options.targets);
  let generatedReceipt: { readonly artifact: DaemonCiArtifact; readonly version: string; readonly target: UpdateTarget } | undefined;
  if (options.generatedDaemonReceipt) {
    if (!options.native || options.daemonNative) throw new Error('Generated daemon receipt requires one offline native cohort');
    const candidate = options.generatedDaemonReceipt;
    const artifact = parseDaemonCiArtifact(structuredClone(candidate.artifact), candidate.artifact.target);
    const version = normalizeVersion(candidate.version), executable = options.targets[0];
    const expected = executable && resolveDaemonNativeTargets(executable.path, 'linux', artifact.target.slice('linux-'.length));
    if (!parseSemanticVersion(version) || !expected || options.targets.length !== expected.length || expected.some((target, index) => {
      const actual = options.targets[index];
      return !actual || actual.path !== target.path || actual.label !== target.label || actual.executable !== target.executable;
    }) || artifact.schema === 2 && artifact.readers.version !== version) throw new Error('Generated daemon receipt target or version is invalid');
    generatedReceipt = { artifact, version, target: options.targets[options.targets.length - 1]! };
  }
  const native = options.daemonNative;
  const readerExecPath = options.readerExecPath ?? native?.execPath ?? (options.native ? options.targets[0]?.path : undefined);
  if (readerExecPath && (!isAbsolute(readerExecPath) || resolve(readerExecPath) !== readerExecPath)) throw new Error('Native reader executable must be absolute and normalized');
  const capturedIo = options.io ?? realUpdateFileIo;
  const directory = readerExecPath && observesUpdateFiles(capturedIo)
    ? retainNativeUpdateDirectory(dirname(readerExecPath), options.targets.map(target => dirname(target.path))) : undefined;
  const verifiedMembers = new Map<string, VerifiedUpdateMember>();
  let assertStagedCurrent: (() => void) | undefined;
  let nativeStage = false;
  let nativeReaders: NativeReaderCapabilities | undefined;
  let previousReader: DaemonPreviousReader | undefined;
  const readerOwner = native?.currentReader;
  const readerGuard = readerOwner?.assertCurrent.bind(readerOwner);
  const currentReaders = readerOwner ? parseNativeReaderCapabilities(readerOwner.readers) : undefined;
  let assertNativeCurrent: (() => void) | undefined;
  let daemonTargets: readonly UpdateTarget[] = [];
  if (native) {
    const expected = resolveDaemonNativeTargets(native.execPath, native.platform, native.arch);
    if (!expected || JSON.stringify(options.targets) !== JSON.stringify([...expected, ...(native.additionalTargets ?? [])]) || !parseSemanticVersion(normalizeVersion(native.version))) throw new Error('Native daemon update target identity is invalid');
    daemonTargets = expected;
    const io = options.io ?? realUpdateFileIo;
    if (native.allowLegacyBinary && (!io.observe || !io.readFile || !io.observe(native.execPath))) throw new Error('Legacy daemon binary is not retained');
    // Preserve original ownership before the first await. Genuine native I/O
    // retains physical facts only; borrowed adapters still retain exact bytes.
    assertNativeCurrent = retainDaemonNativeFiles(expected, io);
    if (currentReaders) { assertSynchronousCurrent(readerGuard); assertNativeCurrent(); }
    // Required modes are local facts, independent of release checksums. Refuse
    // an invalid current cohort before asking the release server for anything.
    // A genuinely old binary without a native receipt still uses its explicit
    // adoption path; existing native receipts require the complete cohort.
    const observe = io.observe;
    if (!observe) throw new Error('Native daemon I/O requires retained file observations');
    const receipt = expected[expected.length - 1]!;
    const required = native.allowLegacyBinary && observe(receipt.path) === null ? expected.slice(0, 1) : expected;
    for (const target of required) {
      const current = observe(target.path);
      if (!current || current.mode !== (target.executable ? 0o755 : 0o644))
        throw new Error(`Native daemon payload is missing or has the wrong mode: ${target.label}`);
    }
    assertNativeCurrent();
  }
  const admitInstalledNative = (): void => {
    if (!native) return;
    const io = options.io ?? realUpdateFileIo, expected = daemonTargets;
    assertNativeCurrent?.();
    if (currentReaders) assertSynchronousCurrent(readerGuard);
    let installed: DaemonInstallationReceipt | null = null;
    if (native.allowLegacyBinary) {
      if (!io.observe || !io.readFile || !io.observe(native.execPath)) throw new Error('Legacy daemon binary is not retained');
      if (io.exists(expected[expected.length - 1]!.path)) installed = inspectDaemonNativeInstallation(native.execPath, native.platform, native.arch, '', io);
    } else {
      installed = inspectDaemonNativeInstallation(native.execPath, native.platform, native.arch, '', io);
      if (!installed) throw new Error('No complete owned native daemon installation is available');
    }
    if (currentReaders) {
      if (!installed || installed.version !== currentReaders.version) throw new Error('Outgoing native reader does not own the installed version');
      if (installed.artifact.schema === 1) previousReader = { version: installed.version,
        artifact: { ...installed.artifact, schema: 2, readers: currentReaders } };
      assertSynchronousCurrent(readerGuard);
    }
    assertNativeCurrent?.();
  };
  for (const target of options.targets) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(target.assetName)) throw new Error(`invalid update asset filename: ${target.assetName}`);
  }
  // Release files are written to a private directory beside the installation as
  // they arrive and staged from there, never held in memory whole.
  const installDirectory = readerExecPath ?? options.targets[0]?.path;
  const downloadParent = installDirectory && observesUpdateFiles(capturedIo) && existsSync(dirname(installDirectory)) ? dirname(installDirectory) : tmpdir();
  const downloads = createUpdateDownloadDirectory(downloadParent);
  try {
  const verified = await withUpdateCancellation(options, async (signal) => {
    const assertDownloadCurrent = (): void => {
      signal.throwIfAborted();
      directory?.assertCurrent();
      assertSynchronousCurrent(options.assertCurrent);
      assertSynchronousCurrent(readerGuard);
      assertNativeCurrent?.();
      directory?.assertCurrent();
      signal.throwIfAborted();
    };
    const fetchCurrent = async (url: string): Promise<Awaited<ReturnType<UpdateFetchLike>>> => {
      assertDownloadCurrent();
      const response = await options.fetchImpl(url, { signal });
      assertDownloadCurrent();
      return response;
    };
    const manifestUrl = `${options.downloadBaseUrl}/${CHECKSUM_MANIFEST_NAME}`;
    const manifestResponse = await fetchCurrent(manifestUrl);
    signal.throwIfAborted();
    if (!manifestResponse.ok) throw new Error(`download failed (${manifestResponse.status}) for ${manifestUrl}`);
    const checksumText = await manifestResponse.text();
    assertDownloadCurrent();
    const checksums = parseChecksumFile(checksumText);
    signal.throwIfAborted();
    const readerAsset = native ? daemonTargets[daemonTargets.length - 1]!.assetName.replace(/\.ci-artifact\.json$/, '.reader-ci-artifact.json') : undefined;
    const readerPin = readerAsset === undefined ? undefined : checksums.get(readerAsset);
    if (readerAsset !== undefined) {
      const entries = checksumText.split(/\r?\n/).filter(line => line.trim().split(/\s+/).some(token => token === readerAsset || token === '*' + readerAsset));
      if ((readerPin !== undefined || entries.length !== 0) && (readerPin === undefined || entries.length !== 1)) throw new Error('Native daemon reader artifact checksum is missing or ambiguous');
    }
    // A missing later member makes the whole cohort unverifiable. Require all
    // pins before downloading or hashing even its otherwise valid first member.
    const payloadTargets = generatedReceipt ? options.targets.slice(0, -1) : options.targets;
    const pinnedTargets = payloadTargets.map(target => ({
      target, expected: requireChecksum(target.assetName, checksums.get(target.assetName)),
    }));
    admitInstalledNative(); signal.throwIfAborted();
    const verified: StagedUpdate[] = [];
    for (const { target, expected } of pinnedTargets) {
      const url = `${options.downloadBaseUrl}/${target.assetName}`;
      const response = await fetchCurrent(url);
      signal.throwIfAborted();
      if (!response.ok) throw new Error(`download failed (${response.status}) for ${url}`);
      const downloaded = await downloadToFile(response, join(downloads, `${verified.length}-${target.assetName}`), target.assetName, signal, options.onReceived);
      assertDownloadCurrent();
      signal.throwIfAborted();
      verifyChecksum(target.assetName, downloaded.sha256, expected);
      verifiedMembers.set(target.path, { path: target.path, assetName: target.assetName, sha256: downloaded.sha256, size: downloaded.size, mode: target.executable ? 0o755 : 0o644 });
      verified.push({ target, payload: downloaded });
    }
    if (generatedReceipt) {
      const { artifact, version, target } = generatedReceipt;
      const payloads = verified.map(member => {
        const pin = verifiedMembers.get(member.target.path); if (!pin) throw new Error('Native daemon verified source member is missing');
        return { pin, payload: member.payload };
      });
      const metadata = payloads[3]?.payload;
      assertDaemonNativePayloadPins(artifact, payloads.map(member => member.pin), metadata && updatePayloadBytes(metadata));
      // This local transformation shares the same claims/compensation and exact
      // stage-byte checks as every native member. It was never downloaded and
      // has no independently expected checksum to compute or verify.
      verified.push({ target, payload: Buffer.from(JSON.stringify({ schema: 1,
        packageName: DAEMON_RELEASE_EVIDENCE_ID, version, artifact }, null, 2) + '\n') });
    }
    if (native) {
      const descriptorIndex = verified.findIndex(member => member.target.path === daemonTargets[daemonTargets.length - 1]?.path);
      const descriptor = verified[descriptorIndex];
      if (!descriptor) throw new Error('Native daemon source manifest is missing');
      const target: DaemonNativeTarget = native.arch === 'x64' ? 'linux-x64' : 'linux-arm64';
      let artifact = parseDaemonCiArtifact(JSON.parse(updatePayloadBytes(descriptor.payload).toString('utf8')), target);
      if (readerAsset !== undefined && readerPin !== undefined) {
        const response = await fetchCurrent(`${options.downloadBaseUrl}/${readerAsset}`);
        signal.throwIfAborted();
        if (!response.ok) throw new Error('Native daemon reader artifact download failed');
        const bytes = Buffer.from(await response.arrayBuffer()); signal.throwIfAborted();
        assertDownloadCurrent();
        verifyChecksum(readerAsset, sha256(bytes), readerPin);
        const candidate = parseDaemonCiArtifact(JSON.parse(bytes.toString('utf8')), target);
        if (candidate.schema !== 2 || candidate.sourceCommit !== artifact.sourceCommit || candidate.sourceTree !== artifact.sourceTree
          || candidate.headCommit !== artifact.headCommit || candidate.target !== artifact.target
          || candidate.files.some((file, index) => {
            const original = artifact.files[index];
            return !original || file.path !== original.path || file.sha256 !== original.sha256 || file.mode !== original.mode || file.size !== original.size;
          }) || (artifact.schema === 2 && JSON.stringify(artifact.readers) !== JSON.stringify(candidate.readers))) throw new Error('Native daemon reader artifact does not match the verified payload cohort');
        artifact = candidate;
      }
      if (artifact.schema === 2 && artifact.readers.version !== normalizeVersion(native.version)) throw new Error('Native daemon reader version differs from the requested release');
      nativeReaders = artifact.readers;
      if (previousReader && !nativeReaders?.formats.includes(NATIVE_PREVIOUS_READER_RECEIPT_FORMAT)) throw new Error('Native daemon candidate cannot preserve previous-reader receipt evidence');
      const payloads = daemonTargets.slice(0, -1).map(target => {
        const pin = verifiedMembers.get(target.path), member = verified.find(member => member.target.path === target.path);
        if (!pin || !member) throw new Error('Native daemon verified source member is missing');
        return { pin, payload: member.payload };
      });
      const metadata = payloads[3]?.payload;
      assertDaemonNativePayloadPins(artifact, payloads.map(member => member.pin), metadata && updatePayloadBytes(metadata));
      // The installed receipt is a native transformation, not the downloaded
      // source artifact's bytes. Do not expose its former release pin as proof.
      verifiedMembers.delete(descriptor.target.path);
      verified[descriptorIndex] = { target: descriptor.target, payload: Buffer.from(JSON.stringify({ schema: 1,
        packageName: DAEMON_RELEASE_EVIDENCE_ID, version: normalizeVersion(native.version), artifact,
        ...(previousReader === undefined ? {} : { previousReader }) }, null, 2) + '\n') };
    }
    signal.throwIfAborted();
    return verified;
  });
  const assertCurrent = () => {
    directory?.assertCurrent();
    options.signal?.throwIfAborted();
    assertSynchronousCurrent(options.assertCurrent);
    directory?.assertCurrent();
  };
  assertCurrent();
  // The race above owns only read-only asynchronous preparation. A cancellation
  // during synchronous staging must never mask a transaction recovery receipt.
  installVerifiedPayloads(verified, options.io ?? realUpdateFileIo, options.platform ?? process.platform, () => {
    assertCurrent();
    assertNativeCurrent?.();
    assertSynchronousCurrent(readerGuard);
    const beforeCommit = options.beforeCommit;
    if (beforeCommit) {
      assertSynchronousJudgmentGuard(() => withVerifiedUpdateStage([...verifiedMembers.values()], nativeStage,
        () => { assertCurrent(); assertStagedCurrent?.(); }, stage => beforeCommit(stage)),
      () => new Error('beforeCommit must complete synchronously without returning a value'));
    }
    assertCurrent();
    assertNativeCurrent?.();
    if (native) assertNativeReaderCompatible(native.execPath, native.version, options.io ?? realUpdateFileIo, nativeReaders);
  }, { current: assertCurrent, ...(options.retainPublication ? { retainPublication: options.retainPublication } : {}), ...(directory ? { directory } : {}), ...(readerExecPath ? { readerExecPath } : {}), ...(native || options.native ? { prepareNativeGuard: () => {
    const io = options.io ?? realUpdateFileIo;
    if (!io.readFile || !io.observe) throw new Error('Native daemon staged owner is unavailable');
    for (const member of verified) {
      const path = member.target.path + '.update-download', stat = io.observe(path);
      if (!stat || stat.mode !== (member.target.executable ? 0o755 : 0o644) || !stagedMatches(path, member.payload, io)) throw new Error('Native daemon staging differs from its verified payload');
    }
    const guard = createDaemonNativeRenameGuard(options.targets, io);
    assertStagedCurrent = guard.assertCurrent.bind(guard);
    nativeStage = observesUpdateFiles(io);
    return guard;
  } } : {}) });
  } finally {
    rmSync(downloads, { recursive: true, force: true });
  }
}

export interface RollbackTarget {
  readonly label: string;
  readonly path: string;
}

export interface RollbackResult {
  readonly restored: readonly RollbackTarget[];
  readonly skipped: readonly RollbackTarget[];
}

/** Exchange a kept cohort with reverse compensation; optional synchronous admission runs under all claims before any live rename. */
export function rollbackKeptPrevious(
  targets: readonly RollbackTarget[], io: UpdateFileIo = realUpdateFileIo,
  beforeCommit?: () => void,
  options: { readonly requireComplete?: boolean; readonly assertCurrent?: () => void; readonly native?: boolean; readonly readerExecPath?: string } = {},
): RollbackResult {
  targets = targets.map(target => ({ ...target }));
  io = captureUpdateFileIo(io);
  const paths = validateTargets(targets);
  const readerExecPath = options.readerExecPath ?? (options.native ? targets[0]?.path : undefined);
  if (readerExecPath && (!isAbsolute(readerExecPath) || resolve(readerExecPath) !== readerExecPath)) throw new Error('Native reader executable must be absolute and normalized');
  const directory = readerExecPath && observesUpdateFiles(io)
    ? retainNativeUpdateDirectory(dirname(readerExecPath), targets.map(target => dirname(target.path))) : undefined;
  const restored: RollbackTarget[] = [];
  const skipped: RollbackTarget[] = [];
  transact('rollback', paths, io, () => {}, () => {
    if (options.requireComplete && paths.some(path => !io.exists(path.previous))) throw new Error('Previous native cohort is incomplete; refusing partial rollback');
    assertSynchronousJudgmentGuard(beforeCommit, () => new Error('beforeCommit must complete synchronously without returning a value'));
  }, (rename) => {
    for (let index = 0; index < paths.length; index += 1) {
      const path = paths[index]!;
      const target = targets[index]!;
      if (!io.exists(path.previous)) { skipped.push(target); continue; }
      if (io.exists(path.target)) {
        rename(path.target, path.exchange);
        rename(path.previous, path.target);
        rename(path.exchange, path.previous);
      } else {
        rename(path.previous, path.target);
      }
      restored.push(target);
    }
  }, { ...(options.assertCurrent ? { current: options.assertCurrent } : {}), ...(directory ? { directory } : {}), ...(readerExecPath ? { readerExecPath } : {}), ...(options.native ? {
    prepareNativeGuard: () => createDaemonNativeRenameGuard(targets.map(target => ({ ...target, executable: false, assetName: '' })), io),
  } : {}) });
  return { restored, skipped };
}

/**
 * Environment variable allowing Nix, Homebrew, or package-manager wrappers to
 * supply a custom self-update command instead of replacing release binaries in place.
 */
export const SELF_UPDATE_COMMAND_ENV = 'GOODVIBES_SELF_UPDATE_COMMAND';

const SHELL_METACHAR_RE = /[;&|`$<>()\\\n\r]/;

/**
 * Parse `GOODVIBES_SELF_UPDATE_COMMAND` from `env` into an argv array.
 *
 * Accepts either:
 * - a JSON array of non-empty strings (e.g. `["nix", "profile", "upgrade", "goodvibes"]`), or
 * - a plain space-separated / quoted command line without shell metacharacters.
 *
 * Returns `null` when unset or blank; throws an Error when set to a malformed or
 * shell-metacharacter value so misconfiguration never silently falls back to binary swap.
 */
export function resolveCustomSelfUpdateCommand(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] | null {
  const raw = env[SELF_UPDATE_COMMAND_ENV]?.trim();
  if (!raw) return null;

  if (raw.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error: unknown) {
      throw new Error(`${SELF_UPDATE_COMMAND_ENV} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((item) => typeof item === 'string' && item.trim().length > 0)) {
      throw new Error(`${SELF_UPDATE_COMMAND_ENV} JSON must be a non-empty array of strings.`);
    }
    return parsed as readonly string[];
  }

  if (SHELL_METACHAR_RE.test(raw)) {
    throw new Error(`${SELF_UPDATE_COMMAND_ENV} cannot contain shell metacharacters; pass a plain command or a JSON argv array.`);
  }

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) {
    throw new Error(`${SELF_UPDATE_COMMAND_ENV} contains an unterminated quote.`);
  }
  if (current.length > 0) tokens.push(current);
  if (tokens.length === 0) return null;
  return tokens;
}

/** Default timeout (10 minutes) for a custom self-update command run via `GOODVIBES_SELF_UPDATE_COMMAND`. */
export const DEFAULT_CUSTOM_SELF_UPDATE_TIMEOUT_MS = 10 * 60 * 1000;

export interface CustomSelfUpdateCommandResult {
  readonly status: number | null;
  readonly stdout?: string | null | undefined;
  readonly stderr?: string | null | undefined;
  readonly error?: Error | undefined;
  readonly timedOut?: boolean | undefined;
}

export type CustomSelfUpdateCommandRunner = (
  command: string,
  args: readonly string[],
  options?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number | undefined },
) => Promise<CustomSelfUpdateCommandResult> | CustomSelfUpdateCommandResult;

export interface CustomSelfUpdateAsyncOutcome {
  readonly handled: boolean;
  readonly ok: boolean;
  readonly command?: readonly string[] | undefined;
  readonly stdout?: string | undefined;
  readonly stderr?: string | undefined;
  readonly detail?: string | undefined;
}

export interface RunCustomSelfUpdateCommandAsyncOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly print?: ((line: string) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly runCommand?: CustomSelfUpdateCommandRunner | undefined;
}

/**
 * Asynchronously execute `GOODVIBES_SELF_UPDATE_COMMAND` when configured, without
 * blocking the event loop. Works across binary, source, npm/bun-global, Homebrew,
 * Nix, and distro package-manager installs; respects `AbortSignal` and timeout.
 *
 * Returns `{ handled: false, ok: false }` when unset or blank. Throws when
 * `GOODVIBES_SELF_UPDATE_COMMAND` is malformed or contains shell metacharacters,
 * or when `signal` is aborted.
 */
export async function tryRunCustomSelfUpdateCommandAsync(
  options: RunCustomSelfUpdateCommandAsyncOptions = {},
): Promise<CustomSelfUpdateAsyncOutcome> {
  const argv = resolveCustomSelfUpdateCommand(options.env);
  if (!argv || argv.length === 0) return { handled: false, ok: false };
  const [command, ...args] = argv;
  if (!command) return { handled: false, ok: false };
  options.signal?.throwIfAborted();
  options.print?.(`Running custom self-update command (${SELF_UPDATE_COMMAND_ENV}): ${argv.join(' ')}`);

  const timeoutMs = options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.floor(options.timeoutMs)
    : DEFAULT_CUSTOM_SELF_UPDATE_TIMEOUT_MS;

  let exec: CustomSelfUpdateCommandResult;
  try {
    if (options.runCommand) {
      exec = await options.runCommand(command, args, {
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs,
      });
    } else {
      let customEnv: Record<string, string> | undefined;
      if (options.env && options.env !== process.env) {
        customEnv = {};
        for (const [key, value] of Object.entries(options.env)) {
          if (typeof value === 'string') customEnv[key] = value;
        }
      }
      const result = await runProcess({
        args: [command, ...args],
        timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(customEnv ? { env: customEnv } : {}),
      });
      exec = {
        status: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
      };
    }
  } catch (error: unknown) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    options.print?.(`Custom self-update command failed: ${detail}`);
    return { handled: true, ok: false, command: argv, detail };
  }

  const stdout = typeof exec.stdout === 'string' ? exec.stdout.trim() : '';
  const stderr = typeof exec.stderr === 'string' ? exec.stderr.trim() : '';
  if (stdout) options.print?.(stdout);
  if (exec.timedOut) {
    const detail = `timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`;
    options.print?.(`Custom self-update command failed: ${detail}`);
    return {
      handled: true,
      ok: false,
      command: argv,
      ...(stdout ? { stdout } : {}),
      ...(stderr ? { stderr } : {}),
      detail,
    };
  }
  if (exec.error || exec.status !== 0) {
    const detail = exec.error?.message || stderr || `exited with code ${exec.status ?? 'unknown'}`;
    options.print?.(`Custom self-update command failed: ${detail}`);
    return {
      handled: true,
      ok: false,
      command: argv,
      ...(stdout ? { stdout } : {}),
      ...(stderr ? { stderr } : {}),
      detail,
    };
  }
  options.print?.('Custom self-update command completed.');
  return {
    handled: true,
    ok: true,
    command: argv,
    ...(stdout ? { stdout } : {}),
    ...(stderr ? { stderr } : {}),
  };
}
