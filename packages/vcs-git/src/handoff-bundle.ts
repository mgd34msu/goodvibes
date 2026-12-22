import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isForbiddenHandoffRepoSegment, isSafeHandoffRelativePath } from '@goodvibes/contracts';
import { redactExportText, type ExportRedactionContext } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir } from '@goodvibes/sandbox';
import {
  createWorktree,
  execHardenedGit,
  markProductWorktree,
  removeManagedWorktree,
  type GitWorktreeInfo,
  type VcsContainmentOptions,
} from './index.ts';

const DEFAULT_MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_SCAN_OUTPUT_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_SCAN_OBJECTS = 10_000;
const DEFAULT_MAX_PATCH_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_UNTRACKED_FILES = 64;
const DEFAULT_MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_TOTAL_UNTRACKED_BYTES = 4 * 1024 * 1024;

const STRICT_SHA_RE = /^[0-9a-f]{40,64}$/i;
const STRICT_SHA256_RE = /^[0-9a-f]{64}$/i;
const SHORT_OR_FULL_SHA_RE = /^[0-9a-f]{7,64}$/i;
const PATCH_ALLOWED_MODE_RE = /^(?:100644|100755)$/;
const PATCH_MODE_HEADER_RE = /^(?:(?:new|deleted)\s+file\s+mode|old\s+mode|new\s+mode)\s+(\S+)$/;
const PATCH_INDEX_HEADER_RE = /^index\s+[0-9a-f]+\.\.[0-9a-f]+(?:\s+(\S+))?$/i;
const PATCH_HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)?$/;
const PATCH_BINARY_DIFF_RE = /^Binary files .+ and .+ differ$/;
const PATCH_BINARY_SECTION_RE = /^(?:literal|delta)\s+\d+$/;
const PATCH_SIMILARITY_RE = /^(?:similarity|dissimilarity)\s+index\s+\d+%$/;
const ZERO_OID_RE = /^0+$/;

export class HandoffSecretDetectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandoffSecretDetectedError';
  }
}

export class HandoffPatchRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandoffPatchRejectedError';
  }
}

export interface CreateGitBundleOptions extends VcsContainmentOptions {
  readonly outFile: string;
  readonly revRange?: string | readonly string[] | undefined;
  readonly scrubOnSecretFallback?: boolean | undefined;
  readonly redactionContext?: ExportRedactionContext | undefined;
  readonly maxBundleBytes?: number | undefined;
  readonly maxScanBytes?: number | undefined;
  readonly maxScanObjects?: number | undefined;
}

export interface CreateGitBundleResult {
  readonly bundlePath?: string | undefined;
  readonly bundleSha256: string;
  readonly bundleByteLength: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly branchName: string;
  readonly secretsDetected: boolean;
  readonly scrubbedFallback: boolean;
  readonly scrubbedPatch?: string | undefined;
}

export interface VerifiedBundleHead {
  readonly sha: string;
  readonly ref: string;
}

export interface VerifyGitBundleOptions extends VcsContainmentOptions {
  readonly expectedSha256?: string | undefined;
  readonly maxBundleBytes?: number | undefined;
}

export interface VerifyGitBundleResult {
  readonly valid: boolean;
  readonly heads: readonly VerifiedBundleHead[];
  readonly bundleSha256: string;
  readonly bundleByteLength: number;
  readonly output: string;
  readonly error?: string | undefined;
}

export interface ImportedBundleRef {
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly sha: string;
}

export interface ImportGitBundleOptions extends VerifyGitBundleOptions {}

export interface ImportGitBundleResult {
  readonly handoffId: string;
  readonly refPrefix: string;
  readonly refs: readonly ImportedBundleRef[];
  readonly headSha?: string | undefined;
  readonly bundleSha256: string;
  readonly bundleByteLength: number;
}

export interface HandoffUntrackedFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly contentBase64: string;
  readonly mode: number;
}

export interface CaptureWorkingTreeSnapshotOptions extends VcsContainmentOptions {
  readonly maxPatchBytes?: number | undefined;
  readonly maxUntrackedFiles?: number | undefined;
  readonly maxUntrackedFileBytes?: number | undefined;
  readonly maxTotalUntrackedBytes?: number | undefined;
  readonly scrubOnSecretFallback?: boolean | undefined;
  readonly redactionContext?: ExportRedactionContext | undefined;
}

export interface WorkingTreeSnapshotResult {
  readonly stagedPatch: string;
  readonly unstagedPatch: string;
  readonly workingTreePatch?: string | undefined;
  readonly untrackedFiles: readonly HandoffUntrackedFileEntry[];
  readonly skippedPaths: readonly { readonly path: string; readonly reason: string }[];
  readonly secretsDetected: boolean;
  readonly scrubbedFallback: boolean;
}

export interface MaterializeHandoffWorktreeOptions extends VcsContainmentOptions {
  readonly baseRef?: string | undefined;
  readonly workingTreePatch?: string | undefined;
  readonly stagedPatch?: string | undefined;
  readonly unstagedPatch?: string | undefined;
  readonly untrackedFiles?: readonly HandoffUntrackedFileEntry[] | undefined;
}

export interface MaterializeHandoffWorktreeResult {
  readonly worktree: GitWorktreeInfo;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly appliedPatches: number;
  readonly writtenUntrackedFiles: readonly string[];
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function isPathInsideDir(candidate: string, ancestor: string): boolean {
  const rel = relative(ancestor, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

function lstatOrNull(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code === 'ENOENT') return null;
    throw err;
  }
}

export function assertSafeHandoffRelativePath(rawPath: string, label = 'handoff path'): string {
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new HandoffPatchRejectedError(`Unsafe ${label} (control characters): "${rawPath}"`);
  }
  const clean = rawPath.trim();
  if (
    !clean
    || rawPath !== clean
    || clean.startsWith('/')
    || /^[A-Za-z]:/.test(clean)
    || clean.includes('\\')
    || clean.includes('"')
  ) {
    throw new HandoffPatchRejectedError(`Unsafe ${label}: "${rawPath}"`);
  }
  const segments = clean.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || isForbiddenHandoffRepoSegment(seg)) {
      throw new HandoffPatchRejectedError(`Forbidden ${label} segment "${seg}" in "${clean}"`);
    }
  }
  if (!isSafeHandoffRelativePath(clean)) {
    throw new HandoffPatchRejectedError(`Unsafe ${label}: "${rawPath}"`);
  }
  return clean;
}

export function sanitizeHandoffSlug(handoffId: string): string {
  const trimmed = handoffId.trim();
  if (!trimmed || /[\x00-\x1f\x7f/\\]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid handoffId: "${handoffId}"`);
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!slug) {
    throw new Error(`Invalid handoffId (empty after slug normalization): "${handoffId}"`);
  }
  return slug;
}

function assertSafeRevSpec(spec: string): string {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new Error(`Invalid git revSpec: "${spec}"`);
  }
  return trimmed;
}

function assertSafeBundleFilePath(filePath: string, label: string): string {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${filePath}"`);
  }
  return resolve(trimmed);
}

