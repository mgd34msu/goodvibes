/** Download all selected products and directory assets before one admitted
 * suite replacement. Individual renames are reversible, not crash-atomic.
 * Actual products use this implementation instead of maintaining parallel
 * per-product downloaders.
 */
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { isLoopbackHost } from '@goodvibes/engine/transport-http/paths';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveGoodVibesDaemonHome, resolveGoodVibesHome } from '../config/goodvibes-home.js';
import { recordInstalledProgramHashes } from '../daemon/program-hashes.js';
import { cancelResponseBody, readBoundedResponseBytes, readBoundedResponseText } from '../utils/bounded-response.js';
import { logger } from '../utils/logger.js';
import { classifyResolvedAddress } from './network/destination.js';
import { applyVerifiedUpdate, CHECKSUM_MANIFEST_NAME, parseChecksumFile, rollbackKeptPrevious, sha256, UpdateTransactionError,
  verifyChecksum, withUpdateCancellation, type DaemonCurrentReader, type UpdateFetchLike, type UpdateRequestOptions } from './self-update-core.js';
import { assertStagedClientReaderCompatible } from './client-reader-update.js';
import { captureUpdateFileIo, observesUpdateFiles, realUpdateFileIo, retainNativeUpdateDirectory, type UpdateFileIo } from './update-file-io.js';
import { NativeDirectoryUpdateError, prepareNativeDirectoryRollback, prepareNativeUpdateDirectory, retainNativeUpdateTree, type NativeUpdateDirectory } from './update-directories.js';
import { resolveSuiteUpdatePlan, SeparatelyManagedWebuiError, type SuiteProgram, type SuiteUpdatePlan } from './suite-update-plan.js';
import { inspectDaemonNativeInstallation, resolveDaemonInstallationReaders, resolveDaemonNativeTargets } from './daemon-native-cohort.js';
import { assertNativeReaderCompatible, nativeReaderCapabilities } from './native-reader-compatibility.js';
import { parseClientReaderArtifact } from './client-reader-artifact.js';
import { retainNativeUpdateSources } from './native-file-sources.js';

export interface SuiteUpdateOptions extends UpdateRequestOptions {
  readonly execPath: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly version: string;
  readonly downloadBaseUrl: string;
  readonly fetchImpl: UpdateFetchLike;
  readonly webuiDirectory?: string | undefined;
  readonly io?: UpdateFileIo;
  readonly currentReader?: DaemonCurrentReader | undefined;
  /** The invoking product's actual lifecycle/admission restriction. */
  readonly assertCurrent?: (() => void) | undefined;
  readonly beforeCommit?: (() => void) | undefined;
  /** The release files this update downloads, in the order it downloads them; told once, before the first request. */
  readonly onFiles?: ((assetNames: readonly string[]) => void) | undefined;
}
export interface SuiteUpdateResult {
  readonly version: string;
  readonly programs: readonly SuiteProgram[];
  readonly files: readonly { readonly label: string; readonly path: string }[];
  readonly directoryPaths: readonly string[];
  /** Earlier unlabelled backups are retained instead of deleted by filename. */
  readonly preservedPaths: readonly string[];
}
/**
 * The programs just swapped in, recorded in the daemon's own home from the reader files this update placed, so the
 * daemon judges the new programs by them at its next start (daemon/program-hashes.ts, gate-review-6 G7). A failure is
 * logged: the update stands, and that daemon then records them once at its start.
 */
function recordProgramsAfterSwap(installFolder: string): void {
  try { recordInstalledProgramHashes(installFolder, resolveGoodVibesDaemonHome(resolveGoodVibesHome())); }
  catch (error) { logger.warn('The updated programs could not be recorded in the daemon\'s home; the daemon records them at its next start', { error: error instanceof Error ? error.message : String(error) }); }
}

const nativeApply = Reflect.apply, nativeWeakGet = WeakMap.prototype.get, nativeWeakSet = WeakMap.prototype.set;
const publications = new WeakMap<SuiteUpdateResult, () => void>();
/** Only the exact native transaction's result retains its published outputs.
 * A copied view or caller-provided paths cannot authorize native re-execution. */
