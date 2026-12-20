import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { redactExportText, type ExportRedactionContext } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir, buildSanitizedEnv, runContained } from '@goodvibes/sandbox';
import { buildHardenedGitArgs, buildHardenedGitEnv } from './hardening.ts';
import {
  createWorktree,
  markProductWorktree,
  removeManagedWorktree,
  type GitWorktreeInfo,
  type VcsContainmentOptions,
} from './index.ts';

const DEFAULT_MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_SCAN_OUTPUT_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_PATCH_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_UNTRACKED_FILES = 64;
const DEFAULT_MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_TOTAL_UNTRACKED_BYTES = 4 * 1024 * 1024;

const STRICT_SHA_RE = /^[0-9a-f]{40,64}$/i;
const SHORT_OR_FULL_SHA_RE = /^[0-9a-f]{7,64}$/i;
const HFS_IGNORABLE_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const DOT_GIT_SHORTNAME_RE = /^git~\d+$/i;
const DOT_GOODVIBES_SHORTNAME_RE = /^goodvi~\d+$/i;
const PATCH_FORBIDDEN_MODE_RE = /^(?:(?:new|deleted)\s+file\s+mode|old\s+mode|new\s+mode)\s+(120000|160000)\b/;
const PATCH_INDEX_FORBIDDEN_MODE_RE = /^index\s+[0-9a-f]+\.\.[0-9a-f]+\s+(120000|160000)\b/i;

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