function assertSafeIsolatedRefLeaf(sourceRef: string): string {
  const trimmed = sourceRef.trim();
  let leaf = trimmed;
  if (leaf === 'HEAD') return 'HEAD';
  if (leaf.startsWith('refs/')) {
    leaf = leaf.slice('refs/'.length);
  }
  if (
    !leaf
    || leaf.startsWith('/')
    || leaf.endsWith('/')
    || leaf.startsWith('.')
    || leaf.endsWith('.')
    || leaf.endsWith('.lock')
    || leaf.includes('//')
    || leaf.includes('..')
    || leaf.includes('@{')
    || /[\x00-\x20\x7f~^:?*[\\]/.test(leaf)
  ) {
    throw new Error(`Unsafe ref name in git bundle: "${sourceRef}"`);
  }
  for (const seg of leaf.split('/')) {
    if (!seg || seg.startsWith('.') || seg.endsWith('.') || seg.endsWith('.lock')) {
      throw new Error(`Unsafe ref segment in git bundle: "${sourceRef}"`);
    }
  }
  return leaf;
}

async function runHardenedBundleGit(
  cwd: string,
  args: readonly string[],
  options?: {
    readonly maxOutputBytes?: number | undefined;
    readonly timeoutMs?: number | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
    readonly extraRoBinds?: readonly string[] | undefined;
  } & VcsContainmentOptions,
): Promise<{
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly truncated: boolean;
}> {
  const fsckArgs = [
    '-c', 'transfer.fsckObjects=true',
    '-c', 'receive.fsckObjects=true',
    '-c', 'fetch.fsckObjects=true',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'diff.mnemonicPrefix=false',
    '-c', 'diff.noprefix=false',
    ...args,
  ];
  return execHardenedGit(cwd, fsckArgs, {
    timeoutMs: options?.timeoutMs ?? 60_000,
    maxOutputBytes: options?.maxOutputBytes ?? DEFAULT_MAX_SCAN_OUTPUT_BYTES,
    ...(options?.requireOsContainment !== undefined ? { requireOsContainment: options.requireOsContainment } : {}),
    ...(options?.useBubblewrap !== undefined ? { useBubblewrap: options.useBubblewrap } : {}),
    ...(options?.extraRwBinds !== undefined ? { extraRwBinds: options.extraRwBinds } : {}),
    ...(options?.extraRoBinds !== undefined ? { extraRoBinds: options.extraRoBinds } : {}),
  });
}

function normalizeBinaryBytesForSecretScan(bytes: Buffer): string {
  // Map NUL bytes to newlines so plaintext secrets embedded inside binary blobs are still scanned cleanly.
  const utf8View = bytes.toString('utf8').replace(/\0/g, '\n');
  const latin1View = bytes.toString('latin1').replace(/\0/g, '\n');
  return utf8View === latin1View ? utf8View : `${utf8View}\n${latin1View}`;
}

function parseBundleHeads(output: string): VerifiedBundleHead[] {
  const heads: VerifiedBundleHead[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{40,64})\s+(\S.*)$/i.exec(line);
    if (!match) continue;
    heads.push({ sha: match[1]!.toLowerCase(), ref: match[2]!.trim() });
  }
  return heads;
}

/**
 * Create a hardened git bundle (`git bundle create <outFile> <revRange>`) while scanning
 * commit diffs and commit messages with `@goodvibes/redaction` (`redactExportText`).
 * Fails closed on detected secrets unless `scrubOnSecretFallback: true`, in which case
 * no unredacted bundle is written and a scrubbed unified patch fallback is returned.
 */
