import { createHash, type Hash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import {
  assertSafeWorkspaceDir,
  buildSanitizedEnv,
  readStreamBounded,
  runContained,
  spawnContainedProcess,
  untilSandboxIsKnown,
} from '@goodvibes/sandbox';
import {
  buildHardenedGitEnv,
  countCommitsOnlyHere,
  discoverRepoLayout,
  filesHiddenFromStatus,
  GitHardeningError,
  inspectSubmodules,
  listMarkedFiles,
  nameText,
  type PreparedGit,
  stageFiles,
  withPreparedGit,
} from '@goodvibes/vcs-git';
import {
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

function buildHardenedContractGitEnv(): Record<string, string> {
  const baseProcessEnv: Record<string, string | undefined> = { ...process.env };
  delete baseProcessEnv['GIT_INDEX_FILE'];
  const sanitizedEnv = buildSanitizedEnv(baseProcessEnv, undefined, []);
  return buildHardenedGitEnv(sanitizedEnv);
}

interface HardenedGitOptions {
  /** What Git reads. */
  readonly input?: Uint8Array | undefined;
  /** Gets all that Git writes, as it comes. Otherwise `stdout` has the start of it. */
  readonly onOutput?: ((piece: Uint8Array) => void) | undefined;
  readonly requireOsContainment?: boolean | undefined;
  readonly writableGitDirs?: boolean | undefined;
  readonly extraEnv?: Readonly<Record<string, string>> | undefined;
  /** The submodules that Git can go into, where that depends on more than its arguments. */
  readonly submodules?: readonly string[] | undefined;
}

interface HardenedGitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const MAX_OUTPUT_BYTES = 256 * 1024;

function runHardenedGit(safeWorktreePath: string, args: readonly string[], opts?: HardenedGitOptions): Promise<HardenedGitResult> {
  const gitEnv = { ...buildHardenedContractGitEnv(), ...opts?.extraEnv };
  return withPreparedGit(safeWorktreePath, args, gitEnv, { contained: Boolean(opts?.requireOsContainment), submodules: opts?.submodules }, (prepared) =>
    runPreparedGit(safeWorktreePath, prepared, opts));
}

async function runPreparedGit(
  safeWorktreePath: string,
  { hardenedArgs, hardenedEnv, filters }: PreparedGit,
  opts: HardenedGitOptions | undefined,
): Promise<HardenedGitResult> {
  const requireContainment = Boolean(opts?.requireOsContainment);
  const gitArgv = ['git', '--no-optional-locks', ...hardenedArgs];

  if (requireContainment) {
    await untilSandboxIsKnown();
    const gitDirBinds = resolveWorktreeGitRoBinds(safeWorktreePath);
    const writableGitDirs = opts?.writableGitDirs || filters.active;
    const extraRoBinds = [...filters.programs, ...(writableGitDirs ? [] : gitDirBinds)];
    const proc = spawnContainedProcess(gitArgv, {
      cwd: safeWorktreePath,
      env: hardenedEnv,
      stdin: opts?.input ? 'pipe' : 'ignore',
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
    if (opts?.input) {
      // When Git ends before it has read all, it says why itself.
      for (const written of [proc.stdin?.write(opts.input), proc.stdin?.end?.()]) void Promise.resolve(written).catch(() => {});
    }
    const [stdoutRes, stderrRes, exitCode] = await Promise.all([
      readStreamBounded(proc.stdout, MAX_OUTPUT_BYTES, undefined, opts?.onOutput),
      readStreamBounded(proc.stderr, MAX_OUTPUT_BYTES),
      proc.exited.catch(() => -1),
    ]);
    return {
      ok: exitCode === 0,
      stdout: stdoutRes.text,
      stderr: exitCode === 0 ? stderrRes.text : filters.explain(stderrRes.text),
      exitCode,
    };
  }

  const res = await runContained(gitArgv, {
    cwd: safeWorktreePath,
    workspaceRoot: safeWorktreePath,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    env: hardenedEnv,
    replaceEnv: true,
    boundary: 'host-allowed',
    onStart: filters.begun,
    input: opts?.input,
    onOutput: opts?.onOutput,
  });
  return {
    ok: res.exitCode === 0,
    stdout: res.stdout,
    stderr: res.exitCode === 0 ? res.stderr : filters.explain(res.stderr),
    exitCode: res.exitCode,
  };
}

/** What `git ls-tree` says of each of these files, with the name as Git gives it. Those that the commit doesn't have are missing. */
async function listCommitted(
  safeWorktreePath: string,
  commit: string,
  paths: readonly string[],
  requireOsContainment: boolean | undefined,
): Promise<ReadonlyMap<string, readonly [mode: string, type: string, sha: string, size: string]>> {
  if (paths.length === 0) return new Map();
  const pieces: Buffer[] = [];
  const res = await runHardenedGit(safeWorktreePath, ['ls-tree', '-z', '-l', commit, '--', ...paths], {
    requireOsContainment,
    onOutput: (piece) => pieces.push(Buffer.from(piece)),
  });
  if (!res.ok) throw new Error(`Failed to inspect the files of the commit: ${res.stderr.trim()}`);
  const found = new Map<string, readonly [string, string, string, string]>();
  for (const entry of Buffer.concat(pieces).toString('latin1').split('\0')) {
    const tab = entry.indexOf('\t');
    const [mode, type, sha, size] = entry.slice(0, Math.max(0, tab)).split(/ +/);
    if (mode !== undefined && type !== undefined && sha !== undefined && size !== undefined) found.set(entry.slice(tab + 1), [mode, type, sha, size]);
  }
  return found;
}

interface FileHash {
  readonly sha256: string;
  readonly sizeBytes: number;
}

/** The hash and size of each of these files as Git has them. They come one after another, and none is held in memory. */
async function hashCommittedFiles(safeWorktreePath: string, shas: readonly string[], requireOsContainment: boolean | undefined): Promise<readonly FileHash[]> {
  if (shas.length === 0) return [];
  const hashes: FileHash[] = [];
  let line = '';
  let file: { readonly hash: Hash; readonly sizeBytes: number; left: number } | undefined;
  let problem: string | undefined;
  const take = (piece: Uint8Array): void => {
    for (let at = 0; at < piece.byteLength && problem === undefined;) {
      if (file === undefined) {
        // `<name> blob <size>` stands before the contents, and a line end after them.
        const end = piece.indexOf(0x0a, at);
        line += Buffer.from(piece.subarray(at, end < 0 ? undefined : end)).toString('latin1');
        if (end < 0) return;
        at = end + 1;
        const said = line;
        line = '';
        if (said === '') continue;
        const size = /^\w+ blob (\d+)$/.exec(said)?.[1];
        if (size === undefined) {
          problem = `Git can't read a file of the commit: ${said}`;
          return;
        }
        file = { hash: createHash('sha256'), sizeBytes: Number(size), left: Number(size) };
      }
      const part = piece.subarray(at, at + file.left);
      file.hash.update(part);
      file.left -= part.byteLength;
      at += part.byteLength;
      if (file.left === 0) {
        hashes.push({ sha256: file.hash.digest('hex'), sizeBytes: file.sizeBytes });
        file = undefined;
      }
    }
  };
  const res = await runHardenedGit(safeWorktreePath, ['cat-file', '--batch'], {
    requireOsContainment,
    input: Buffer.from(shas.map((sha) => `${sha}\n`).join('')),
    onOutput: take,
  });
  if (problem !== undefined || !res.ok || hashes.length !== shas.length) {
    throw new Error(problem ?? `Git can't read the files of the commit: ${res.stderr.trim() || `it ended with ${res.exitCode}`}`);
  }
  return hashes;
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
  const fail = (failureCode: string, reason: string): WorkspaceArtifactProof => ({ verified: false, artifacts, failureCode, reason });
  /** The files up to the first one that isn't as it has to be, with their contents' names in Git. */
  const files = new Map<string, string>();
  let failed: WorkspaceArtifactProof | undefined;
  try {
    const committed = await listCommitted(safeWorktreePath, headSha, wanted.flatMap(({ gitPath }) => (gitPath ? [gitPath] : [])), requireOsContainment);
    for (const { rawPath, gitPath } of wanted) {
      if (!gitPath) {
        failed = fail('path-escape', `Artifact path escapes worktree root or targets restricted git metadata: ${rawPath}`);
        break;
      }
      const path = pathFromProject(projectFolder, gitPath);
      const entry = committed.get(Buffer.from(gitPath, 'utf8').toString('latin1'));
      if (!entry) {
        failed = fail('missing-committed-artifact', `The file "${path}" is expected, but no such file was committed.`);
        break;
      }
      const [mode, type, sha] = entry;
      if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
        failed = fail('non-regular-file', `Committed artifact must be a regular git blob (got mode ${mode} type ${type}): ${path}`);
        break;
      }
      files.set(gitPath, sha);
    }
    const hashes = await hashCommittedFiles(safeWorktreePath, [...files.values()], requireOsContainment);
    let next = 0;
    for (const gitPath of files.keys()) {
      const { sha256, sizeBytes } = hashes[next++]!;
      const path = pathFromProject(projectFolder, gitPath);
      const expected = canonicalExpectedDigests.get(gitPath);
      if (expected !== undefined && expected.digest.toLowerCase() !== sha256) {
        return fail('digest-mismatch', `Digest mismatch for committed blob ${path}: expected ${expected.digest}, got ${sha256}`);
      }
      artifacts.push({ path, sha256, sizeBytes, mtimeMs: 0 });
    }
  } catch (err) {
    return fail('read-error', err instanceof Error ? err.message : String(err));
  }
  if (failed) return failed;

  for (const [canonicalRelKey, entry] of canonicalExpectedDigests) {
    if (!files.has(canonicalRelKey)) {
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
const STATUS_ARGS = ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=dirty', '-z'] as const;
const HIDDEN_FROM_STATUS = 'Worktree git index contains skip-worktree or assume-unchanged entries; clear index flags and commit cleanly';

/**
 * Why the files of an attempt can't be taken for what its commit says, or undefined. `marked` is what `listMarkedFiles`
 * says of `top`. An attempt may leave out what the project's own sparse checkout leaves out. With more than that, its
 * checks would pass without files that the project has.
 */
async function findHiddenFiles(top: string, marked: readonly string[], projectPath: string | undefined, requireOsContainment: boolean | undefined): Promise<string | undefined> {
  const { leftOut, mayHaveChanged } = filesHiddenFromStatus(top, marked);
  if (mayHaveChanged.length > 0) return HIDDEN_FROM_STATUS;
  // A submodule that is left out is the same as one that is not checked out.
  const files = [...leftOut].flatMap(([path, content]) => (content.startsWith('160000 ') ? [] : [path]));
  if (files.length === 0) return undefined;
  const project = projectPath === undefined ? undefined : discoverRepoLayout(projectPath).worktreeRoot;
  if (project === undefined) return HIDDEN_FROM_STATUS;
  let alsoThere: ReadonlyMap<string, string>;
  try {
    alsoThere = filesHiddenFromStatus(project, await listMarkedFiles(project, { requireOsContainment })).leftOut;
  } catch (err) {
    return `The files that the project leaves out can't be listed: ${err instanceof Error ? err.message : String(err)}`;
  }
  const missing = files.find((path) => !alsoThere.has(path));
  return missing === undefined
    ? undefined
    : `The worktree leaves out files that the project has, for example "${nameText(missing)}". Bring them back with "git sparse-checkout reapply" or "git sparse-checkout disable"`;
}

/** What is not in a commit in one of the submodules, also in one inside another, or undefined. `marked` is as above. */
async function findChangeInSubmodules(top: string, marked: readonly string[], requireOsContainment: boolean | undefined): Promise<string | undefined> {
  const submodules = await inspectSubmodules(top, marked, { requireOsContainment });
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
      if (!lstatSync(folder).isDirectory()) continue;
    } catch {
      continue; // Deleted
    }
    // One without files, where Git would tell of the project around it.
    if (discoverRepoLayout(folder).worktreeRoot !== realpathSync(folder)) continue;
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
  let marked;
  try {
    [headRes, statusRes, branchRes, marked] = await Promise.all([
      runHardenedGit(safeWorktreePath, ['rev-parse', '--verify', 'HEAD'], { requireOsContainment }),
      runHardenedGit(safeWorktreePath, STATUS_ARGS, { requireOsContainment }),
      runHardenedGit(safeWorktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { requireOsContainment }),
      listMarkedFiles(safeWorktreePath, { requireOsContainment }),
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
  if (!statusRes.ok) {
    return { isGitRepo: true, clean: false, headSha, reason: `Failed to verify clean worktree status: ${statusRes.stderr.trim()}` };
  }
  const hidden = await findHiddenFiles(safeWorktreePath, marked, projectPath, requireOsContainment);
  if (hidden !== undefined) return { isGitRepo: true, clean: false, headSha, reason: hidden };
  // Of many changes only the first are in there, which is enough to know that there are some.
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
    changeInSubmodule = await findChangeInSubmodules(safeWorktreePath, marked, requireOsContainment);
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
  let marked;
  let unmergedRes;
  try {
    [headRes, statusRes, branchRes, marked, unmergedRes] = await Promise.all([
      runHardenedGit(safeWorktreePath, ['rev-parse', '--verify', 'HEAD'], { requireOsContainment }),
      runHardenedGit(safeWorktreePath, STATUS_ARGS, { requireOsContainment }),
      runHardenedGit(safeWorktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { requireOsContainment }),
      listMarkedFiles(safeWorktreePath, { requireOsContainment }),
      runHardenedGit(safeWorktreePath, ['ls-files', '--unmerged', '-z'], { requireOsContainment }),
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
  if (!statusRes.ok) {
    return { ok: false, reason: `Failed to inspect worktree status before auto-commit: ${statusRes.stderr.trim()}` };
  }
  const hidden = await findHiddenFiles(safeWorktreePath, marked, projectPath, requireOsContainment);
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
    try {
      await stageFiles(safeWorktreePath, ['.'], { requireOsContainment });
    } catch (err) {
      return { ok: false, reason: `Failed to stage contract attempt changes: ${err instanceof Error ? err.message : String(err)}` };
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
    const cleanMsg = firstChars(commitMessage.trim().replace(/[\r\n\0]+/g, ' '), 200) || 'Auto-commit contract attempt changes';
    const commitRes = await runHardenedGit(safeWorktreePath, ['commit', '--no-gpg-sign', '-m', cleanMsg], {
      requireOsContainment,
      writableGitDirs: true,
      submodules: [],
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

/** So many bytes are hashed in a moment. */
const QUICKLY_HASHED_BYTES = 10 * 1024 * 1024;

/**
 * The first `limit` files of a change to list with their hashes: regular files that are still there and not too large.
 * For the rest of the change (what it deleted, links, large files, files past the limit) the commit stands.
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
      if (st.isFile() && st.size <= QUICKLY_HASHED_BYTES && realpathSync.native(file) === file) files.push(path);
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
