import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync,readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { unrefTimer } from '@goodvibes/contracts';
import {
  assertSafeWorkspaceDir,
  buildSanitizedEnv,
  runContained,
  runGitAlsoOutsideSparse,
  spawnContainedProcess,
  stopChildGracefully,
} from '@goodvibes/sandbox';
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  countCommitsOnlyHere,
  discoverRepoLayout,
  filesHiddenFromStatus,
  GitHardeningError,
  inspectSubmodules,
  type PreparedGit,
  withPreparedGit,
} from '@goodvibes/vcs-git';
import {
  MAX_PROOF_FILE_BYTES,
  MAX_PROOF_PATHS,
  type AttestedArtifact,
  type WorkspaceArtifactProof,
} from './evidence.ts';

export function isSafeGitBranchName(branchName: string): boolean {
  const trimmed = branchName.trim();
  if (!trimmed || trimmed !== branchName) return false;
  if (trimmed.length > 256) return false;
  if (trimmed.startsWith('-') || trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.endsWith('.')) {
    return false;
  }
  if (trimmed.includes('..') || trimmed.includes('@{') || trimmed.includes('\\') || trimmed.includes('\0')) {
    return false;
  }
  if (/[\x00-\x1f\x7f ~^:?*[\]]/.test(trimmed)) return false;
  if (trimmed.endsWith('.lock') || trimmed.includes('/.')) return false;
  return true;
}

const GIT_COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/i;

export function isValidGitCommitSha(sha: string | undefined): sha is string {
  return typeof sha === 'string' && GIT_COMMIT_SHA_RE.test(sha.trim());
}

const MAX_WORKTREE_GITFILE_BYTES = 8 * 1024;
const MAX_FILE_LISTING_BYTES = 64 * 1024 * 1024;
/** Staging and committing a large change takes its time. */
const COMMIT_TIMEOUT_MS = 120_000;

export function resolveRequireOsContainment(opt: boolean | (() => boolean) | undefined): boolean {
  return typeof opt === 'function' ? Boolean(opt()) : Boolean(opt);
}

function readRegularSmallGitPointerFile(filePath: string): string | null {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_WORKTREE_GITFILE_BYTES) {
      return null;
    }
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function isPathEqualOrInside(candidate: string, ancestor: string): boolean {
  const candNorm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
  const ancNorm = ancestor.length > 1 ? ancestor.replace(/\/+$/, '') : ancestor;
  if (candNorm === ancNorm) return true;
  const rel = relative(ancNorm, candNorm);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

function resolveWorktreeGitRoBinds(safeWorktreePath: string): string[] {
  let realWorktree = resolve(safeWorktreePath);
  try {
    realWorktree = realpathSync(realWorktree);
  } catch {
    // Keep resolved path
  }
  const candidates: string[] = [];
  const dotGitText = readRegularSmallGitPointerFile(join(realWorktree, '.git'));
  if (dotGitText !== null) {
    const firstLine = dotGitText.replace(/\r\n/g, '\n').split('\n')[0]?.trim() ?? '';
    if (firstLine.startsWith('gitdir:') && !firstLine.includes('\0')) {
      const rawTarget = firstLine.slice('gitdir:'.length).trim();
      if (rawTarget) {
        try {
          const realGitDir = realpathSync(resolve(realWorktree, rawTarget));
          candidates.push(realGitDir);
          const commonDirText = readRegularSmallGitPointerFile(join(realGitDir, 'commondir'));
          if (commonDirText !== null) {
            const commonRel = commonDirText.replace(/\r\n/g, '\n').split('\n')[0]?.trim() ?? '';
            if (commonRel && !commonRel.includes('\0')) {
              candidates.push(realpathSync(resolve(realGitDir, commonRel)));
            }
          }
        } catch {
          // Best-effort; git fails closed if worktree metadata is invalid
        }
      }
    }
  }
  const uniqueOutside = [...new Set(candidates)].filter((cand) => !isPathEqualOrInside(cand, realWorktree));
  uniqueOutside.sort((a, b) => a.split(sep).length - b.split(sep).length || a.localeCompare(b));
  const pruned: string[] = [];
  for (const cand of uniqueOutside) {
    if (pruned.some((existing) => isPathEqualOrInside(cand, existing))) continue;
    pruned.push(cand);
  }
  return pruned;
}

async function readBoundedGitStream(
  stream: ReadableStream<Uint8Array> | undefined,
  maxBytes: number,
  killSignal: AbortSignal,
): Promise<{ readonly text: string; readonly truncated: boolean; readonly streamError?: unknown }> {
  if (!stream) return { text: '', truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  let streamError: unknown;
  const onKill = (): void => {
    void reader.cancel().catch(() => {});
  };
  if (killSignal.aborted) {
    void reader.cancel().catch(() => {});
  } else {
    killSignal.addEventListener('abort', onKill, { once: true });
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength <= maxBytes) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        truncated = true;
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
      }
    }
  } catch (err) {
    if (!killSignal.aborted) {
      streamError = err;
    }
  } finally {
    killSignal.removeEventListener('abort', onKill);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    text: new TextDecoder().decode(combined),
    truncated,
    ...(streamError !== undefined ? { streamError } : {}),
  };
}