export async function createGitBundle(
  cwd: string,
  opts: CreateGitBundleOptions,
): Promise<CreateGitBundleResult> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const resolvedOut = assertSafeBundleFilePath(opts.outFile, 'outFile');
  const maxBundleBytes = opts.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  const maxScanBytes = opts.maxScanBytes ?? DEFAULT_MAX_SCAN_OUTPUT_BYTES;
  const maxScanObjects = opts.maxScanObjects ?? DEFAULT_MAX_SCAN_OBJECTS;

  const revSpecs: string[] = Array.isArray(opts.revRange)
    ? opts.revRange.map((r) => assertSafeRevSpec(r))
    : typeof opts.revRange === 'string' && opts.revRange.trim().length > 0
      ? opts.revRange.trim().split(/\s+/).map((r) => assertSafeRevSpec(r))
      : ['HEAD'];
  if (revSpecs.length === 0) {
    throw new Error('createGitBundle requires at least one revSpec');
  }

  // Resolve branch, headSha, and baseSha before export.
  const headRes = await runHardenedBundleGit(safeCwd, ['rev-parse', '--verify', 'HEAD'], opts);
  if (!headRes.ok || !SHORT_OR_FULL_SHA_RE.test(headRes.stdout.trim())) {
    throw new Error(`Cannot resolve HEAD for git bundle: ${headRes.stderr || headRes.stdout}`);
  }
  const headSha = headRes.stdout.trim().toLowerCase();
  const branchRes = await runHardenedBundleGit(safeCwd, ['rev-parse', '--abbrev-ref', 'HEAD'], opts);
  const branchName = branchRes.ok && branchRes.stdout.trim() ? branchRes.stdout.trim() : 'HEAD';

  let baseSha = headSha;
  const firstSpec = revSpecs[0]!;
  if (firstSpec.includes('..')) {
    const [rawBase] = firstSpec.split('..');
    if (rawBase && rawBase.trim()) {
      const baseRes = await runHardenedBundleGit(safeCwd, ['rev-parse', '--verify', rawBase.trim()], opts);
      if (baseRes.ok && SHORT_OR_FULL_SHA_RE.test(baseRes.stdout.trim())) {
        baseSha = baseRes.stdout.trim().toLowerCase();
      }
    }
  } else {
    const rootRes = await runHardenedBundleGit(safeCwd, ['rev-list', '--max-parents=0', 'HEAD'], opts);
    const rootLine = rootRes.stdout.trim().split(/\r?\n/)[0]?.trim();
    if (rootRes.ok && rootLine && SHORT_OR_FULL_SHA_RE.test(rootLine)) {
      baseSha = rootLine.toLowerCase();
    }
  }

  // Secret-scan ALL reachable commit messages and diffs across all parents (no --first-parent) BEFORE creating the bundle.
  const scanRes = await runHardenedBundleGit(
    safeCwd,
    ['log', '--root', '-m', '--format=%H%n%B%n---GV-COMMIT-SEP---', '-p', '--no-ext-diff', '--no-textconv', ...revSpecs],
    { ...opts, maxOutputBytes: maxScanBytes },
  );
  if (!scanRes.ok) {
    throw new Error(`Failed to scan commit history for secrets: ${scanRes.stderr || scanRes.stdout}`);
  }
  if (scanRes.truncated) {
    throw new HandoffSecretDetectedError(
      'Refused to create git handoff bundle: commit history exceeded secret-scan output limit',
    );
  }

  let secretDetectedInHistory = false;
  const redactedHistory = redactExportText(scanRes.stdout, opts.redactionContext);
  if (redactedHistory !== scanRes.stdout) {
    secretDetectedInHistory = true;
  }

  // Enumerate and scan ALL reachable objects (commits, annotated tags, trees, and blobs including merged side branches,
  // deleted-before-merge blobs, symlink targets, and binary/NUL-byte files) that `git bundle create` will pack.
  if (!secretDetectedInHistory) {
    const revListRes = await runHardenedBundleGit(
      safeCwd,
      ['rev-list', '--objects', ...revSpecs],
      { ...opts, maxOutputBytes: maxScanBytes },
    );
    if (!revListRes.ok) {
      throw new Error(`Failed to enumerate reachable objects for secret scan: ${revListRes.stderr || revListRes.stdout}`);
    }
    if (revListRes.truncated) {
      throw new HandoffSecretDetectedError(
        'Refused to create git handoff bundle: reachable object manifest exceeded secret-scan output limit',
      );
    }
    if (redactExportText(revListRes.stdout, opts.redactionContext) !== revListRes.stdout) {
      secretDetectedInHistory = true;
    }
    const objectOids = new Set<string>();
    if (!secretDetectedInHistory) {
      for (const line of revListRes.stdout.split(/\r?\n/)) {
        const spaceIdx = line.indexOf(' ');
        const oid = (spaceIdx === -1 ? line : line.slice(0, spaceIdx)).trim();
        if (!oid || ZERO_OID_RE.test(oid) || !STRICT_SHA_RE.test(oid)) continue;
        objectOids.add(oid.toLowerCase());
        if (objectOids.size > maxScanObjects) {
          throw new HandoffSecretDetectedError(
            `Refused to create git handoff bundle: reachable object count exceeded secret-scan limit (${maxScanObjects})`,
          );
        }
      }
    }
    let totalScannedBytes = 0;
    if (!secretDetectedInHistory) {
      for (const oid of objectOids) {
        const remaining = maxScanBytes - totalScannedBytes;
        if (remaining <= 0) {
          throw new HandoffSecretDetectedError(
            'Refused to create git handoff bundle: reachable object contents exceeded secret-scan output limit',
          );
        }
        const objRes = await runHardenedBundleGit(
          safeCwd,
          ['cat-file', '-p', oid],
          { ...opts, maxOutputBytes: remaining },
        );
        if (!objRes.ok) {
          throw new Error(`Failed to read object ${oid} during secret scan: ${objRes.stderr || objRes.stdout}`);
        }
        if (objRes.truncated) {
          throw new HandoffSecretDetectedError(
            `Refused to create git handoff bundle: object ${oid} exceeded secret-scan output limit`,
          );
        }
        totalScannedBytes += Buffer.byteLength(objRes.stdout, 'utf8');
        const normalizedObj = objRes.stdout.replace(/\0/g, '\n');
        if (redactExportText(normalizedObj, opts.redactionContext) !== normalizedObj) {
          secretDetectedInHistory = true;
          break;
        }
      }
    }
  }

  if (secretDetectedInHistory) {
    if (!opts.scrubOnSecretFallback) {
      throw new HandoffSecretDetectedError(
        'Refused to create git handoff bundle: secret material detected in commit diffs, blobs, tags, or messages',
      );
    }
    return {
      bundleSha256: '',
      bundleByteLength: 0,
      baseSha,
      headSha,
      branchName,
      secretsDetected: true,
      scrubbedFallback: true,
      scrubbedPatch: redactedHistory,
    };
  }

  mkdirSync(dirname(resolvedOut), { recursive: true });
  const existingOutSt = lstatOrNull(resolvedOut);
  if (existingOutSt !== null && (existingOutSt.isSymbolicLink() || !existingOutSt.isFile())) {
    throw new Error(`Refused to overwrite non-regular bundle output path: "${resolvedOut}"`);
  }

  const createRes = await runHardenedBundleGit(
    safeCwd,
    ['bundle', 'create', resolvedOut, ...revSpecs],
    { ...opts, extraRwBinds: [dirname(resolvedOut)] },
  );
  if (!createRes.ok) {
    try { rmSync(resolvedOut, { force: true }); } catch { /* ignore */ }
    throw new Error(`git bundle create failed: ${createRes.stderr || createRes.stdout}`);
  }

  const outSt = lstatSync(resolvedOut);
  if (outSt.isSymbolicLink() || !outSt.isFile()) {
    throw new Error(`Created git bundle is not a regular file: "${resolvedOut}"`);
  }
  if (outSt.size > maxBundleBytes) {
    try { rmSync(resolvedOut, { force: true }); } catch { /* ignore */ }
    throw new Error(`Git bundle size (${outSt.size} bytes) exceeds limit (${maxBundleBytes} bytes)`);
  }

  const rawBytes = readFileSync(resolvedOut);
  return {
    bundlePath: resolvedOut,
    bundleSha256: sha256Hex(rawBytes),
    bundleByteLength: rawBytes.byteLength,
    baseSha,
    headSha,
    branchName,
    secretsDetected: false,
    scrubbedFallback: false,
  };
}

/**
 * Verify a git bundle against `cwd` using `git bundle verify` under strict fsck and
 * `core.hooksPath=/dev/null` + `protocol.file.allow=never`.
 */
export async function verifyGitBundle(
  cwd: string,
  bundlePath: string,
  opts?: VerifyGitBundleOptions,
): Promise<VerifyGitBundleResult> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const resolvedBundle = assertSafeBundleFilePath(bundlePath, 'bundlePath');
  const maxBundleBytes = opts?.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;

  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(resolvedBundle);
  } catch {
    return {
      valid: false,
      heads: [],
      bundleSha256: '',
      bundleByteLength: 0,
      output: '',
      error: `Bundle file not found: "${resolvedBundle}"`,
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      valid: false,
      heads: [],
      bundleSha256: '',
      bundleByteLength: 0,
      output: '',
      error: `Bundle path must be a regular non-symlink file: "${resolvedBundle}"`,
    };
  }
  if (st.size === 0 || st.size > maxBundleBytes) {
    return {
      valid: false,
      heads: [],
      bundleSha256: '',
      bundleByteLength: st.size,
      output: '',
      error: `Bundle size (${st.size} bytes) is invalid or exceeds limit (${maxBundleBytes} bytes)`,
    };
  }

  const rawBytes = readFileSync(resolvedBundle);
  const actualSha = sha256Hex(rawBytes);
  if (opts?.expectedSha256 !== undefined) {
    if (!STRICT_SHA256_RE.test(opts.expectedSha256) || opts.expectedSha256.toLowerCase() !== actualSha) {
      return {
        valid: false,
        heads: [],
        bundleSha256: actualSha,
        bundleByteLength: rawBytes.byteLength,
        output: '',
        error: `Bundle SHA-256 mismatch (expected ${opts.expectedSha256 || '<empty>'}, got ${actualSha})`,
      };
    }
  }

  const bundleRoBinds = [resolvedBundle];
  const verifyRes = await runHardenedBundleGit(
    safeCwd,
    ['bundle', 'verify', '--', resolvedBundle],
    { ...opts, extraRoBinds: bundleRoBinds },
  );
  if (!verifyRes.ok) {
    return {
      valid: false,
      heads: [],
      bundleSha256: actualSha,
      bundleByteLength: rawBytes.byteLength,
      output: `${verifyRes.stdout}\n${verifyRes.stderr}`.trim(),
      error: verifyRes.stderr.trim() || verifyRes.stdout.trim() || 'git bundle verify failed',
    };
  }

  const listRes = await runHardenedBundleGit(
    safeCwd,
    ['bundle', 'list-heads', '--', resolvedBundle],
    { ...opts, extraRoBinds: bundleRoBinds },
  );
  const heads = listRes.ok ? parseBundleHeads(listRes.stdout) : [];
  return {
    valid: true,
    heads,
    bundleSha256: actualSha,
    bundleByteLength: rawBytes.byteLength,
    output: verifyRes.stdout.trim(),
  };
}