export function assertSuiteUpdateCurrent(result: SuiteUpdateResult): void {
  const current = nativeApply(nativeWeakGet, publications, [result]) as (() => void) | undefined;
  if (!current) throw new Error('Original suite publication is unavailable');
  current();
}
export class SuiteUpdateRecoveryError extends Error {
  override readonly name = 'SuiteUpdateRecoveryError';
  readonly recoveryRequired = true;
  constructor(readonly paths: readonly string[], readonly problems: readonly unknown[], cause: unknown, readonly committed = false) {
    super('The suite update requires recovery. Inspect its retained files and transaction claims before retrying.', { cause });
  }
}
export class SuiteUpdatePreparationError extends Error {
  override readonly name = 'SuiteUpdatePreparationError';
  readonly recoveryRequired = false;
  constructor(readonly preservedPaths: readonly string[], cause: unknown) {
    super(`The suite update did not replace the installation. Discarded staging was preserved at: ${preservedPaths.join(', ')}`, { cause });
  }
}
/** Unknown committed/partially restored files must not be followed by ordinary
 * product startup or another unattended update attempt. */
export function suiteUpdateRequiresRecovery(error: unknown): boolean {
  return error instanceof SuiteUpdateRecoveryError || error instanceof UpdateTransactionError && (error.receipt.committed || error.receipt.recoveryRequired);
}

/** Repair selection only. Metadata/version/presence does not admit a reader
 * or replace candidate integrity verification. Avoid rehashing every installed
 * program during each update check; native startup owns its image admission. */
export function installedSuiteNeedsRepair(options: {
  readonly execPath: string; readonly platform: string; readonly arch: string; readonly version: string;
  readonly webuiDirectory?: string | undefined; readonly io?: UpdateFileIo;
}): boolean {
  const io = captureUpdateFileIo(options.io ?? realUpdateFileIo);
  if (!observesUpdateFiles(io)) return false;
  try {
    // A separately managed WebUI is refused by the update itself, with its own message; it is
    // not something repair can fix, so the other products are still checked without it.
    const plan = (() => {
      try { return resolveSuiteUpdatePlan({ ...options, io }); }
      catch (error) {
        if (!(error instanceof SeparatelyManagedWebuiError)) throw error;
        return resolveSuiteUpdatePlan({ ...options, webuiDirectory: undefined, io });
      }
    })(), formats = nativeReaderCapabilities(plan.version).formats;
    for (const file of plan.files) if (io.observe?.(file.path)?.mode !== (file.executable ? 0o755 : 0o644)) return true;
    for (const program of plan.programs) {
      const profile = program.readerKind === 'linux-daemon' ? join(plan.root, 'daemon-installation.json') : program.path + '.readers.json';
      const stat = lstatSync(profile);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128 * 1024) return true;
      const readers = program.readerKind === 'linux-daemon'
        ? inspectDaemonNativeInstallation(program.path, options.platform, options.arch, '', io, { integrity: false })?.artifact.readers
        : (() => {
          const artifact = parseClientReaderArtifact(JSON.parse(readFileSync(profile, 'utf8')));
          if (artifact.packageName !== program.packageName || artifact.target !== plan.target || artifact.target.startsWith('linux-') && artifact.files.length !== 4) return undefined;
          return artifact.readers;
        })();
      if (!readers || readers.version !== plan.version || formats.some(format => !readers.formats.includes(format))) return true;
    }
    for (const directory of plan.directories) {
      const marker = join(directory.path, '.goodvibes-release.json'), stat = lstatSync(marker);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return true;
      const value: unknown = JSON.parse(readFileSync(marker, 'utf8'));
      if (!value || typeof value !== 'object' || !('version' in value) || value.version !== plan.version) return true;
      for (const file of directory.requiredFiles) if (!lstatSync(join(directory.path, file)).isFile()) return true;
    }
    plan.assertCurrent(); return false;
  } catch { return true; }
}
/** Retain an explicitly installed bundle even while temporarily disabled.
 * The source-development static fallback is selected only while serving it;
 * a no-WebUI native install must not acquire the shipped `dist/web` default. */