function isForbiddenRepoSegment(segment: string): boolean {
  const stripped = segment.replace(HFS_IGNORABLE_RE, '').split(':')[0] ?? '';
  const trimmed = stripped.replace(/[. ]+$/, '').toLowerCase();
  if (!trimmed) return true;
  if (trimmed === '.git' || DOT_GIT_SHORTNAME_RE.test(trimmed)) return true;
  if (trimmed === '.goodvibes' || DOT_GOODVIBES_SHORTNAME_RE.test(trimmed)) return true;
  if (trimmed === '.gitmodules') return true;
  return false;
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
    || clean.includes('\\')
    || clean.includes('"')
  ) {
    throw new HandoffPatchRejectedError(`Unsafe ${label}: "${rawPath}"`);
  }
  const segments = clean.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || isForbiddenRepoSegment(seg)) {
      throw new HandoffPatchRejectedError(`Forbidden ${label} segment "${seg}" in "${clean}"`);
    }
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
  } & VcsContainmentOptions,
): Promise<{
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly truncated: boolean;
}> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const fsckArgs = [
    '-c', 'transfer.fsckObjects=true',
    '-c', 'receive.fsckObjects=true',
    '-c', 'fetch.fsckObjects=true',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'diff.mnemonicPrefix=false',
    '-c', 'diff.noprefix=false',
    ...args,
  ];
  const hardenedArgs = buildHardenedGitArgs(safeCwd, fsckArgs);
  const baseProcessEnv: Record<string, string | undefined> = { ...process.env };
  delete baseProcessEnv['GIT_INDEX_FILE'];
  const sanitizedEnv = buildSanitizedEnv(baseProcessEnv, undefined, []);
  const hardenedEnv = buildHardenedGitEnv(sanitizedEnv);

  const requireContainment =
    typeof options?.requireOsContainment === 'function'
      ? Boolean(options.requireOsContainment())
      : Boolean(options?.requireOsContainment);

  const res = await runContained(['git', ...hardenedArgs], {
    cwd: safeCwd,
    workspaceRoot: safeCwd,
    timeoutMs: options?.timeoutMs ?? 60_000,
    env: hardenedEnv,
    replaceEnv: true,
    boundary: requireContainment ? 'required' : 'host-allowed',
    useBubblewrap: requireContainment || Boolean(options?.useBubblewrap),
    allowDangerousEnvKeys: ['GIT_ASKPASS'],
    maxOutputBytes: options?.maxOutputBytes ?? DEFAULT_MAX_SCAN_OUTPUT_BYTES,
  });
  return {
    ok: res.exitCode === 0,
    stdout: res.stdout,
    stderr: res.stderr,
    exitCode: res.exitCode,
    truncated: res.truncated,
  };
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

  // Secret-scan all commit messages and diffs in the bundle revRange BEFORE creating the bundle.
  const scanRes = await runHardenedBundleGit(
    safeCwd,
    ['log', '--format=%H%n%B%n---GV-COMMIT-SEP---', '-p', '--no-ext-diff', '--no-textconv', ...revSpecs],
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

  const redactedHistory = redactExportText(scanRes.stdout, opts.redactionContext);
  if (redactedHistory !== scanRes.stdout) {
    if (!opts.scrubOnSecretFallback) {
      throw new HandoffSecretDetectedError(
        'Refused to create git handoff bundle: secret material detected in commit diffs or messages',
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
  if (existsSync(resolvedOut)) {
    const st = lstatSync(resolvedOut);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refused to overwrite non-regular bundle output path: "${resolvedOut}"`);
    }
  }

  const createRes = await runHardenedBundleGit(
    safeCwd,
    ['bundle', 'create', resolvedOut, ...revSpecs],
    opts,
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
  if (opts?.expectedSha256 && opts.expectedSha256.toLowerCase() !== actualSha) {
    return {
      valid: false,
      heads: [],
      bundleSha256: actualSha,
      bundleByteLength: rawBytes.byteLength,
      output: '',
      error: `Bundle SHA-256 mismatch (expected ${opts.expectedSha256}, got ${actualSha})`,
    };
  }

  const verifyRes = await runHardenedBundleGit(
    safeCwd,
    ['bundle', 'verify', '--', resolvedBundle],
    opts,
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
    opts,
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
    opts,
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

  const untrackedFiles: HandoffUntrackedFileEntry[] = [];
  for (const item of rawUntracked) {
    let finalBytes = item.bytes;
    if (!item.bytes.includes(0)) {
      const asText = item.bytes.toString('utf8');
      const scrubbed = scanOrScrub(asText, `untracked file "${item.path}"`);
      if (scrubbed !== asText) {
        finalBytes = Buffer.from(scrubbed, 'utf8');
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

/**
 * Inspect a unified diff patch and reject symlinks (`120000`), submodules/gitlinks (`160000`),
 * binary patches, `.git/`, `.goodvibes/`, `.gitmodules`, or path traversal before `git apply`.
 */
export function validateHandoffPatch(patch: string): readonly string[] {
  const normalized = patch.replace(/\r\n/g, '\n');
  const targetPaths = new Set<string>();
  for (const line of normalized.split('\n')) {
    if (PATCH_FORBIDDEN_MODE_RE.test(line) || PATCH_INDEX_FORBIDDEN_MODE_RE.test(line)) {
      throw new HandoffPatchRejectedError(
        `Handoff patch rejected: forbidden symlink or submodule mode header ("${line}")`,
      );
    }
    if (line === 'GIT binary patch') {
      throw new HandoffPatchRejectedError('Handoff patch rejected: binary patches are not permitted');
    }
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (!m) {
        throw new HandoffPatchRejectedError(`Handoff patch rejected: malformed diff header ("${line}")`);
      }
      targetPaths.add(assertSafeHandoffRelativePath(m[1]!, 'patch source path'));
      targetPaths.add(assertSafeHandoffRelativePath(m[2]!, 'patch target path'));
      continue;
    }
    if (line.startsWith('--- ')) {
      const target = line.slice(4);
      if (target !== '/dev/null') {
        const rel = target.startsWith('a/') ? target.slice(2) : target;
        targetPaths.add(assertSafeHandoffRelativePath(rel, 'patch --- path'));
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4);
      if (target !== '/dev/null') {
        const rel = target.startsWith('b/') ? target.slice(2) : target;
        targetPaths.add(assertSafeHandoffRelativePath(rel, 'patch +++ path'));
      }
      continue;
    }
    if (line.startsWith('rename from ') || line.startsWith('copy from ')) {
      const rel = line.slice(line.indexOf('from ') + 5);
      targetPaths.add(assertSafeHandoffRelativePath(rel, 'patch rename/copy source'));
      continue;
    }
    if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
      const rel = line.slice(line.indexOf('to ') + 3);
      targetPaths.add(assertSafeHandoffRelativePath(rel, 'patch rename/copy destination'));
    }
  }
  return [...targetPaths];
}

function assertNoSymlinkAlongRelativePath(worktreeRoot: string, relPath: string): void {
  let cursor = worktreeRoot;
  for (const seg of relPath.split('/')) {
    cursor = join(cursor, seg);
    if (!existsSync(cursor)) break;
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new HandoffPatchRejectedError(
        `Handoff worktree target traverses or targets a symlink: "${relPath}"`,
      );
    }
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
    const checkRes = await runHardenedBundleGit(
      realWt,
      ['apply', '--check', ...extraApplyArgs, '--whitespace=nowarn', '--', patchFile],
      containment,
    );
    if (!checkRes.ok) {
      throw new HandoffPatchRejectedError(
        `git apply --check failed: ${checkRes.stderr || checkRes.stdout}`,
      );
    }
    const applyRes = await runHardenedBundleGit(
      realWt,
      ['apply', ...extraApplyArgs, '--whitespace=nowarn', '--', patchFile],
      containment,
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
    ...(opts?.baseRef !== undefined ? { baseRef: opts.baseRef } : {}),
  });

  if (!worktree.markedByProduct && !markProductWorktree(worktree.path)) {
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
      const realWt = realpathSync(worktree.path);
      for (const entry of opts.untrackedFiles) {
        const safeRel = assertSafeHandoffRelativePath(entry.path, 'untracked file path');
        assertNoSymlinkAlongRelativePath(realWt, safeRel);
        const rawBytes = Buffer.from(entry.contentBase64, 'base64');
        if (rawBytes.byteLength !== entry.sizeBytes) {
          throw new HandoffPatchRejectedError(
            `Untracked file "${safeRel}" byte length mismatch (expected ${entry.sizeBytes}, got ${rawBytes.byteLength})`,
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
        mkdirSync(dirname(destPath), { recursive: true });
        assertNoSymlinkAlongRelativePath(realWt, safeRel);
        const safeMode = entry.mode !== undefined && (entry.mode & 0o111) !== 0 ? 0o755 : 0o644;
        writeFileSync(destPath, rawBytes, { mode: safeMode });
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