/**
 * Verify, unbundle, and install refs from `bundlePath` exclusively under isolated
 * `refs/goodvibes/handoff/<handoffId>/*` using `git bundle verify` + `git bundle unbundle`
 * + `git update-ref` under `transfer.fsckObjects=true`, `receive.fsckObjects=true`,
 * `core.hooksPath=/dev/null`, and `protocol.file.allow=never`.
 */
export async function importGitBundle(
  cwd: string,
  bundlePath: string,
  handoffId: string,
  opts?: ImportGitBundleOptions,
): Promise<ImportGitBundleResult> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const resolvedBundle = assertSafeBundleFilePath(bundlePath, 'bundlePath');
  const slug = sanitizeHandoffSlug(handoffId);

  const verified = await verifyGitBundle(safeCwd, resolvedBundle, opts);
  if (!verified.valid) {
    throw new Error(`Git bundle verification failed: ${verified.error ?? 'invalid bundle'}`);
  }

  const unbundleRes = await runHardenedBundleGit(
    safeCwd,
    ['bundle', 'unbundle', '--', resolvedBundle],
    { ...opts, extraRoBinds: [resolvedBundle] },
  );
  if (!unbundleRes.ok) {
    throw new Error(`git bundle unbundle failed: ${unbundleRes.stderr || unbundleRes.stdout}`);
  }

  const unbundledHeads = parseBundleHeads(unbundleRes.stdout);
  if (unbundledHeads.length === 0) {
    throw new Error('git bundle unbundle succeeded but produced no refs');
  }

  const refPrefix = `refs/goodvibes/handoff/${slug}`;
  const importedRefs: ImportedBundleRef[] = [];
  let headSha: string | undefined;

  for (const entry of unbundledHeads) {
    if (!STRICT_SHA_RE.test(entry.sha)) {
      throw new Error(`Invalid object SHA from bundle unbundle: "${entry.sha}"`);
    }
    const objCheck = await runHardenedBundleGit(safeCwd, ['cat-file', '-t', entry.sha], opts);
    if (!objCheck.ok) {
      throw new Error(`Unbundled object ${entry.sha} is missing or corrupt`);
    }
    const leaf = assertSafeIsolatedRefLeaf(entry.ref);
    const targetRef = `${refPrefix}/${leaf}`;
    const updRes = await runHardenedBundleGit(
      safeCwd,
      ['update-ref', '--', targetRef, entry.sha],
      opts,
    );
    if (!updRes.ok) {
      throw new Error(`git update-ref failed for "${targetRef}": ${updRes.stderr || updRes.stdout}`);
    }
    importedRefs.push({
      sourceRef: entry.ref,
      targetRef,
      sha: entry.sha,
    });
    if (entry.ref === 'HEAD' || headSha === undefined) {
      headSha = entry.sha;
    }
  }

  return {
    handoffId: slug,
    refPrefix,
    refs: importedRefs,
    ...(headSha !== undefined ? { headSha } : {}),
    bundleSha256: verified.bundleSha256,
    bundleByteLength: verified.bundleByteLength,
  };
}

/**
 * Capture staged diff, unstaged diff, and a bounded manifest of non-symlink untracked files
 * (excluding `.git/`, `.goodvibes/`, `.gitmodules`, and symlink escapes), secret-scanning all
 * patches and UTF-8 untracked content before export.
 */