export function configuredSuiteWebuiDirectory(config: { get(key: string): unknown }): string | undefined {
  const bundle = config.get('controlPlane.webui.bundleDir');
  if (typeof bundle === 'string' && bundle.trim()) return bundle.trim();
  if (config.get('controlPlane.webui.serve') !== true) return undefined;
  const fallback = config.get('web.staticAssetsDir');
  return typeof fallback === 'string' && fallback.trim() ? fallback.trim() : undefined;
}
function synchronous(operation: (() => void) | undefined): void {
  assertSynchronousJudgmentGuard(operation, () => new Error('Suite update admission must complete synchronously'));
}
function nativeDaemon(plan: SuiteUpdatePlan) {
  return plan.programs.find(program => program.readerKind === 'linux-daemon');
}

const SUITE_UPDATE_MAX_REDIRECTS = 5;
const SUITE_UPDATE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function fetchSuiteAsset(
  fetchImpl: UpdateFetchLike,
  initialUrl: string,
  signal: AbortSignal,
  selected: () => void,
): Promise<Awaited<ReturnType<UpdateFetchLike>>> {
  let current: URL;
  try {
    current = new URL(initialUrl);
  } catch {
    throw new Error(`Invalid suite update URL: ${initialUrl}`);
  }
  if (current.protocol !== 'http:' && current.protocol !== 'https:') {
    throw new Error(`Suite update URL must use http or https (got ${current.protocol})`);
  }
  if (current.username || current.password) {
    throw new Error('Suite update URL must not include credentials');
  }
  for (let hop = 0; ; hop += 1) {
    signal.throwIfAborted();
    selected();
    const response = await fetchImpl(current.toString(), { redirect: 'manual', signal });
    signal.throwIfAborted();
    selected();
    if (!SUITE_UPDATE_REDIRECT_STATUSES.has(response.status)) {
      return response;
    }
    const location = response.headers.get('location');
    await cancelResponseBody(response);
    signal.throwIfAborted();
    selected();
    if (!location) {
      throw new Error(`Suite update redirect (HTTP ${response.status}) missing Location header`);
    }
    if (hop >= SUITE_UPDATE_MAX_REDIRECTS) {
      throw new Error(`Suite update exceeded redirect limit (${SUITE_UPDATE_MAX_REDIRECTS})`);
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error(`Suite update redirect target is invalid: ${location}`);
    }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new Error(`Suite update redirect must use http or https (got ${next.protocol})`);
    }
    if (current.protocol === 'https:' && next.protocol !== 'https:') {
      throw new Error('Suite update refused HTTPS-to-HTTP downgrade redirect');
    }
    if (next.username || next.password) {
      throw new Error('Suite update redirect must not include credentials');
    }
    const bare = next.hostname.replace(/^\[|\]$/g, '');
    if (!bare || isLoopbackHost(bare) || classifyResolvedAddress(bare) !== null) {
      throw new Error(`Suite update redirect targets a non-public host (${bare || 'empty'})`);
    }
    current = next;
  }
}

