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
import {
  assertSafeWorkspaceDir,
  buildSanitizedEnv,
  spawnContainedProcess,
  unrefTimer,
} from '@goodvibes/sandbox';
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  createWorktree,
  execHardenedGit,
  markProductWorktree,
  removeManagedWorktree,
  type GitWorktreeInfo,
  type VcsContainmentOptions,
} from './index.ts';

const DEFAULT_MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_SCAN_OUTPUT_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_SCAN_OBJECTS = 250_000;
const DEFAULT_RECENT_FALLBACK_COMMITS = 50;
const CAT_FILE_BATCH_SIZE = 256;
const STREAM_SCAN_WINDOW_BYTES = 2 * 1024 * 1024;
const STREAM_SCAN_OVERLAP_BYTES = 4 * 1024;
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
  /** Alias for `maxScanObjects`. */
  readonly maxObjects?: number | undefined;
  /** When true, scope unbounded `HEAD` bundles to `<upstreamMergeBase>..HEAD` when an upstream/remote tracking branch exists. */
  readonly scopeToUpstream?: boolean | undefined;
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
  readonly scopedRevRange?: readonly string[] | undefined;
  readonly warnings?: readonly string[] | undefined;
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

function extractTreeEntryNames(treeBytes: Buffer): string {
  const names: string[] = [];
  let pos = 0;
  while (pos < treeBytes.length) {
    const nul = treeBytes.indexOf(0, pos);
    if (nul === -1) break;
    names.push(treeBytes.subarray(pos, nul).toString('utf8'));
    pos = nul + 21; // skip NUL + 20-byte raw object ID
  }
  return names.join('\n');
}

function hasSecretInBuffer(
  bytes: Buffer,
  objectType: string,
  redactionContext: ExportRedactionContext | undefined,
): boolean {
  if (bytes.byteLength === 0) return false;
  if (objectType === 'tree') {
    const names = extractTreeEntryNames(bytes);
    return names.length > 0 && redactExportText(names, redactionContext) !== names;
  }
  const view = bytes.includes(0)
    ? normalizeBinaryBytesForSecretScan(bytes)
    : bytes.toString('utf8');
  return redactExportText(view, redactionContext) !== view;
}

async function resolveUpstreamMergeBase(
  safeCwd: string,
  opts: VcsContainmentOptions,
): Promise<string | null> {
  const candidates: string[] = ['@{upstream}'];
  const originHead = await runHardenedBundleGit(
    safeCwd,
    ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
    { ...opts, timeoutMs: 10_000, maxOutputBytes: 4096 },
  );
  if (originHead.ok && originHead.stdout.trim()) {
    candidates.push(originHead.stdout.trim());
  }
  candidates.push('refs/remotes/origin/main', 'refs/remotes/origin/master');

  for (const ref of candidates) {
    const verified = await runHardenedBundleGit(
      safeCwd,
      ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
      { ...opts, timeoutMs: 10_000, maxOutputBytes: 4096 },
    );
    if (!verified.ok || !SHORT_OR_FULL_SHA_RE.test(verified.stdout.trim())) continue;
    const mb = await runHardenedBundleGit(
      safeCwd,
      ['merge-base', verified.stdout.trim(), 'HEAD'],
      { ...opts, timeoutMs: 10_000, maxOutputBytes: 4096 },
    );
    if (mb.ok && SHORT_OR_FULL_SHA_RE.test(mb.stdout.trim())) {
      return mb.stdout.trim().toLowerCase();
    }
  }
  return null;
}

async function resolveRecentFallbackBase(
  safeCwd: string,
  maxCommits: number,
  opts: VcsContainmentOptions,
): Promise<string | null> {
  const res = await runHardenedBundleGit(
    safeCwd,
    ['rev-parse', '--verify', '--quiet', `HEAD~${maxCommits}^{commit}`],
    { ...opts, timeoutMs: 10_000, maxOutputBytes: 4096 },
  );
  if (res.ok && SHORT_OR_FULL_SHA_RE.test(res.stdout.trim())) {
    return res.stdout.trim().toLowerCase();
  }
  return null;
}

type ObjectScanOutcome =
  | { readonly kind: 'clean'; readonly scannedObjects: number; readonly scannedBytes: number }
  | { readonly kind: 'secret' }
  | { readonly kind: 'limit-exceeded'; readonly reason: string };