export async function captureWorkingTreeSnapshot(
  cwd: string,
  opts?: CaptureWorkingTreeSnapshotOptions,
): Promise<WorkingTreeSnapshotResult> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const realCwd = realpathSync(safeCwd);
  const maxPatchBytes = opts?.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
  const maxUntrackedFiles = opts?.maxUntrackedFiles ?? DEFAULT_MAX_UNTRACKED_FILES;
  const maxUntrackedFileBytes = opts?.maxUntrackedFileBytes ?? DEFAULT_MAX_UNTRACKED_FILE_BYTES;
  const maxTotalUntrackedBytes = opts?.maxTotalUntrackedBytes ?? DEFAULT_MAX_TOTAL_UNTRACKED_BYTES;

  const stagedRes = await runHardenedBundleGit(
    safeCwd,
    ['diff', '--cached', '--no-ext-diff', '--no-textconv'],
    { ...opts, maxOutputBytes: maxPatchBytes },
  );
  if (!stagedRes.ok) {
    throw new Error(`Failed to capture staged diff: ${stagedRes.stderr || stagedRes.stdout}`);
  }
  if (stagedRes.truncated) {
    throw new Error(`Staged diff exceeded maxPatchBytes (${maxPatchBytes})`);
  }

  const unstagedRes = await runHardenedBundleGit(
    safeCwd,
    ['diff', '--no-ext-diff', '--no-textconv'],
    { ...opts, maxOutputBytes: maxPatchBytes },
  );
  if (!unstagedRes.ok) {
    throw new Error(`Failed to capture unstaged diff: ${unstagedRes.stderr || unstagedRes.stdout}`);
  }
  if (unstagedRes.truncated) {
    throw new Error(`Unstaged diff exceeded maxPatchBytes (${maxPatchBytes})`);
  }

  let rawWorkingTreePatch: string | undefined;
  const headCheck = await runHardenedBundleGit(safeCwd, ['rev-parse', '--verify', 'HEAD'], opts);
  if (headCheck.ok) {
    const headDiffRes = await runHardenedBundleGit(
      safeCwd,
      ['diff', 'HEAD', '--no-ext-diff', '--no-textconv'],
      { ...opts, maxOutputBytes: maxPatchBytes },
    );
    if (!headDiffRes.ok) {
      throw new Error(`Failed to capture working-tree diff: ${headDiffRes.stderr || headDiffRes.stdout}`);
    }
    if (headDiffRes.truncated) {
      throw new Error(`Working-tree diff exceeded maxPatchBytes (${maxPatchBytes})`);
    }
    if (headDiffRes.stdout.length > 0) {
      rawWorkingTreePatch = headDiffRes.stdout;
    }
  } else if (stagedRes.stdout || unstagedRes.stdout) {
    rawWorkingTreePatch = `${stagedRes.stdout}${unstagedRes.stdout}`;
  }

  const lsRes = await runHardenedBundleGit(
    safeCwd,
    ['ls-files', '--others', '--exclude-standard', '-z'],
    { ...opts, maxOutputBytes: 4 * 1024 * 1024 },
  );
  if (!lsRes.ok) {
    throw new Error(`Failed to list untracked files: ${lsRes.stderr || lsRes.stdout}`);
  }
  if (lsRes.truncated) {
    throw new Error('Failed to list untracked files: output exceeded maximum buffer limit and was truncated');
  }

  const skippedPaths: Array<{ readonly path: string; readonly reason: string }> = [];
  const rawUntracked: Array<{ readonly path: string; readonly bytes: Buffer; readonly mode: number }> = [];
  let totalUntrackedBytes = 0;

  for (const relPath of lsRes.stdout.split('\0')) {
    if (!relPath) continue;
    let safeRel: string;
    try {
      safeRel = assertSafeHandoffRelativePath(relPath, 'untracked file path');
    } catch {
      skippedPaths.push({ path: relPath, reason: 'forbidden-path' });
      continue;
    }
    const absPath = resolve(realCwd, safeRel);
    if (!isPathInsideDir(absPath, realCwd)) {
      skippedPaths.push({ path: safeRel, reason: 'outside-workspace' });
      continue;
    }

    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(absPath);
    } catch {
      skippedPaths.push({ path: safeRel, reason: 'unreadable' });
      continue;
    }
    if (st.isSymbolicLink()) {
      skippedPaths.push({ path: safeRel, reason: 'symlink' });
      continue;
    }
    if (!st.isFile()) {
      skippedPaths.push({ path: safeRel, reason: 'non-regular' });
      continue;
    }
    let realTarget: string;
    try {
      realTarget = realpathSync(absPath);
    } catch {
      skippedPaths.push({ path: safeRel, reason: 'unreadable' });
      continue;
    }
    if (!isPathInsideDir(realTarget, realCwd)) {
      skippedPaths.push({ path: safeRel, reason: 'symlink-escape' });
      continue;
    }
    if (rawUntracked.length >= maxUntrackedFiles) {
      skippedPaths.push({ path: safeRel, reason: 'max-files-exceeded' });
      continue;
    }
    if (st.size > maxUntrackedFileBytes) {
      skippedPaths.push({ path: safeRel, reason: 'file-too-large' });
      continue;
    }
    if (totalUntrackedBytes + st.size > maxTotalUntrackedBytes) {
      skippedPaths.push({ path: safeRel, reason: 'total-size-exceeded' });
      continue;
    }
    const bytes = readFileSync(absPath);
    totalUntrackedBytes += bytes.byteLength;
    rawUntracked.push({
      path: safeRel,
      bytes,
      mode: (st.mode & 0o111) !== 0 ? 0o755 : 0o644,
    });
  }

  // Secret-scan patches and UTF-8 untracked file contents before export.
  let secretsDetected = false;
  const scanOrScrub = (text: string, label: string): string => {
    const redacted = redactExportText(text, opts?.redactionContext);
    if (redacted !== text) {
      secretsDetected = true;
      if (!opts?.scrubOnSecretFallback) {
        throw new HandoffSecretDetectedError(
          `Refused to capture working-tree snapshot: secret material detected in ${label}`,
        );
      }
      return redacted;
    }
    return text;
  };

  const stagedPatch = scanOrScrub(stagedRes.stdout, 'staged diff');
  const unstagedPatch = scanOrScrub(unstagedRes.stdout, 'unstaged diff');
  const workingTreePatch = rawWorkingTreePatch !== undefined
    ? scanOrScrub(rawWorkingTreePatch, 'working-tree diff')
    : undefined;

  // Also scan any staged or unstaged binary/NUL-byte tracked files that `git diff` elides as "Binary files differ".
  const scanBinaryTrackedDiff = async (cached: boolean): Promise<void> => {
    const scope = cached ? 'staged' : 'unstaged';
    const numstatRes = await runHardenedBundleGit(
      safeCwd,
      cached
        ? ['diff', '--cached', '--numstat', '-z', '--no-ext-diff', '--no-textconv']
        : ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv'],
      { ...opts, maxOutputBytes: maxPatchBytes },
    );
    if (!numstatRes.ok) {
      throw new HandoffSecretDetectedError(
        `Refused to capture working-tree snapshot: failed to inspect ${scope} binary diff manifest for secret scanning`,
      );
    }
    if (numstatRes.truncated) {
      throw new HandoffSecretDetectedError(
        `Refused to capture working-tree snapshot: ${scope} binary diff manifest exceeded secret-scan limit (${maxPatchBytes})`,
      );
    }
    const tokens = numstatRes.stdout.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) continue;
      const parts = tok.split('\t');
      if (parts.length < 3) continue;
      let rel = parts.slice(2).join('\t');
      if (rel === '' && i + 2 < tokens.length) {
        // Rename/copy record in `-z` format: `ADD\tDEL\t\0OLD\0NEW\0`
        rel = tokens[i + 2] ?? '';
        i += 2;
      }
      if (parts[0] !== '-' || parts[1] !== '-' || !rel) continue;
      let rawBytes: Buffer | undefined;
      if (cached) {
        const blobRes = await runHardenedBundleGit(
          safeCwd,
          ['show', `:${rel}`],
          { ...opts, maxOutputBytes: maxPatchBytes },
        );
        if (blobRes.truncated) {
          throw new HandoffSecretDetectedError(
            `Refused to capture working-tree snapshot: binary staged file "${rel}" exceeded secret-scan limit (${maxPatchBytes})`,
          );
        }
        if (blobRes.ok) {
          rawBytes = Buffer.from(blobRes.stdout, 'utf8');
        }
      } else {
        const abs = resolve(realCwd, rel);
        if (isPathInsideDir(abs, realCwd)) {
          const st = lstatOrNull(abs);
          if (st !== null && !st.isSymbolicLink() && st.isFile()) {
            if (st.size > maxPatchBytes) {
              throw new HandoffSecretDetectedError(
                `Refused to capture working-tree snapshot: binary unstaged file "${rel}" exceeded maxPatchBytes (${maxPatchBytes}) and could not be secret-scanned`,
              );
            }
            try {
              rawBytes = readFileSync(abs);
            } catch {
              // ignore unreadable working tree entry
            }
          }
        }
      }
      if (!rawBytes) continue;
      const scanView = normalizeBinaryBytesForSecretScan(rawBytes);
      if (redactExportText(scanView, opts?.redactionContext) !== scanView) {
        secretsDetected = true;
        if (!opts?.scrubOnSecretFallback) {
          throw new HandoffSecretDetectedError(
            `Refused to capture working-tree snapshot: secret material detected in binary ${scope} file "${rel}"`,
          );
        }
      }
    }
  };
  await scanBinaryTrackedDiff(true);
  await scanBinaryTrackedDiff(false);

  const untrackedFiles: HandoffUntrackedFileEntry[] = [];
  for (const item of rawUntracked) {
    let finalBytes = item.bytes;
    if (!item.bytes.includes(0)) {
      const asText = item.bytes.toString('utf8');
      const scrubbed = scanOrScrub(asText, `untracked file "${item.path}"`);
      if (scrubbed !== asText) {
        finalBytes = Buffer.from(scrubbed, 'utf8');
      }
    } else {
      const scanView = normalizeBinaryBytesForSecretScan(item.bytes);
      const redacted = redactExportText(scanView, opts?.redactionContext);
      if (redacted !== scanView) {
        secretsDetected = true;
        if (!opts?.scrubOnSecretFallback) {
          throw new HandoffSecretDetectedError(
            `Refused to capture working-tree snapshot: secret material detected in binary untracked file "${item.path}"`,
          );
        }
        // Binary files cannot be safely redacted in place without corrupting binary structure; omit on fallback.
        skippedPaths.push({ path: item.path, reason: 'binary-secret-omitted' });
        continue;
      }
    }
    untrackedFiles.push({
      path: item.path,
      sha256: sha256Hex(finalBytes),
      sizeBytes: finalBytes.byteLength,
      contentBase64: finalBytes.toString('base64'),
      mode: item.mode,
    });
  }

  return {
    stagedPatch,
    unstagedPatch,
    ...(workingTreePatch !== undefined ? { workingTreePatch } : {}),
    untrackedFiles,
    skippedPaths,
    secretsDetected,
    scrubbedFallback: secretsDetected && opts?.scrubOnSecretFallback === true,
  };
}