export async function applySuiteUpdate(options: SuiteUpdateOptions): Promise<SuiteUpdateResult> {
  // Capture host methods and effect-bearing choices before any network await.
  options = { ...options, io: captureUpdateFileIo(options.io ?? realUpdateFileIo) };
  const io = options.io!;
  const current = () => {
    options.signal?.throwIfAborted();
    synchronous(options.assertCurrent);
  };
  current();
  const plan = resolveSuiteUpdatePlan(options), daemon = nativeDaemon(plan);
  // The directory archives download first, then the programs' files.
  options.onFiles?.([...plan.directories.map(directory => directory.assetName), ...plan.files.map(file => file.assetName)]);
  const directories = plan.directories.map(selection => ({ selection, original: retainNativeUpdateTree(selection.path) }));
  const selected = () => { current(); plan.assertCurrent(); for (const directory of directories) directory.original.assertCurrent(); };
  const prepared: NativeUpdateDirectory[] = [];
  let committed = false;
  try {
    selected();
    const manifest = await withUpdateCancellation({ ...(options.signal ? { signal: options.signal } : {}) }, async signal => {
      const response = await fetchSuiteAsset(options.fetchImpl, `${options.downloadBaseUrl}/${CHECKSUM_MANIFEST_NAME}`, signal, selected);
      if (!response.ok) {
        await cancelResponseBody(response);
        throw new Error('Suite release checksum manifest download failed');
      }
      const text = await readBoundedResponseText(response, 2 * 1024 * 1024, 'suite checksum manifest'); signal.throwIfAborted(); selected();
      const checksums = parseChecksumFile(text);
      // A current suite release is complete. Missing members never downgrade
      // to a binary-only update or a source build on the user's machine.
      for (const file of plan.files) if (!checksums.has(file.assetName)) throw new Error(`Suite release is missing ${file.assetName}`);
      const archives: { readonly selection: typeof plan.directories[number]; readonly bytes: Buffer }[] = [];
      for (const { selection } of directories) {
        const expected = checksums.get(selection.assetName);
        if (!expected) throw new Error(`Suite release is missing ${selection.assetName}`);
        const response = await fetchSuiteAsset(options.fetchImpl, `${options.downloadBaseUrl}/${selection.assetName}`, signal, selected);
        if (!response.ok) {
          await cancelResponseBody(response);
          throw new Error(`Suite directory asset download failed: ${selection.assetName}`);
        }
        const bytes = Buffer.from(await readBoundedResponseBytes(response, 256 * 1024 * 1024, selection.assetName)); signal.throwIfAborted(); selected();
        options.onReceived?.(selection.assetName, bytes.byteLength, bytes.byteLength);
        // One published archive integrity check at download, never a runtime
        // directory identity or a repeated per-file checksum scan.
        verifyChecksum(selection.assetName, sha256(bytes), expected);
        archives.push({ selection, bytes });
      }
      return { text, archives };
    });
    selected();
    for (const [index, archive] of manifest.archives.entries()) {
      selected();
      prepared.push(await prepareNativeUpdateDirectory(archive.selection.path, archive.bytes, {
        stripComponents: 1, expectedRoot: archive.selection.archiveRoot, requiredFiles: archive.selection.requiredFiles, assertCurrent: current,
        retainedTarget: directories[index]!.original, sourceVersion: plan.version,
      }));
    }
    selected();
    const fetchImpl: UpdateFetchLike = (url, init) => url === `${options.downloadBaseUrl}/${CHECKSUM_MANIFEST_NAME}`
      ? Promise.resolve(new Response(manifest.text))
      : init?.redirect !== undefined
        ? options.fetchImpl(url, init)
        : fetchSuiteAsset(options.fetchImpl, url, init?.signal ?? new AbortController().signal, selected);
    const daemonTargets = daemon ? resolveDaemonNativeTargets(daemon.path, options.platform, options.arch) ?? [] : [];
    const daemonPaths = new Set(daemonTargets.map(file => file.path));
    let publishedFiles: (() => void) | undefined;
    let publishedTrees: readonly ReturnType<typeof retainNativeUpdateTree>[] = [];
    await applyVerifiedUpdate({ fetchImpl, downloadBaseUrl: options.downloadBaseUrl, targets: plan.files, io,
      platform: options.platform, native: true, readerExecPath: options.execPath,
      ...(observesUpdateFiles(io) ? { retainPublication(currentFiles: () => void) {
        currentFiles();
        for (const directory of prepared) directory.assertCurrent();
        publishedTrees = plan.directories.map(directory => retainNativeUpdateTree(directory.path));
        for (const directory of prepared) directory.assertCurrent();
        // Transfer the original completed image under the transaction's own
        // before/after proof. Keep native metadata, not the core's byte buffers
        // or released claim descriptors, across the caller's next await.
        const files = retainNativeUpdateSources(plan.files.flatMap(file => ['', '.previous', '.update-download', '.update-previous', '.rollback-exchange'].map(suffix => file.path + suffix)), io);
        const root = retainNativeUpdateDirectory(plan.root);
        currentFiles(); files(); root.assertCurrent();
        publishedFiles = () => {
          root.assertCurrent(); files();
          for (const file of plan.files) if (io.exists(file.path + '.update-transaction')) throw new Error('Published suite has a new unfinished transaction');
          for (const directory of plan.directories) if (io.exists(directory.path + '.directory-update.lock')) throw new Error('Published suite directory has a new unfinished transaction');
          root.assertCurrent();
        };
      } } : {}),
      ...(options.signal ? { signal: options.signal } : {}), onReceived: options.onReceived, assertCurrent: current,
      ...(daemon ? { daemonNative: { execPath: daemon.path, platform: options.platform, arch: options.arch, version: plan.version,
        additionalTargets: plan.files.filter(file => !daemonPaths.has(file.path)),
        ...(options.currentReader ? { currentReader: options.currentReader } : {}) } } : {}),
      beforeCommit(stage) {
        selected();
        for (const program of plan.programs) if (program.readerKind === 'client') {
          assertStagedClientReaderCompatible(program.path, program.path + '.update-download', io, plan.version, program.assetName, stage, true);
        }
        synchronous(options.beforeCommit); selected();
        for (const directory of prepared) directory.assertCurrent();
        for (const directory of prepared) directory.commit();
      },
    });
    committed = true;
    recordProgramsAfterSwap(plan.root);
    const preservedPaths: string[] = [];
    for (const directory of prepared) preservedPaths.push(...directory.finish().preservedPaths);
    const result = Object.freeze({ version: plan.version, programs: Object.freeze(plan.programs.map(program => program.name)),
      files: Object.freeze(plan.files.map(file => Object.freeze({ label: file.label, path: file.path }))),
      directoryPaths: Object.freeze(plan.directories.map(directory => directory.path)), preservedPaths: Object.freeze(preservedPaths) });
    if (publishedFiles) {
      const files = publishedFiles, trees = publishedTrees;
      const current = () => { files(); for (const tree of trees) tree.assertCurrent(); files(); };
      current(); nativeApply(nativeWeakSet, publications, [result, current]);
    }
    return result;
  } catch (error) {
    const uncertain = committed || error instanceof UpdateTransactionError && (error.receipt.committed || error.receipt.recoveryRequired)
      || error instanceof NativeDirectoryUpdateError && error.recoveryRequired;
    if (uncertain) {
      // Leave directory ownership fences intact alongside the actual core
      // transaction receipt. No speculative rollback against unknown bytes.
      const paths = [...plan.directories.map(directory => directory.path), ...prepared.flatMap(directory => [...directory.preserve().preservedPaths]),
        ...(error instanceof NativeDirectoryUpdateError ? error.preservedPaths : []), ...(error instanceof UpdateTransactionError ? error.receipt.recoveryPaths : [])];
      throw new SuiteUpdateRecoveryError(Object.freeze([...new Set(paths)]), [], error,
        committed || error instanceof UpdateTransactionError && error.receipt.committed);
    }
    const problems: unknown[] = [], preservedPaths: string[] = error instanceof NativeDirectoryUpdateError ? [...error.preservedPaths] : [];
    for (const directory of [...prepared].reverse()) {
      try { directory.restore(); preservedPaths.push(...directory.dispose().preservedPaths); } catch (failure) { problems.push(failure); }
    }
    if (problems.length) throw new SuiteUpdateRecoveryError(plan.directories.map(directory => directory.path), problems, error);
    if (preservedPaths.length) throw new SuiteUpdatePreparationError(Object.freeze(preservedPaths), error);
    throw error;
  }
}