function buildHardenedContractGitEnv(): Record<string, string> {
  const baseProcessEnv: Record<string, string | undefined> = { ...process.env };
  delete baseProcessEnv['GIT_INDEX_FILE'];
  const sanitizedEnv = buildSanitizedEnv(baseProcessEnv, undefined, []);
  return buildHardenedGitEnv(sanitizedEnv);
}

interface HardenedGitOptions {
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly requireOsContainment?: boolean | undefined;
  readonly writableGitDirs?: boolean | undefined;
  readonly extraEnv?: Readonly<Record<string, string>> | undefined;
}

interface HardenedGitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly truncated: boolean;
}

function runHardenedGit(safeWorktreePath: string, args: readonly string[], opts?: HardenedGitOptions): Promise<HardenedGitResult> {
  const gitEnv = { ...buildHardenedContractGitEnv(), ...opts?.extraEnv };
  return withPreparedGit(safeWorktreePath, args, gitEnv, { contained: Boolean(opts?.requireOsContainment) }, (prepared) =>
    runPreparedGit(safeWorktreePath, prepared, opts));
}

async function runPreparedGit(
  safeWorktreePath: string,
  { hardenedArgs, hardenedEnv, filters }: PreparedGit,
  opts: HardenedGitOptions | undefined,
): Promise<HardenedGitResult> {
  const requireContainment = Boolean(opts?.requireOsContainment);
  const gitArgv = ['git', '--no-optional-locks', ...hardenedArgs];
  const timeoutMs = opts?.timeoutMs ?? 10_000;
  const maxOutputBytes = opts?.maxOutputBytes ?? 256 * 1024;

  if (requireContainment) {
    const gitDirBinds = resolveWorktreeGitRoBinds(safeWorktreePath);
    const writableGitDirs = opts?.writableGitDirs || filters.active;
    const extraRoBinds = [...filters.programs, ...(writableGitDirs ? [] : gitDirBinds)];
    const proc = spawnContainedProcess(gitArgv, {
      cwd: safeWorktreePath,
      env: hardenedEnv,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      sandboxPolicy: 'contain',
      boundary: 'required',
      noOtherPrograms: !filters.active,
      sessionFolder: filters.sessionFolder,
      ...(writableGitDirs && gitDirBinds.length > 0 ? { extraRwBinds: gitDirBinds } : {}),
      ...(extraRoBinds.length > 0 ? { extraRoBinds } : {}),
      ...(filters.closeNetwork ? { isolateNetwork: true } : {}),
    });
    filters.begun(proc.pid);
    const readerKill = new AbortController();
    let timedOut = false;
    let terminating = false;
    const terminateChild = (): void => {
      if (terminating) return;
      terminating = true;
      void stopChildGracefully(proc, { graceMs: 200, forcedExitMs: 1_000 }).finally(() => {
        readerKill.abort();
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    unrefTimer(timer);
    try {
      const [stdoutRes, stderrRes, exitCode] = await Promise.all([
        readBoundedGitStream(proc.stdout, maxOutputBytes, readerKill.signal),
        readBoundedGitStream(proc.stderr, maxOutputBytes, readerKill.signal),
        proc.exited.catch(() => -1),
      ]);
      const hadStreamError = stdoutRes.streamError !== undefined || stderrRes.streamError !== undefined;
      return {
        ok: !timedOut && !hadStreamError && exitCode === 0,
        stdout: stdoutRes.text,
        stderr: timedOut
          ? 'git command timed out'
          : hadStreamError
            ? String(stdoutRes.streamError ?? stderrRes.streamError)
            : exitCode === 0 ? stderrRes.text : filters.explain(stderrRes.text),
        exitCode: timedOut || hadStreamError ? -1 : exitCode,
        truncated: stdoutRes.truncated || stderrRes.truncated,
      };
    } catch (err) {
      terminateChild();
      await proc.exited.catch(() => -1);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  const res = await runContained(gitArgv, {
    cwd: safeWorktreePath,
    workspaceRoot: safeWorktreePath,
    timeoutMs,
    maxOutputBytes,
    env: hardenedEnv,
    replaceEnv: true,
    boundary: 'host-allowed',
    onStart: filters.begun,
  });
  return {
    ok: res.exitCode === 0,
    stdout: res.stdout,
    stderr: res.exitCode === 0 ? res.stderr : filters.explain(res.stderr),
    exitCode: res.exitCode,
    truncated: res.truncated,
  };
}

async function hashHardenedGitBlob(
  safeWorktreePath: string,
  blobSha: string,
  expectedSizeBytes: number,
  opts?: { readonly timeoutMs?: number | undefined; readonly requireOsContainment?: boolean | undefined },
): Promise<
  | { readonly ok: true; readonly sha256: string; readonly sizeBytes: number }
  | { readonly ok: false; readonly failureCode: string; readonly reason: string }
> {
  const timeoutMs = opts?.timeoutMs ?? 10_000;
  const requireContainment = Boolean(opts?.requireOsContainment);
  if (!isValidGitCommitSha(blobSha)) {
    return { ok: false, failureCode: 'read-error', reason: 'Invalid git blob SHA' };
  }
  if (!Number.isInteger(expectedSizeBytes) || expectedSizeBytes < 0 || expectedSizeBytes > MAX_PROOF_FILE_BYTES) {
    return {
      ok: false,
      failureCode: 'artifact-too-large',
      reason: `Committed artifact exceeds ${MAX_PROOF_FILE_BYTES} bytes`,
    };
  }
  let hardenedArgs: readonly string[];
  try {
    hardenedArgs = buildHardenedGitArgs(safeWorktreePath, ['cat-file', 'blob', blobSha]);
  } catch (err) {
    return {
      ok: false,
      failureCode: 'read-error',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  const hardenedEnv = buildHardenedContractGitEnv();
  const extraRoBinds = requireContainment ? resolveWorktreeGitRoBinds(safeWorktreePath) : [];
  let proc: ReturnType<typeof spawnContainedProcess>;
  try {
    proc = spawnContainedProcess(['git', '--no-optional-locks', ...hardenedArgs], {
      cwd: safeWorktreePath,
      env: hardenedEnv,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      sandboxPolicy: requireContainment ? 'contain' : 'host',
      ...(requireContainment ? { boundary: 'required' as const } : {}),
      ...(extraRoBinds.length > 0 ? { extraRoBinds } : {}),
    });
  } catch (err) {
    return {
      ok: false,
      failureCode: 'read-error',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  let timedOut = false;
  let oversized = false;
  let terminating = false;
  let settled = false;
  const terminateChild = (): void => {
    if (terminating) return;
    terminating = true;
    void stopChildGracefully(proc, { graceMs: 200, forcedExitMs: 1_000 }).catch(() => {});
  };
  const timer = setTimeout(() => {
    timedOut = true;
    terminateChild();
  }, timeoutMs);
  unrefTimer(timer);

  const drainStderr = async (): Promise<void> => {
    const stderr = proc.stderr;
    if (!stderr || typeof stderr === 'number') return;
    const reader = stderr.getReader();
    try {
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      // ignore stderr cancel/close errors
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  };

  let stderrDrainP: Promise<void> = Promise.resolve();
  try {
    const stdout = proc.stdout;
    if (!stdout || typeof stdout === 'number') {
      terminateChild();
      await proc.exited.catch(() => {});
      settled = true;
      return { ok: false, failureCode: 'read-error', reason: 'Failed to open git blob stdout stream' };
    }
    stderrDrainP = drainStderr();
    const hasher = createHash('sha256');
    let totalRead = 0;
    let streamError: unknown;
    const reader = stdout.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          totalRead += value.byteLength;
          if (totalRead > MAX_PROOF_FILE_BYTES) {
            oversized = true;
            terminateChild();
            await reader.cancel().catch(() => {});
            break;
          }
          hasher.update(value);
        }
      }
    } catch (err) {
      streamError = err;
      terminateChild();
      await reader.cancel().catch(() => {});
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    const [exitCode] = await Promise.all([proc.exited.catch(() => -1), stderrDrainP]);
    settled = true;
    if (timedOut) {
      return { ok: false, failureCode: 'read-error', reason: 'Timed out reading committed git blob' };
    }
    if (oversized) {
      return {
        ok: false,
        failureCode: 'artifact-too-large',
        reason: `Committed artifact exceeded ${MAX_PROOF_FILE_BYTES} bytes while hashing`,
      };
    }
    if (streamError !== undefined) {
      return {
        ok: false,
        failureCode: 'read-error',
        reason: `Error reading committed git blob stream: ${streamError instanceof Error ? streamError.message : String(streamError)}`,
      };
    }
    if (exitCode !== 0) {
      return { ok: false, failureCode: 'read-error', reason: `git cat-file blob exited with code ${exitCode}` };
    }
    if (totalRead !== expectedSizeBytes) {
      return {
        ok: false,
        failureCode: 'read-error',
        reason: `Committed blob byte count mismatch (expected ${expectedSizeBytes}, read ${totalRead})`,
      };
    }
    return { ok: true, sha256: hasher.digest('hex'), sizeBytes: totalRead };
  } finally {
    clearTimeout(timer);
    if (!settled) {
      terminateChild();
      await Promise.all([proc.exited.catch(() => -1), stderrDrainP]);
    }
  }
}

function normalizeCommittedGitRelPath(safeWorktreePath: string, rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const normalizedInput = sep === '\\' ? trimmed : trimmed.replace(/\\/g, '/');
  const candidate = isAbsolute(normalizedInput)
    ? resolve(normalizedInput)
    : resolve(safeWorktreePath, normalizedInput);
  const rel = relative(safeWorktreePath, candidate);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
    return null;
  }
  const posixRel = sep === '\\' ? rel.replace(/\\/g, '/') : rel;
  const segments = posixRel.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s === '.git')) {
    return null;
  }
  return posixRel;
}

/** Where an attempt with a worktree works: in the project's folder of it. */
export function attemptWorkFolder(worktreePath: string, projectFolder: string | undefined): string {
  return projectFolder ? join(worktreePath, projectFolder) : worktreePath;
}

/** A path from the top of the worktree, as Git gives it, seen from the project's folder. */
export function pathFromProject(projectFolder: string | undefined, path: string): string {
  return projectFolder ? posix.relative(projectFolder, path) : path;
}

/**
 * `relPaths` and `expectedDigests` start at the project's folder. `changedPaths` start at the top of the worktree and
 * may lie outside the project's folder: they are merged as well. The proof names all files from the project's folder.
 */
export async function verifyGitHeadArtifacts(
  safeWorktreePath: string,
  headSha: string,
  relPaths: readonly string[],
  expectedDigests?: Readonly<Record<string, string>>,
  requireOsContainment?: boolean,
  projectFolder?: string,
  changedPaths: readonly string[] = [],
): Promise<WorkspaceArtifactProof> {
  const toGitPath = (rawPath: string): string | null => {
    const rel = normalizeCommittedGitRelPath(attemptWorkFolder(safeWorktreePath, projectFolder), rawPath);
    return rel && projectFolder ? `${projectFolder}/${rel}` : rel;
  };
  const wanted = [
    ...relPaths.map((rawPath) => ({ rawPath, gitPath: toGitPath(rawPath) })),
    ...changedPaths.map((rawPath) => ({ rawPath, gitPath: normalizeCommittedGitRelPath(safeWorktreePath, rawPath) })),
  ];
  if (wanted.length === 0) {
    return {
      verified: false,
      artifacts: [],
      failureCode: 'empty-touched-paths',
      reason: 'At least one touched artifact path is required for execution proof',
    };
  }
  if (new Set(wanted.map((w) => w.gitPath ?? w.rawPath)).size > MAX_PROOF_PATHS) {
    return {
      verified: false,
      artifacts: [],
      failureCode: 'too-many-paths',
      reason: `Touched artifact paths exceed maximum allowed count (${MAX_PROOF_PATHS})`,
    };
  }
  if (expectedDigests !== undefined && Object.keys(expectedDigests).length > MAX_PROOF_PATHS) {
    return {
      verified: false,
      artifacts: [],
      failureCode: 'too-many-paths',
      reason: `expectedDigests exceeds maximum allowed count (${MAX_PROOF_PATHS})`,
    };
  }

  const canonicalExpectedDigests = new Map<string, { readonly rawKey: string; readonly digest: string }>();
  if (expectedDigests !== undefined) {
    for (const [rawKey, expectedValue] of Object.entries(expectedDigests)) {
      const canonicalRelKey = toGitPath(rawKey);
      if (!canonicalRelKey) {
        return {
          verified: false,
          artifacts: [],
          failureCode: 'path-escape',
          reason: `Invalid expectedDigests path: ${rawKey}`,
        };
      }
      if (typeof expectedValue !== 'string' || expectedValue.trim().length === 0) {
        return {
          verified: false,
          artifacts: [],
          failureCode: 'digest-mismatch',
          reason: `Invalid expected digest for ${rawKey}: digest must be a non-empty string`,
        };
      }
      const existing = canonicalExpectedDigests.get(canonicalRelKey);
      if (existing && existing.digest.toLowerCase() !== expectedValue.toLowerCase()) {
        return {
          verified: false,
          artifacts: [],
          failureCode: 'digest-mismatch',
          reason: `Conflicting expected digests for ${pathFromProject(projectFolder, canonicalRelKey)}`,
        };
      }
      canonicalExpectedDigests.set(canonicalRelKey, { rawKey, digest: expectedValue });
    }
  }

  const artifacts: AttestedArtifact[] = [];
  const verifiedCanonicalPaths = new Set<string>();
  for (const { rawPath, gitPath } of wanted) {
    if (!gitPath) {
      return {
        verified: false,
        artifacts,
        failureCode: 'path-escape',
        reason: `Artifact path escapes worktree root or targets restricted git metadata: ${rawPath}`,
      };
    }
    if (verifiedCanonicalPaths.has(gitPath)) {
      continue;
    }
    const canonicalRelPath = pathFromProject(projectFolder, gitPath);

    let lsTreeRes;
    try {
      lsTreeRes = await runHardenedGit(
        safeWorktreePath,
        ['-c', 'core.quotepath=false', 'ls-tree', '-z', '-l', headSha, '--', gitPath],
        { maxOutputBytes: 64 * 1024, requireOsContainment },
      );
    } catch (err) {
      return {
        verified: false,
        artifacts,
        failureCode: 'read-error',
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    if (!lsTreeRes.ok || lsTreeRes.truncated) {
      return {
        verified: false,
        artifacts,
        failureCode: 'read-error',
        reason: `Failed to inspect committed git tree for ${canonicalRelPath}`,
      };
    }
    const entries = lsTreeRes.stdout.split('\0').filter((e) => e.length > 0);
    if (entries.length !== 1) {
      return {
        verified: false,
        artifacts,
        failureCode: 'missing-committed-artifact',
        reason: `Expected artifact is not committed as a regular file at HEAD (${headSha}): ${canonicalRelPath}`,
      };
    }
    const entry = entries[0]!;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx <= 0) {
      return {
        verified: false,
        artifacts,
        failureCode: 'read-error',
        reason: `Malformed git ls-tree output for ${canonicalRelPath}`,
      };
    }
    const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
    const entryPath = entry.slice(tabIdx + 1);
    if (meta.length !== 4 || entryPath !== gitPath) {
      return {
        verified: false,
        artifacts,
        failureCode: 'missing-committed-artifact',
        reason: `Committed git tree entry did not match expected path: ${canonicalRelPath}`,
      };
    }
    const [mode, objType, objSha, sizeStr] = meta;
    if (objType !== 'blob' || (mode !== '100644' && mode !== '100755')) {
      return {
        verified: false,
        artifacts,
        failureCode: 'non-regular-file',
        reason: `Committed artifact must be a regular git blob (got mode ${mode} type ${objType}): ${canonicalRelPath}`,
      };
    }
    const sizeBytes = Number.parseInt(sizeStr ?? '', 10);
    if (!Number.isInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_PROOF_FILE_BYTES) {
      return {
        verified: false,
        artifacts,
        failureCode: 'artifact-too-large',
        reason: `Committed artifact exceeds ${MAX_PROOF_FILE_BYTES} bytes: ${canonicalRelPath}`,
      };
    }

    const blobHash = await hashHardenedGitBlob(safeWorktreePath, objSha!, sizeBytes, {
      requireOsContainment,
    });
    if (!blobHash.ok) {
      return {
        verified: false,
        artifacts,
        failureCode: blobHash.failureCode,
        reason: `${blobHash.reason}: ${canonicalRelPath}`,
      };
    }

    const expectedEntry = canonicalExpectedDigests.get(gitPath);
    if (expectedEntry !== undefined && expectedEntry.digest.toLowerCase() !== blobHash.sha256.toLowerCase()) {
      return {
        verified: false,
        artifacts,
        failureCode: 'digest-mismatch',
        reason: `Digest mismatch for committed blob ${canonicalRelPath}: expected ${expectedEntry.digest}, got ${blobHash.sha256}`,
      };
    }
    verifiedCanonicalPaths.add(gitPath);
    artifacts.push({
      path: canonicalRelPath,
      sha256: blobHash.sha256,
      sizeBytes: blobHash.sizeBytes,
      mtimeMs: 0,
    });
  }

  for (const [canonicalRelKey, entry] of canonicalExpectedDigests) {
    if (!verifiedCanonicalPaths.has(canonicalRelKey)) {
      return {
        verified: false,
        artifacts,
        failureCode: 'missing-expected-digest-artifact',
        reason: `Expected digest artifact was not referenced in touched paths: ${entry.rawKey}`,
      };
    }
  }

  return { verified: true, artifacts };
}

/** Of its submodules, Git compares only the commits: it would run what the settings of a submodule say to look at its files. */
const STATUS_ARGS = ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=dirty', '-z'] as const;
const LISTING_ARGS = ['-c', 'core.quotepath=false', 'ls-files', '-v', '--stage', '-z'] as const;
const HIDDEN_FROM_STATUS = 'Worktree git index contains skip-worktree or assume-unchanged entries; clear index flags and commit cleanly';

/**
 * Why the files of an attempt can't be taken for what its commit says, or undefined. `listing` is that of `top`.
 * An attempt may leave out what the project's own sparse checkout leaves out. With more than that, its checks would
 * pass without files that the project has.
 */
async function findHiddenFiles(top: string, listing: string, projectPath: string | undefined, requireOsContainment: boolean | undefined): Promise<string | undefined> {
  const { leftOut, mayHaveChanged } = filesHiddenFromStatus(top, listing);
  if (mayHaveChanged.length > 0) return HIDDEN_FROM_STATUS;
  // A submodule that is left out is the same as one that is not checked out.
  const files = [...leftOut].flatMap(([path, content]) => (content.startsWith('160000 ') ? [] : [path]));
  if (files.length === 0) return undefined;
  const project = projectPath === undefined ? undefined : discoverRepoLayout(projectPath).worktreeRoot;
  if (project === undefined) return HIDDEN_FROM_STATUS;
  const res = await runHardenedGit(project, LISTING_ARGS, { maxOutputBytes: MAX_FILE_LISTING_BYTES, requireOsContainment });
  if (!res.ok || res.truncated) return `The files that the project leaves out can't be listed: ${res.truncated ? 'there are too many' : res.stderr.trim()}`;
  const alsoThere = filesHiddenFromStatus(project, res.stdout).leftOut;
  const missing = files.find((path) => !alsoThere.has(path));
  return missing === undefined
    ? undefined
    : `The worktree leaves out files that the project has, for example "${missing}". Bring them back with "git sparse-checkout reapply" or "git sparse-checkout disable"`;
}

/** What is not in a commit in one of the submodules, also in one inside another, or undefined. `listing` is that of `top`. */
async function findChangeInSubmodules(top: string, listing: string, requireOsContainment: boolean | undefined): Promise<string | undefined> {
  const submodules = await inspectSubmodules(top, listing, { requireOsContainment });
  const changed = submodules.find((submodule) => submodule.problem !== undefined || submodule.files > 0 || submodule.hidesChanges);
  if (changed === undefined) return undefined;
  if (changed.problem !== undefined) return changed.problem;
  return changed.files > 0
    ? `The submodule "${changed.path}" has changes that are not committed in it`
    : `The submodule "${changed.path}" leaves out files, or marks them as skip-worktree or assume-unchanged, so that changes in them do not show`;
}

/**
 * The first submodule among the changed paths whose commit is in none of its remotes. It goes with the worktree, and
 * the project would then name a commit that nobody has.
 */
export async function findSubmoduleCommitOnlyHere(
  safeWorktreePath: string,
  changedPaths: readonly string[],
  requireOsContainment?: boolean,
): Promise<string | undefined> {
  for (const path of changedPaths) {
    const folder = join(safeWorktreePath, path);
    try {
      if (!lstatSync(folder).isDirectory() || !existsSync(join(folder, '.git'))) continue;
    } catch {
      continue; // Deleted
    }
    if (await countCommitsOnlyHere(folder, ['HEAD'], { requireOsContainment }) !== 0) return path;
  }
  return undefined;
}

/** `projectPath` is the project that an attempt's worktree was made from. */
export async function inspectGitWorktreeState(
  safeWorktreePath: string,
  requireOsContainment?: boolean,
  projectPath?: string,
): Promise<{
  readonly isGitRepo: boolean;
  readonly clean: boolean;
  readonly headSha?: string | undefined;
  readonly branch?: string | undefined;
  readonly reason?: string | undefined;
}> {
  if (!existsSync(join(safeWorktreePath, '.git'))) {
    return {
      isGitRepo: false,
      clean: false,
      reason: 'Worktree is missing .git metadata',
    };
  }
  let headRes;
  let statusRes;
  let branchRes;
  let lsFilesRes;
  try {
    [headRes, statusRes, branchRes, lsFilesRes] = await Promise.all([
      runHardenedGit(safeWorktreePath, ['rev-parse', '--verify', 'HEAD'], { requireOsContainment }),
      runHardenedGit(safeWorktreePath, STATUS_ARGS, { maxOutputBytes: MAX_FILE_LISTING_BYTES, requireOsContainment }),
      runHardenedGit(safeWorktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { requireOsContainment }),
      runHardenedGit(safeWorktreePath, LISTING_ARGS, { maxOutputBytes: MAX_FILE_LISTING_BYTES, requireOsContainment }),
    ]);
  } catch (err) {
    const detail = err instanceof GitHardeningError
      ? err.message
      : (err instanceof Error ? err.message : String(err));
    return {
      isGitRepo: true,
      clean: false,
      reason: `Hardened git worktree inspection rejected: ${detail}`,
    };
  }
  const headSha = headRes.stdout.trim();
  if (!headRes.ok || !isValidGitCommitSha(headSha)) {
    return {
      isGitRepo: true,
      clean: false,
      reason: `Failed to resolve committed HEAD SHA in worktree: ${(headRes.stderr || headRes.stdout || 'no HEAD commit').trim()}`,
    };
  }
  if (!statusRes.ok || statusRes.truncated) {
    return {
      isGitRepo: true,
      clean: false,
      headSha,
      reason: `Failed to verify clean worktree status${statusRes.truncated ? ' (status output truncated)' : ''}`,
    };
  }
  if (!lsFilesRes.ok || lsFilesRes.truncated) {
    return {
      isGitRepo: true,
      clean: false,
      headSha,
      reason: `Failed to inspect git index flags${lsFilesRes.truncated ? ' (index listing truncated)' : ''}`,
    };
  }
  const hidden = await findHiddenFiles(safeWorktreePath, lsFilesRes.stdout, projectPath, requireOsContainment);
  if (hidden !== undefined) return { isGitRepo: true, clean: false, headSha, reason: hidden };
  const clean = statusRes.stdout.length === 0;
  const branch = branchRes.ok ? branchRes.stdout.trim() || undefined : undefined;
  if (!clean) {
    return {
      isGitRepo: true,
      clean: false,
      headSha,
      ...(branch ? { branch } : {}),
      reason: 'Worktree has uncommitted or untracked changes; commit all changes on the branch before verification or merge',
    };
  }
  let changeInSubmodule: string | undefined;
  try {
    changeInSubmodule = await findChangeInSubmodules(safeWorktreePath, lsFilesRes.stdout, requireOsContainment);
  } catch (err) {
    changeInSubmodule = `The submodules can't be checked: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (changeInSubmodule !== undefined) {
    return { isGitRepo: true, clean: false, headSha, ...(branch ? { branch } : {}), reason: changeInSubmodule };
  }
  return {
    isGitRepo: true,
    clean: true,
    headSha,
    ...(branch ? { branch } : {}),
  };
}

/**
 * Auto-stage and commit clean non-ignored edits left in a contract attempt's isolated worktree
 * when an agent turn completes without running `git commit`. Fails closed on detached HEAD,
 * branch mismatch, unmerged conflict markers, skip-worktree/assume-unchanged index flags, or
 * git commit errors so verification always inspects genuine committed HEAD blobs.
 */
export async function autoCommitContractWorktree(
  safeWorktreePath: string,
  expectedBranch: string,
  commitMessage: string,
  requireOsContainment?: boolean,
  projectPath?: string,
): Promise<
  | { readonly ok: true; readonly committed: boolean; readonly headSha: string }
  | { readonly ok: false; readonly reason: string }
> {
  if (!existsSync(join(safeWorktreePath, '.git'))) {
    return { ok: false, reason: 'Worktree is missing .git metadata' };
  }
  let headRes;
  let statusRes;
  let branchRes;
  let lsFilesRes;
  let unmergedRes;
  try {
    [headRes, statusRes, branchRes, lsFilesRes, unmergedRes] = await Promise.all([
      runHardenedGit(safeWorktreePath, ['rev-parse', '--verify', 'HEAD'], { requireOsContainment }),
      runHardenedGit(safeWorktreePath, STATUS_ARGS, { maxOutputBytes: MAX_FILE_LISTING_BYTES, requireOsContainment }),
      runHardenedGit(safeWorktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { requireOsContainment }),
      runHardenedGit(safeWorktreePath, LISTING_ARGS, { maxOutputBytes: MAX_FILE_LISTING_BYTES, requireOsContainment }),
      runHardenedGit(
        safeWorktreePath,
        ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U', '-z'],
        { requireOsContainment },
      ),
    ]);
  } catch (err) {
    const detail = err instanceof GitHardeningError
      ? err.message
      : (err instanceof Error ? err.message : String(err));
    return { ok: false, reason: `Hardened git worktree inspection rejected: ${detail}` };
  }
  const headSha = headRes.stdout.trim();
  if (!headRes.ok || !isValidGitCommitSha(headSha)) {
    return {
      ok: false,
      reason: `Failed to resolve committed HEAD SHA in worktree: ${(headRes.stderr || headRes.stdout || 'no HEAD commit').trim()}`,
    };
  }
  if (!statusRes.ok || statusRes.truncated) {
    return {
      ok: false,
      reason: `Failed to inspect worktree status before auto-commit${statusRes.truncated ? ' (status output truncated)' : ''}`,
    };
  }
  if (!lsFilesRes.ok || lsFilesRes.truncated) {
    return {
      ok: false,
      reason: `Failed to inspect git index flags before auto-commit${lsFilesRes.truncated ? ' (index listing truncated)' : ''}`,
    };
  }
  const hidden = await findHiddenFiles(safeWorktreePath, lsFilesRes.stdout, projectPath, requireOsContainment);
  if (hidden !== undefined) return { ok: false, reason: hidden };
  const branch = branchRes.ok ? branchRes.stdout.trim() || undefined : undefined;
  if (!branch) {
    return { ok: false, reason: `Worktree HEAD is detached (expected branch ${expectedBranch})` };
  }
  if (branch !== expectedBranch) {
    return { ok: false, reason: `Worktree branch mismatch (expected ${expectedBranch}, got ${branch})` };
  }
  if (!unmergedRes.ok || unmergedRes.stdout.length > 0) {
    return { ok: false, reason: 'Worktree has unmerged conflict entries; resolve conflicts before verification' };
  }
  if (statusRes.stdout.length === 0) {
    return { ok: true, committed: false, headSha };
  }

  try {
    const addRes = await runGitAlsoOutsideSparse(['add', '-A'], () => discoverRepoLayout(safeWorktreePath).gitDir, (args) => runHardenedGit(safeWorktreePath, args, {
      timeoutMs: COMMIT_TIMEOUT_MS,
      requireOsContainment,
      writableGitDirs: true,
    }));
    if (!addRes.ok) {
      return {
        ok: false,
        reason: `Failed to stage contract attempt changes: ${(addRes.stderr || addRes.stdout).trim() || 'git add failed'}`,
      };
    }
    const [nameRes, emailRes] = await Promise.all([
      runHardenedGit(safeWorktreePath, ['config', '--get', 'user.name'], { requireOsContainment }),
      runHardenedGit(safeWorktreePath, ['config', '--get', 'user.email'], { requireOsContainment }),
    ]);
    const identityEnv: Record<string, string> = {};
    if (!nameRes.ok || !nameRes.stdout.trim()) {
      identityEnv['GIT_AUTHOR_NAME'] = 'GoodVibes Contract';
      identityEnv['GIT_COMMITTER_NAME'] = 'GoodVibes Contract';
    }
    if (!emailRes.ok || !emailRes.stdout.trim()) {
      identityEnv['GIT_AUTHOR_EMAIL'] = 'goodvibes@goodvibes.local';
      identityEnv['GIT_COMMITTER_EMAIL'] = 'goodvibes@goodvibes.local';
    }
    const cleanMsg = commitMessage.trim().replace(/[\r\n\0]+/g, ' ').slice(0, 200) || 'Auto-commit contract attempt changes';
    const commitRes = await runHardenedGit(safeWorktreePath, ['commit', '--no-gpg-sign', '-m', cleanMsg], {
      timeoutMs: COMMIT_TIMEOUT_MS,
      requireOsContainment,
      writableGitDirs: true,
      ...(Object.keys(identityEnv).length > 0 ? { extraEnv: identityEnv } : {}),
    });
    if (!commitRes.ok) {
      return {
        ok: false,
        reason: `Failed to auto-commit contract attempt changes: ${(commitRes.stderr || commitRes.stdout).trim() || 'git commit failed'}`,
      };
    }
    const newHeadRes = await runHardenedGit(safeWorktreePath, ['rev-parse', '--verify', 'HEAD'], { requireOsContainment });
    const newHeadSha = newHeadRes.stdout.trim();
    if (!newHeadRes.ok || !isValidGitCommitSha(newHeadSha)) {
      return { ok: false, reason: 'Auto-commit succeeded but failed to resolve new HEAD commit SHA' };
    }
    return { ok: true, committed: true, headSha: newHeadSha };
  } catch (err) {
    const detail = err instanceof GitHardeningError
      ? err.message
      : (err instanceof Error ? err.message : String(err));
    return { ok: false, reason: `Auto-commit failed: ${detail}` };
  }
}

/**
 * The first `limit` files of a change that can be hashed one by one: regular files that are still there and not too
 * large. For the rest of the change (what it deleted, links, large files, files past the limit) the commit stands.
 */
export function hashableChangedFiles(
  safeWorktreePath: string,
  changedPaths: readonly string[],
  limit: number,
): string[] {
  const files: string[] = [];
  for (const path of changedPaths) {
    if (files.length >= limit) break;
    if (normalizeCommittedGitRelPath(safeWorktreePath, path) !== path) continue;
    const file = join(safeWorktreePath, path);
    try {
      const st = lstatSync(file);
      // A file reached through a link, or by a spelling only the file system accepts, isn't in the commit by this name.
      if (st.isFile() && st.size <= MAX_PROOF_FILE_BYTES && realpathSync.native(file) === file) files.push(path);
    } catch {
      // Deleted
    }
  }
  return files;
}

/** A link among the changed paths that leads out of the worktree, or would once it is merged. */
export function findLinkLeadingOut(safeWorktreePath: string, changedPaths: readonly string[]): string | undefined {
  const isOutside = (path: string): boolean => {
    const rel = relative(safeWorktreePath, path);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  };
  return changedPaths.find((path) => {
    const link = join(safeWorktreePath, path);
    let target: string;
    try {
      if (!lstatSync(link).isSymbolicLink()) return false;
      target = readlinkSync(link);
    } catch {
      return false; // Deleted
    }
    if (isAbsolute(target) || isOutside(resolve(dirname(link), target))) return true;
    try {
      return isOutside(realpathSync.native(link));
    } catch {
      return false; // Leads to nothing yet, but stays inside
    }
  });
}

export function canonicalizeExistingDir(rawPath: string, label: string): string {
  const safe = assertSafeWorkspaceDir(resolve(rawPath), label);
  try {
    return realpathSync(safe);
  } catch {
    return safe;
  }
}