function parseDiffGitHeaderPaths(line: string): { readonly src: string; readonly dst: string } | null {
  if (!line.startsWith('diff --git ')) return null;
  const rest = line.slice('diff --git '.length);
  // Reject C-quoted filenames outright so escaped characters/control chars can never smuggle paths.
  if (rest.startsWith('"') || !rest.startsWith('a/')) return null;
  const body = rest.slice(2);
  // Find all candidate ` b/` split points.
  const candidates: Array<{ readonly src: string; readonly dst: string }> = [];
  let idx = body.indexOf(' b/');
  while (idx !== -1) {
    const src = body.slice(0, idx);
    const dst = body.slice(idx + 3);
    if (src.length > 0 && dst.length > 0 && !dst.startsWith('"')) {
      candidates.push({ src, dst });
    }
    idx = body.indexOf(' b/', idx + 1);
  }
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;
  // For ambiguous filenames containing " b/", prefer an exact same-path edit (`src === dst`).
  const exact = candidates.find((c) => c.src === c.dst);
  return exact ?? null;
}

/**
 * Statefully parse a unified diff patch (tracking header vs. `@@` hunk line counters) and enforce:
 * - Strict mode ALLOWLIST (`100644` / `100755` ONLY — rejecting `0120000`, `120777`, `0160000`, etc.)
 * - Strict `a/` and `b/` path prefix requirement matching `git apply -p1` (preventing `-p1` strip mismatches)
 * - Consistency between `diff --git`, `---`, `+++`, `rename`, and `copy` paths
 * - Rejection of binary patches (`GIT binary patch`, `Binary files ... differ`, `literal`/`delta`)
 * - Rejection of `.git/`, `.goodvibes/`, `.gitmodules`, and path traversal before `git apply`.
 */
export function validateHandoffPatch(patch: string): readonly string[] {
  const normalized = patch.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const targetPaths = new Set<string>();

  let state: 'header' | 'hunk' = 'header';
  let oldRemaining = 0;
  let newRemaining = 0;

  let diffSrc: string | undefined;
  let diffDst: string | undefined;
  let sawMinus = false;
  let sawPlus = false;
  let minusRel: string | null | undefined;
  let plusRel: string | null | undefined;
  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let copyFrom: string | undefined;
  let copyTo: string | undefined;

  const finalizeFileSection = (): void => {
    if (diffSrc !== undefined && minusRel !== undefined && minusRel !== null && minusRel !== diffSrc) {
      throw new HandoffPatchRejectedError(`Handoff patch rejected: diff --git source "${diffSrc}" disagrees with --- "${minusRel}"`);
    }
    if (diffDst !== undefined && plusRel !== undefined && plusRel !== null && plusRel !== diffDst) {
      throw new HandoffPatchRejectedError(`Handoff patch rejected: diff --git destination "${diffDst}" disagrees with +++ "${plusRel}"`);
    }
    if (diffSrc !== undefined && renameFrom !== undefined && renameFrom !== diffSrc) {
      throw new HandoffPatchRejectedError(`Handoff patch rejected: rename from "${renameFrom}" disagrees with diff --git source "${diffSrc}"`);
    }
    if (diffDst !== undefined && renameTo !== undefined && renameTo !== diffDst) {
      throw new HandoffPatchRejectedError(`Handoff patch rejected: rename to "${renameTo}" disagrees with diff --git destination "${diffDst}"`);
    }
    if (diffSrc !== undefined && copyFrom !== undefined && copyFrom !== diffSrc) {
      throw new HandoffPatchRejectedError(`Handoff patch rejected: copy from "${copyFrom}" disagrees with diff --git source "${diffSrc}"`);
    }
    if (diffDst !== undefined && copyTo !== undefined && copyTo !== diffDst) {
      throw new HandoffPatchRejectedError(`Handoff patch rejected: copy to "${copyTo}" disagrees with diff --git destination "${diffDst}"`);
    }
    diffSrc = undefined;
    diffDst = undefined;
    sawMinus = false;
    sawPlus = false;
    minusRel = undefined;
    plusRel = undefined;
    renameFrom = undefined;
    renameTo = undefined;
    copyFrom = undefined;
    copyTo = undefined;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (state === 'hunk') {
      if (line === '\\ No newline at end of file') {
        continue;
      }
      if (line.startsWith(' ')) {
        if (oldRemaining <= 0 || newRemaining <= 0) {
          throw new HandoffPatchRejectedError('Handoff patch rejected: hunk context line overflows hunk bounds');
        }
        oldRemaining -= 1;
        newRemaining -= 1;
      } else if (line.startsWith('-')) {
        if (oldRemaining <= 0) {
          throw new HandoffPatchRejectedError('Handoff patch rejected: hunk deletion line overflows hunk bounds');
        }
        oldRemaining -= 1;
      } else if (line.startsWith('+')) {
        if (newRemaining <= 0) {
          throw new HandoffPatchRejectedError('Handoff patch rejected: hunk addition line overflows hunk bounds');
        }
        newRemaining -= 1;
      } else if (line === '' && oldRemaining > 0 && newRemaining > 0) {
        // Git sometimes omits the single space on empty context lines.
        oldRemaining -= 1;
        newRemaining -= 1;
      } else {
        throw new HandoffPatchRejectedError(`Handoff patch rejected: unexpected line inside hunk body ("${line.slice(0, 80)}")`);
      }
      if (oldRemaining === 0 && newRemaining === 0) {
        state = 'header';
      }
      continue;
    }

    // Header state
    if (line === '' || line === '\\ No newline at end of file') {
      continue;
    }
    if (line === 'GIT binary patch' || PATCH_BINARY_DIFF_RE.test(line) || PATCH_BINARY_SECTION_RE.test(line)) {
      throw new HandoffPatchRejectedError('Handoff patch rejected: binary patches are not permitted');
    }

    const modeMatch = PATCH_MODE_HEADER_RE.exec(line);
    if (modeMatch) {
      const modeToken = modeMatch[1]!;
      if (!PATCH_ALLOWED_MODE_RE.test(modeToken)) {
        throw new HandoffPatchRejectedError(
          `Handoff patch rejected: forbidden or non-standard file mode "${modeToken}" (only 100644 and 100755 are allowed)`,
        );
      }
      continue;
    }

    const indexMatch = PATCH_INDEX_HEADER_RE.exec(line);
    if (indexMatch) {
      const modeToken = indexMatch[1];
      if (modeToken !== undefined && !PATCH_ALLOWED_MODE_RE.test(modeToken)) {
        throw new HandoffPatchRejectedError(
          `Handoff patch rejected: forbidden or non-standard index mode "${modeToken}" (only 100644 and 100755 are allowed)`,
        );
      }
      continue;
    }

    if (PATCH_SIMILARITY_RE.test(line)) {
      continue;
    }

    if (line.startsWith('diff --git ')) {
      finalizeFileSection();
      const parsed = parseDiffGitHeaderPaths(line);
      if (!parsed) {
        throw new HandoffPatchRejectedError(`Handoff patch rejected: malformed or ambiguous diff header ("${line}")`);
      }
      diffSrc = assertSafeHandoffRelativePath(parsed.src, 'patch source path');
      diffDst = assertSafeHandoffRelativePath(parsed.dst, 'patch target path');
      targetPaths.add(diffSrc);
      targetPaths.add(diffDst);
      continue;
    }

    if (line.startsWith('--- ')) {
      if (sawMinus && sawPlus) {
        // Standalone unified diff starting a new file section without `diff --git`
        finalizeFileSection();
      }
      const target = line.slice(4);
      if (target === '/dev/null') {
        minusRel = null;
      } else {
        if (!target.startsWith('a/')) {
          throw new HandoffPatchRejectedError(
            `Handoff patch rejected: "---" header must be "/dev/null" or prefixed with "a/" ("${line}")`,
          );
        }
        minusRel = assertSafeHandoffRelativePath(target.slice(2), 'patch --- path');
        targetPaths.add(minusRel);
      }
      sawMinus = true;
      continue;
    }

    if (line.startsWith('+++ ')) {
      if (!sawMinus) {
        throw new HandoffPatchRejectedError(`Handoff patch rejected: "+++" header without preceding "---" ("${line}")`);
      }
      const target = line.slice(4);
      if (target === '/dev/null') {
        plusRel = null;
      } else {
        if (!target.startsWith('b/')) {
          throw new HandoffPatchRejectedError(
            `Handoff patch rejected: "+++" header must be "/dev/null" or prefixed with "b/" ("${line}")`,
          );
        }
        plusRel = assertSafeHandoffRelativePath(target.slice(2), 'patch +++ path');
        targetPaths.add(plusRel);
      }
      sawPlus = true;
      continue;
    }

    if (line.startsWith('rename from ')) {
      renameFrom = assertSafeHandoffRelativePath(line.slice('rename from '.length), 'patch rename source');
      targetPaths.add(renameFrom);
      continue;
    }
    if (line.startsWith('rename to ')) {
      renameTo = assertSafeHandoffRelativePath(line.slice('rename to '.length), 'patch rename destination');
      targetPaths.add(renameTo);
      continue;
    }
    if (line.startsWith('copy from ')) {
      copyFrom = assertSafeHandoffRelativePath(line.slice('copy from '.length), 'patch copy source');
      targetPaths.add(copyFrom);
      continue;
    }
    if (line.startsWith('copy to ')) {
      copyTo = assertSafeHandoffRelativePath(line.slice('copy to '.length), 'patch copy destination');
      targetPaths.add(copyTo);
      continue;
    }

    const hunkMatch = PATCH_HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      if (!sawMinus || !sawPlus) {
        throw new HandoffPatchRejectedError('Handoff patch rejected: hunk header appeared before ---/+++ file headers');
      }
      oldRemaining = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      newRemaining = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      if (!Number.isSafeInteger(oldRemaining) || !Number.isSafeInteger(newRemaining) || oldRemaining < 0 || newRemaining < 0) {
        throw new HandoffPatchRejectedError(`Handoff patch rejected: invalid hunk line counts ("${line}")`);
      }
      if (oldRemaining > 0 || newRemaining > 0) {
        state = 'hunk';
      }
      continue;
    }

    throw new HandoffPatchRejectedError(`Handoff patch rejected: unrecognized patch header line ("${line.slice(0, 80)}")`);
  }

  if (state === 'hunk' && (oldRemaining > 0 || newRemaining > 0)) {
    throw new HandoffPatchRejectedError('Handoff patch rejected: truncated hunk body');
  }
  finalizeFileSection();
  return [...targetPaths];
}