async function streamScanObjectsWithCatFileBatch(
  safeCwd: string,
  objectOids: readonly string[],
  maxScanBytes: number,
  redactionContext: ExportRedactionContext | undefined,
  opts: VcsContainmentOptions,
): Promise<ObjectScanOutcome> {
  if (objectOids.length === 0) {
    return { kind: 'clean', scannedObjects: 0, scannedBytes: 0 };
  }

  const requireContainment =
    typeof opts.requireOsContainment === 'function'
      ? Boolean(opts.requireOsContainment())
      : Boolean(opts.requireOsContainment);
  const effectiveUseBubblewrap = requireContainment || Boolean(opts.useBubblewrap);

  let extraRoBinds: string[] | undefined;
  if (effectiveUseBubblewrap) {
    const dirRes = await runHardenedBundleGit(
      safeCwd,
      ['rev-parse', '--git-dir', '--git-common-dir'],
      { ...opts, timeoutMs: 10_000, maxOutputBytes: 16 * 1024 },
    );
    if (dirRes.ok) {
      const bindSet = new Set<string>();
      for (const line of dirRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          bindSet.add(realpathSync(resolve(safeCwd, trimmed)));
        } catch {
          bindSet.add(resolve(safeCwd, trimmed));
        }
      }
      if (bindSet.size > 0) extraRoBinds = [...bindSet];
    }
  }

  const gitArgs = buildHardenedGitArgs(safeCwd, [
    '-c', 'transfer.fsckObjects=true',
    '-c', 'receive.fsckObjects=true',
    '-c', 'fetch.fsckObjects=true',
    '-c', 'core.hooksPath=/dev/null',
    'cat-file', '--batch',
  ]);
  const baseProcessEnv: Record<string, string | undefined> = { ...process.env };
  delete baseProcessEnv['GIT_INDEX_FILE'];
  const sanitizedEnv = buildSanitizedEnv(baseProcessEnv, undefined, []);
  const hardenedEnv = buildHardenedGitEnv(sanitizedEnv);

  const handle = spawnContainedProcess(['git', ...gitArgs], {
    cwd: safeCwd,
    env: hardenedEnv,
    allowDangerousEnvKeys: ['GIT_ASKPASS'],
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    sandboxPolicy: effectiveUseBubblewrap ? 'contain' : 'host',
    boundary: requireContainment ? 'required' : 'host-allowed',
    ...(extraRoBinds && extraRoBinds.length > 0 ? { extraRoBinds } : {}),
  });

  const stdin = handle.stdin;
  const stdout = handle.stdout;
  if (!stdin || !stdout) {
    try { handle.kill('SIGKILL'); } catch { /* ignore */ }
    throw new Error('Failed to open stdio pipes for git cat-file --batch');
  }

  const stderrPromise = handle.stderr
    ? (async (): Promise<string> => {
        const reader = handle.stderr!.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && total < 64 * 1024) {
              chunks.push(value.subarray(0, 64 * 1024 - total));
              total += value.byteLength;
            }
          }
        } catch {
          // ignore cancelled stderr stream
        } finally {
          reader.releaseLock();
        }
        return Buffer.concat(chunks).toString('utf8');
      })()
    : Promise.resolve('');

  const reader = stdout.getReader();
  let buf: Buffer = Buffer.alloc(0);
  let eof = false;
  let totalScannedBytes = 0;
  let scannedObjects = 0;

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { handle.kill('SIGKILL'); } catch { /* ignore */ }
  }, 120_000);
  unrefTimer(timer);

  const fillBuffer = async (): Promise<boolean> => {
    if (eof) return false;
    const { done, value } = await reader.read();
    if (done || !value) {
      eof = true;
      return false;
    }
    const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    return true;
  };

  const readHeaderLine = async (): Promise<string> => {
    for (;;) {
      const nl = buf.indexOf(0x0a);
      if (nl !== -1) {
        const line = buf.subarray(0, nl).toString('utf8');
        buf = buf.subarray(nl + 1);
        return line;
      }
      if (!(await fillBuffer())) {
        throw new Error('Unexpected EOF from git cat-file --batch while reading object header');
      }
    }
  };

  const readExactBytes = async (count: number): Promise<Buffer> => {
    if (count === 0) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    let remaining = count;
    while (remaining > 0) {
      if (buf.length === 0) {
        if (!(await fillBuffer())) {
          throw new Error('Unexpected EOF from git cat-file --batch while reading object body');
        }
      }
      const take = Math.min(remaining, buf.length);
      parts.push(buf.subarray(0, take));
      buf = buf.subarray(take);
      remaining -= take;
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  };

  const streamScanLargeBody = async (size: number, objectType: string): Promise<boolean> => {
    let remaining = size;
    let carry: Buffer = Buffer.alloc(0);
    while (remaining > 0) {
      const want = Math.min(remaining, STREAM_SCAN_WINDOW_BYTES);
      const piece = await readExactBytes(want);
      remaining -= want;
      const windowBuf = carry.length > 0 ? Buffer.concat([carry, piece]) : piece;
      if (hasSecretInBuffer(windowBuf, objectType, redactionContext)) {
        return true;
      }
      carry = windowBuf.length > STREAM_SCAN_OVERLAP_BYTES
        ? Buffer.from(windowBuf.subarray(windowBuf.length - STREAM_SCAN_OVERLAP_BYTES))
        : Buffer.from(windowBuf);
    }
    return false;
  };

  let earlyOutcome: ObjectScanOutcome | null = null;
  try {
    for (let offset = 0; offset < objectOids.length && earlyOutcome === null; offset += CAT_FILE_BATCH_SIZE) {
      const batch = objectOids.slice(offset, offset + CAT_FILE_BATCH_SIZE);
      stdin.write(`${batch.join('\n')}\n`);
      stdin.flush?.();

      for (const expectedOid of batch) {
        const header = await readHeaderLine();
        if (header.endsWith(' missing')) {
          throw new Error(`Object ${expectedOid} is missing during secret scan`);
        }
        const parts = header.trim().split(' ');
        if (parts.length < 3) {
          throw new Error(`Malformed git cat-file --batch header for ${expectedOid}: "${header.slice(0, 80)}"`);
        }
        const objType = parts[1]!;
        const objSize = Number.parseInt(parts[2]!, 10);
        if (!Number.isSafeInteger(objSize) || objSize < 0) {
          throw new Error(`Invalid object size in git cat-file --batch for ${expectedOid}: "${header.slice(0, 80)}"`);
        }
        if (totalScannedBytes + objSize > maxScanBytes) {
          earlyOutcome = {
            kind: 'limit-exceeded',
            reason: `Refused to create git handoff bundle: object ${expectedOid} exceeded secret-scan output limit (${maxScanBytes} bytes)`,
          };
          break;
        }
        totalScannedBytes += objSize;
        scannedObjects += 1;

        let secretFound = false;
        if (objSize <= STREAM_SCAN_WINDOW_BYTES || objType === 'tree') {
          const body = await readExactBytes(objSize);
          secretFound = hasSecretInBuffer(body, objType, redactionContext);
        } else {
          secretFound = await streamScanLargeBody(objSize, objType);
        }
        // Consume the single trailing LF after every object body in `cat-file --batch`.
        await readExactBytes(1);

        if (secretFound) {
          earlyOutcome = { kind: 'secret' };
          break;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    if (earlyOutcome !== null || timedOut) {
      try { await reader.cancel(); } catch { /* ignore */ }
      try { handle.kill('SIGKILL'); } catch { /* ignore */ }
    } else {
      try { stdin.end?.(); } catch { /* ignore */ }
    }
    reader.releaseLock();
  }

  if (earlyOutcome !== null) {
    await handle.exited.catch(() => 0);
    await stderrPromise.catch(() => '');
    return earlyOutcome;
  }

  const exitCode = await handle.exited;
  const stderr = await stderrPromise;
  if (timedOut) {
    throw new Error('Timed out while scanning git objects for secrets');
  }
  if (exitCode !== 0) {
    throw new Error(`git cat-file --batch failed (exit ${exitCode}): ${stderr.trim()}`);
  }
  return { kind: 'clean', scannedObjects, scannedBytes: totalScannedBytes };
}

async function scanRevSpecsForSecrets(
  safeCwd: string,
  revSpecs: readonly string[],
  maxScanObjects: number,
  maxScanBytes: number,
  redactionContext: ExportRedactionContext | undefined,
  opts: VcsContainmentOptions,
): Promise<ObjectScanOutcome> {
  const revListRes = await runHardenedBundleGit(
    safeCwd,
    ['rev-list', '--objects', ...revSpecs],
    { ...opts, maxOutputBytes: maxScanBytes },
  );
  if (!revListRes.ok) {
    throw new Error(`Failed to enumerate reachable objects for secret scan: ${revListRes.stderr || revListRes.stdout}`);
  }
  if (revListRes.truncated) {
    return {
      kind: 'limit-exceeded',
      reason: 'Refused to create git handoff bundle: reachable object manifest exceeded secret-scan output limit',
    };
  }
  if (redactExportText(revListRes.stdout, redactionContext) !== revListRes.stdout) {
    return { kind: 'secret' };
  }

  const objectOids: string[] = [];
  const seenOids = new Set<string>();
  for (const line of revListRes.stdout.split(/\r?\n/)) {
    const spaceIdx = line.indexOf(' ');
    const oid = (spaceIdx === -1 ? line : line.slice(0, spaceIdx)).trim();
    if (!oid || ZERO_OID_RE.test(oid) || !STRICT_SHA_RE.test(oid)) continue;
    const lower = oid.toLowerCase();
    if (seenOids.has(lower)) continue;
    seenOids.add(lower);
    objectOids.push(lower);
    if (objectOids.length > maxScanObjects) {
      return {
        kind: 'limit-exceeded',
        reason: `Refused to create git handoff bundle: reachable object count exceeded secret-scan limit (${maxScanObjects})`,
      };
    }
  }

  return streamScanObjectsWithCatFileBatch(safeCwd, objectOids, maxScanBytes, redactionContext, opts);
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
 * all reachable objects (commits, tags, trees, and blobs) with `@goodvibes/redaction`
 * (`redactExportText`) via streaming `git cat-file --batch`.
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
  const hasExplicitScanCap =
    opts.maxScanBytes !== undefined
    || opts.maxScanObjects !== undefined
    || opts.maxObjects !== undefined;
  const maxScanBytes = opts.maxScanBytes ?? DEFAULT_MAX_SCAN_OUTPUT_BYTES;
  const maxScanObjects = opts.maxScanObjects ?? opts.maxObjects ?? DEFAULT_MAX_SCAN_OBJECTS;

  const initialRevSpecs: string[] = Array.isArray(opts.revRange)
    ? opts.revRange.map((r) => assertSafeRevSpec(r))
    : typeof opts.revRange === 'string' && opts.revRange.trim().length > 0
      ? opts.revRange.trim().split(/\s+/).map((r) => assertSafeRevSpec(r))
      : ['HEAD'];
  if (initialRevSpecs.length === 0) {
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

  let activeRevSpecs: string[] = [...initialRevSpecs];
  let scopedApplied = false;
  const warnings: string[] = [];

  const canScopeHead = (): boolean => activeRevSpecs.includes('HEAD');

  const tryScopeHeadToUpstream = async (reason?: string): Promise<boolean> => {
    if (!canScopeHead()) return false;
    const mergeBase = await resolveUpstreamMergeBase(safeCwd, opts);
    if (!mergeBase) return false;
    let replacementSpec: string | null = null;
    if (mergeBase !== headSha) {
      replacementSpec = `${mergeBase}..HEAD`;
    } else {
      const parentBase = await resolveRecentFallbackBase(safeCwd, 1, opts);
      if (parentBase) {
        replacementSpec = `${parentBase}..HEAD`;
      }
    }
    if (!replacementSpec) return false;
    activeRevSpecs = activeRevSpecs.map((spec) => (spec === 'HEAD' ? replacementSpec! : spec));
    scopedApplied = true;
    if (reason) {
      warnings.push(`${reason}; scoped git bundle to ${replacementSpec}`);
    }
    return true;
  };

  const tryScopeHeadToRecent = async (reason: string): Promise<boolean> => {
    if (!canScopeHead()) return false;
    const recentBase = await resolveRecentFallbackBase(safeCwd, DEFAULT_RECENT_FALLBACK_COMMITS, opts);
    if (!recentBase || recentBase === headSha) return false;
    const replacementSpec = `${recentBase}..HEAD`;
    activeRevSpecs = activeRevSpecs.map((spec) => (spec === 'HEAD' ? replacementSpec : spec));
    scopedApplied = true;
    warnings.push(`${reason}; scoped git bundle to recent history (${replacementSpec})`);
    return true;
  };

  if (opts.scopeToUpstream === true && canScopeHead()) {
    await tryScopeHeadToUpstream();
  }

  const resolveBaseShaForSpecs = async (specs: readonly string[]): Promise<string> => {
    const firstSpec = specs[0]!;
    if (firstSpec.includes('..')) {
      const [rawBase] = firstSpec.split('..');
      if (rawBase && rawBase.trim()) {
        const baseRes = await runHardenedBundleGit(safeCwd, ['rev-parse', '--verify', rawBase.trim()], opts);
        if (baseRes.ok && SHORT_OR_FULL_SHA_RE.test(baseRes.stdout.trim())) {
          return baseRes.stdout.trim().toLowerCase();
        }
      }
    } else {
      const rootRes = await runHardenedBundleGit(safeCwd, ['rev-list', '--max-parents=0', 'HEAD'], opts);
      const rootLine = rootRes.stdout.trim().split(/\r?\n/)[0]?.trim();
      if (rootRes.ok && rootLine && SHORT_OR_FULL_SHA_RE.test(rootLine)) {
        return rootLine.toLowerCase();
      }
    }
    return headSha;
  };

  // Stream-scan ALL reachable objects BEFORE creating the bundle.
  let scanOutcome = await scanRevSpecsForSecrets(
    safeCwd,
    activeRevSpecs,
    maxScanObjects,
    maxScanBytes,
    opts.redactionContext,
    opts,
  );

  // When default scan limits are exceeded on a large repository, automatically scope to upstream delta
  // or recent commits instead of failing on full repo history (explicit caller limits remain fail-closed).
  if (scanOutcome.kind === 'limit-exceeded' && !hasExplicitScanCap && canScopeHead()) {
    const scopedUpstream = await tryScopeHeadToUpstream('Repository history exceeded default handoff scan budget');
    if (scopedUpstream) {
      scanOutcome = await scanRevSpecsForSecrets(
        safeCwd,
        activeRevSpecs,
        maxScanObjects,
        maxScanBytes,
        opts.redactionContext,
        opts,
      );
    }
    if (scanOutcome.kind === 'limit-exceeded') {
      // Restore HEAD before trying bounded recent fallback if upstream delta itself was still too large.
      activeRevSpecs = [...initialRevSpecs];
      const scopedRecent = await tryScopeHeadToRecent('Repository history exceeded default handoff scan budget');
      if (scopedRecent) {
        scanOutcome = await scanRevSpecsForSecrets(
          safeCwd,
          activeRevSpecs,
          maxScanObjects,
          maxScanBytes,
          opts.redactionContext,
          opts,
        );
      }
    }
  }

  if (scanOutcome.kind === 'limit-exceeded') {
    throw new HandoffSecretDetectedError(scanOutcome.reason);
  }

  let baseSha = await resolveBaseShaForSpecs(activeRevSpecs);

  if (scanOutcome.kind === 'secret') {
    if (!opts.scrubOnSecretFallback) {
      throw new HandoffSecretDetectedError(
        'Refused to create git handoff bundle: secret material detected in commit diffs, blobs, tags, or messages',
      );
    }
    const patchCap = Math.min(maxScanBytes, 16 * 1024 * 1024);
    const logRes = await runHardenedBundleGit(
      safeCwd,
      ['log', '--root', '-m', '--format=%H%n%B%n---GV-COMMIT-SEP---', '-p', '--no-ext-diff', '--no-textconv', ...activeRevSpecs],
      { ...opts, maxOutputBytes: patchCap },
    );
    const scrubbedPatch = logRes.ok ? redactExportText(logRes.stdout, opts.redactionContext) : '';
    return {
      bundleSha256: '',
      bundleByteLength: 0,
      baseSha,
      headSha,
      branchName,
      secretsDetected: true,
      scrubbedFallback: true,
      scrubbedPatch,
      ...(scopedApplied ? { scopedRevRange: [...activeRevSpecs] } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  mkdirSync(dirname(resolvedOut), { recursive: true });
  const existingOutSt = lstatOrNull(resolvedOut);
  if (existingOutSt !== null && (existingOutSt.isSymbolicLink() || !existingOutSt.isFile())) {
    throw new Error(`Refused to overwrite non-regular bundle output path: "${resolvedOut}"`);
  }

  const writeBundleForSpecs = async (specs: readonly string[]): Promise<Stats> => {
    const createRes = await runHardenedBundleGit(
      safeCwd,
      ['bundle', 'create', resolvedOut, ...specs],
      { ...opts, extraRwBinds: [dirname(resolvedOut)] },
    );
    if (!createRes.ok) {
      try { rmSync(resolvedOut, { force: true }); } catch { /* ignore */ }
      throw new Error(`git bundle create failed: ${createRes.stderr || createRes.stdout}`);
    }
    const st = lstatSync(resolvedOut);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Created git bundle is not a regular file: "${resolvedOut}"`);
    }
    return st;
  };

  let outSt = await writeBundleForSpecs(activeRevSpecs);
  if (outSt.size > maxBundleBytes && !scopedApplied && canScopeHead()) {
    try { rmSync(resolvedOut, { force: true }); } catch { /* ignore */ }
    const scopedUpstream = await tryScopeHeadToUpstream(`Git bundle size (${outSt.size} bytes) exceeded ${maxBundleBytes} byte limit`);
    if (scopedUpstream) {
      baseSha = await resolveBaseShaForSpecs(activeRevSpecs);
      outSt = await writeBundleForSpecs(activeRevSpecs);
    }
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
    ...(scopedApplied ? { scopedRevRange: [...activeRevSpecs] } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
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