export interface SuiteRollbackOptions {
  readonly execPath: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly currentVersion: string;
  readonly webuiDirectory?: string | undefined;
  readonly io?: UpdateFileIo;
  readonly assertCurrent?: (() => void) | undefined;
  readonly beforeCommit?: (() => void) | undefined;
}

/** Restore the complete selected suite together, including its directory
 * assets. Missing or disagreeing previous products refuse before any rename.
 * The original saved release pins are checked once during rollback admission.
 */
export function rollbackSuiteUpdate(options: SuiteRollbackOptions): SuiteUpdateResult {
  const io = captureUpdateFileIo(options.io ?? realUpdateFileIo);
  if (!io.readFile || !io.observe) throw new Error('Suite rollback requires retained native file observations');
  const plan = resolveSuiteUpdatePlan({ ...options, io, version: options.currentVersion });
  const directories: NativeUpdateDirectory[] = [];
  let committed = false, previousVersion: string | undefined;
  try {
    synchronous(options.assertCurrent); plan.assertCurrent();
    for (const selection of plan.directories) directories.push(prepareNativeDirectoryRollback(selection.path, { assertCurrent: options.assertCurrent }));
    const result = rollbackKeptPrevious(plan.files, io, () => {
      synchronous(options.assertCurrent); plan.assertCurrent();
      for (const program of plan.programs) {
        let version: string;
        if (program.readerKind === 'linux-daemon') {
          const previous = inspectDaemonNativeInstallation(program.path, options.platform, options.arch, '.previous', io);
          const installed = inspectDaemonNativeInstallation(program.path, options.platform, options.arch, '', io, { integrity: false });
          if (!previous || !installed) throw new Error('The complete previous daemon is unavailable');
          version = previous.version;
          assertNativeReaderCompatible(program.path, version, io, resolveDaemonInstallationReaders(previous, installed));
        } else {
          const metadata = io.readFile!(program.path + '.readers.json.previous');
          if (metadata.byteLength > 128 * 1024) throw new Error('Previous suite reader metadata is invalid');
          const artifact = parseClientReaderArtifact(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(metadata)));
          if (artifact.packageName !== program.packageName || artifact.target !== plan.target) throw new Error('Previous suite reader identifies a different product');
          version = artifact.version;
          assertStagedClientReaderCompatible(program.path, program.path + '.previous', io, version, program.assetName, undefined, true);
        }
        if (previousVersion !== undefined && version !== previousVersion) throw new Error('Previous suite products have different release versions; refusing a mixed rollback');
        previousVersion = version;
      }
      if (!previousVersion || directories.some(directory => directory.previousVersion !== previousVersion)) {
        throw new Error('Previous suite directory assets do not confirm the same release as its programs');
      }
      synchronous(options.beforeCommit); plan.assertCurrent();
      for (const directory of directories) directory.assertCurrent();
      for (const directory of directories) directory.commit();
    }, { requireComplete: true, native: true, readerExecPath: options.execPath, ...(options.assertCurrent ? { assertCurrent: options.assertCurrent } : {}) });
    if (!result.restored.length || !previousVersion) throw new Error('The suite rollback did not restore a complete release');
    committed = true;
    recordProgramsAfterSwap(plan.root);
    const preservedPaths = directories.flatMap(directory => [...directory.finish().preservedPaths]);
    return Object.freeze({ version: previousVersion, programs: Object.freeze(plan.programs.map(program => program.name)),
      files: Object.freeze(plan.files.map(file => Object.freeze({ label: file.label, path: file.path }))),
      directoryPaths: Object.freeze(plan.directories.map(directory => directory.path)), preservedPaths: Object.freeze(preservedPaths) });
  } catch (error) {
    if (committed || error instanceof UpdateTransactionError && (error.receipt.committed || error.receipt.recoveryRequired)
      || error instanceof NativeDirectoryUpdateError && error.recoveryRequired) {
      const paths = [...plan.directories.map(directory => directory.path), ...directories.flatMap(directory => [...directory.preserve().preservedPaths]),
        ...(error instanceof NativeDirectoryUpdateError ? error.preservedPaths : []), ...(error instanceof UpdateTransactionError ? error.receipt.recoveryPaths : [])];
      throw new SuiteUpdateRecoveryError(Object.freeze([...new Set(paths)]), [], error,
        committed || error instanceof UpdateTransactionError && error.receipt.committed);
    }
    const problems: unknown[] = [], preservedPaths: string[] = error instanceof NativeDirectoryUpdateError ? [...error.preservedPaths] : [];
    for (const directory of [...directories].reverse()) {
      try { directory.restore(); preservedPaths.push(...directory.dispose().preservedPaths); } catch (failure) { problems.push(failure); }
    }
    if (problems.length) throw new SuiteUpdateRecoveryError(plan.directories.map(directory => directory.path), problems, error);
    if (preservedPaths.length) throw new SuiteUpdatePreparationError(Object.freeze(preservedPaths), error);
    throw error;
  }
}

/** Actual host configuration getter, optional only for embedded callers that
 * do not serve an installed WebUI. Never guesses a bundle from old folders. */
export interface SuiteUpdateConfigurationSource { get?(key: string): unknown }
/** Capture effective daemon serving precedence before asynchronous preparation. */
export function retainSuiteUpdateConfiguration(config?: SuiteUpdateConfigurationSource): {
  readonly webuiDirectory: string | undefined;
  assertCurrent(): void;
} {
  const get = config?.get;
  const read = () => configuredSuiteWebuiDirectory({ get: key => get?.call(config, key) });
  const webuiDirectory = read();
  const assertCurrent = () => {
    if (config?.get !== get) throw new Error('Configured WebUI update selection changed');
    const selected = read();
    if (config?.get !== get || selected !== webuiDirectory) throw new Error('Configured WebUI update selection changed');
  };
  assertCurrent(); return Object.freeze({ webuiDirectory, assertCurrent });
}