function assertNoSymlinkAlongRelativePath(worktreeRoot: string, relPath: string): void {
  let cursor = worktreeRoot;
  for (const seg of relPath.split('/')) {
    cursor = join(cursor, seg);
    const st = lstatOrNull(cursor);
    if (st === null) break;
    if (st.isSymbolicLink()) {
      throw new HandoffPatchRejectedError(
        `Handoff worktree target traverses or targets a symlink: "${relPath}"`,
      );
    }
  }
}

function writeNewFileExclusiveNoFollow(destPath: string, data: Buffer, mode: number): void {
  const flags =
    constants.O_WRONLY
    | constants.O_CREAT
    | constants.O_EXCL
    | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  let fd: number;
  try {
    fd = openSync(destPath, flags, mode);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code === 'EEXIST') {
      throw new HandoffPatchRejectedError(`Refused to overwrite existing file via untrackedFiles: "${destPath}"`);
    }
    if (code === 'ELOOP') {
      throw new HandoffPatchRejectedError(`Refused to follow symlink when writing untracked file: "${destPath}"`);
    }
    throw err;
  }
  try {
    let offset = 0;
    while (offset < data.byteLength) {
      const written = writeSync(fd, data, offset, data.byteLength - offset);
      if (written <= 0) throw new Error(`Short write while materializing untracked file "${destPath}"`);
      offset += written;
    }
  } finally {
    closeSync(fd);
  }
}

async function checkAndApplyPatchInWorktree(
  worktreePath: string,
  patch: string,
  extraApplyArgs: readonly string[],
  containment?: VcsContainmentOptions,
): Promise<void> {
  const targetPaths = validateHandoffPatch(patch);
  const realWt = realpathSync(worktreePath);
  for (const rel of targetPaths) {
    assertNoSymlinkAlongRelativePath(realWt, rel);
  }

  const gitDirRes = await runHardenedBundleGit(realWt, ['rev-parse', '--git-dir'], containment);
  if (!gitDirRes.ok || !gitDirRes.stdout.trim()) {
    throw new Error(`Failed to resolve worktree git dir: ${gitDirRes.stderr}`);
  }
  const gitDir = realpathSync(resolve(realWt, gitDirRes.stdout.trim()));
  const patchFile = join(gitDir, `gv-handoff-${randomUUID()}.patch`);
  writeFileSync(patchFile, patch.endsWith('\n') ? patch : `${patch}\n`, {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  try {
    const applyExecOpts = { ...containment, extraRwBinds: [gitDir] };
    const checkRes = await runHardenedBundleGit(
      realWt,
      ['apply', '-p1', '--check', ...extraApplyArgs, '--whitespace=nowarn', '--', patchFile],
      applyExecOpts,
    );
    if (!checkRes.ok) {
      throw new HandoffPatchRejectedError(
        `git apply --check failed: ${checkRes.stderr || checkRes.stdout}`,
      );
    }
    const applyRes = await runHardenedBundleGit(
      realWt,
      ['apply', '-p1', ...extraApplyArgs, '--whitespace=nowarn', '--', patchFile],
      applyExecOpts,
    );
    if (!applyRes.ok) {
      throw new HandoffPatchRejectedError(
        `git apply failed: ${applyRes.stderr || applyRes.stdout}`,
      );
    }
  } finally {
    try { rmSync(patchFile, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * Create a GoodVibes-managed handoff worktree at `<dataDir>/worktrees/handoff-<slug>` on branch
 * `gv/handoff-<slug>` (marked via `markProductWorktree`), validate patches (rejecting symlinks,
 * `.git/`, `.goodvibes/`, `.gitmodules`/submodules), run `git apply --check` before applying,
 * and materialize verified untracked files safely.
 */
export async function materializeHandoffWorktree(
  repoRoot: string,
  dataDir: string,
  handoffId: string,
  opts?: MaterializeHandoffWorktreeOptions,
): Promise<MaterializeHandoffWorktreeResult> {
  const safeRepoRoot = assertSafeWorkspaceDir(repoRoot, 'repoRoot');
  const safeDataDir = assertSafeWorkspaceDir(dataDir, 'dataDir');
  const slug = sanitizeHandoffSlug(handoffId);
  const branchName = `gv/handoff-${slug}`;
  const worktreesRoot = join(safeDataDir, 'worktrees');
  mkdirSync(worktreesRoot, { recursive: true });
  const worktreePath = join(worktreesRoot, `handoff-${slug}`);
  if (!isPathInsideDir(worktreePath, worktreesRoot)) {
    throw new Error(`Invalid handoff worktree path: "${worktreePath}"`);
  }

  const containment: VcsContainmentOptions = {
    ...(opts?.requireOsContainment !== undefined ? { requireOsContainment: opts.requireOsContainment } : {}),
    ...(opts?.useBubblewrap !== undefined ? { useBubblewrap: opts.useBubblewrap } : {}),
  };

  const worktree = await createWorktree({
    ...containment,
    repoRoot: safeRepoRoot,
    branchName,
    worktreePath,
    ownership: 'handoff',
    ...(opts?.baseRef !== undefined ? { baseRef: opts.baseRef } : {}),
  });

  if (!worktree.markedByProduct && !markProductWorktree(worktree.path, undefined, 'handoff')) {
    try {
      await removeManagedWorktree(safeRepoRoot, worktree.path, {
        ...containment,
        force: true,
        deleteBranch: true,
        branchName,
      });
    } catch { /* ignore cleanup error */ }
    throw new Error(`Failed to mark handoff worktree "${worktree.path}" as product-managed`);
  }

  try {
    let appliedPatches = 0;
    const hasSplitPatches =
      (opts?.stagedPatch !== undefined && opts.stagedPatch.length > 0)
      || (opts?.unstagedPatch !== undefined && opts.unstagedPatch.length > 0);

    if (hasSplitPatches) {
      if (opts?.stagedPatch && opts.stagedPatch.length > 0) {
        await checkAndApplyPatchInWorktree(worktree.path, opts.stagedPatch, ['--index'], containment);
        appliedPatches += 1;
      }
      if (opts?.unstagedPatch && opts.unstagedPatch.length > 0) {
        await checkAndApplyPatchInWorktree(worktree.path, opts.unstagedPatch, [], containment);
        appliedPatches += 1;
      }
    } else if (opts?.workingTreePatch && opts.workingTreePatch.length > 0) {
      await checkAndApplyPatchInWorktree(worktree.path, opts.workingTreePatch, [], containment);
      appliedPatches += 1;
    }

    const writtenUntrackedFiles: string[] = [];
    if (opts?.untrackedFiles && opts.untrackedFiles.length > 0) {
      if (opts.untrackedFiles.length > DEFAULT_MAX_UNTRACKED_FILES) {
        throw new HandoffPatchRejectedError(
          `Untracked file count (${opts.untrackedFiles.length}) exceeds limit (${DEFAULT_MAX_UNTRACKED_FILES})`,
        );
      }
      const realWt = realpathSync(worktree.path);
      let totalUntrackedBytes = 0;
      for (const entry of opts.untrackedFiles) {
        const safeRel = assertSafeHandoffRelativePath(entry.path, 'untracked file path');
        if (entry.sizeBytes > DEFAULT_MAX_UNTRACKED_FILE_BYTES) {
          throw new HandoffPatchRejectedError(
            `Untracked file "${safeRel}" size (${entry.sizeBytes} bytes) exceeds limit (${DEFAULT_MAX_UNTRACKED_FILE_BYTES} bytes)`,
          );
        }
        assertNoSymlinkAlongRelativePath(realWt, safeRel);
        const rawBytes = Buffer.from(entry.contentBase64, 'base64');
        if (rawBytes.byteLength !== entry.sizeBytes) {
          throw new HandoffPatchRejectedError(
            `Untracked file "${safeRel}" byte length mismatch (expected ${entry.sizeBytes}, got ${rawBytes.byteLength})`,
          );
        }
        if (rawBytes.byteLength > DEFAULT_MAX_UNTRACKED_FILE_BYTES) {
          throw new HandoffPatchRejectedError(
            `Untracked file "${safeRel}" decoded size (${rawBytes.byteLength} bytes) exceeds limit (${DEFAULT_MAX_UNTRACKED_FILE_BYTES} bytes)`,
          );
        }
        totalUntrackedBytes += rawBytes.byteLength;
        if (totalUntrackedBytes > DEFAULT_MAX_TOTAL_UNTRACKED_BYTES) {
          throw new HandoffPatchRejectedError(
            `Total untracked files size (${totalUntrackedBytes} bytes) exceeds limit (${DEFAULT_MAX_TOTAL_UNTRACKED_BYTES} bytes)`,
          );
        }
        const actualHash = sha256Hex(rawBytes);
        if (actualHash !== entry.sha256.toLowerCase()) {
          throw new HandoffPatchRejectedError(
            `Untracked file "${safeRel}" SHA-256 mismatch (expected ${entry.sha256}, got ${actualHash})`,
          );
        }
        const destPath = resolve(realWt, safeRel);
        if (!isPathInsideDir(destPath, realWt)) {
          throw new HandoffPatchRejectedError(`Untracked file escapes worktree: "${safeRel}"`);
        }
        if (lstatOrNull(destPath) !== null) {
          throw new HandoffPatchRejectedError(
            `Refused to overwrite existing file via untrackedFiles: "${safeRel}"`,
          );
        }
        mkdirSync(dirname(destPath), { recursive: true });
        assertNoSymlinkAlongRelativePath(realWt, safeRel);
        const safeMode = entry.mode !== undefined && (entry.mode & 0o111) !== 0 ? 0o755 : 0o644;
        writeNewFileExclusiveNoFollow(destPath, rawBytes, safeMode);
        writtenUntrackedFiles.push(safeRel);
      }
    }

    return {
      worktree,
      branchName,
      worktreePath: worktree.path,
      appliedPatches,
      writtenUntrackedFiles,
    };
  } catch (err) {
    try {
      await removeManagedWorktree(safeRepoRoot, worktree.path, {
        ...containment,
        force: true,
        deleteBranch: true,
        branchName,
      });
    } catch { /* ignore rollback cleanup failure */ }
    throw err;
  }
}
