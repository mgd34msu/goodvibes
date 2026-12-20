import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort, JsonValue } from '@goodvibes/judgment';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir, buildSanitizedEnv, runContained, spawnContainedProcess, stopChildGracefully } from '@goodvibes/sandbox';
import { buildHardenedGitArgs, buildHardenedGitEnv, GitHardeningError } from '@goodvibes/vcs-git';
import {
  bestOfNSelector,
  composedDeliverableReviewBattery,
  criticalBestOfNSelector,
  criticalDeliverableJudgeBattery,
  evidenceCitationBattery,
  finalAnswerReviewBattery,
  groupJudgeBattery,
} from './batteries.ts';
import {
  changedFinalAcceptancePolicy,
  createAcceptancePolicySnapshot,
  excerptCitedLines,
  MAX_PROOF_FILE_BYTES,
  MAX_PROOF_PATHS,
  packSelectionCandidates,
  verifyWorkspaceArtifacts,
  type AcceptancePolicySnapshot,
  type AttestedArtifact,
  type ContractStakes,
  type WorkspaceArtifactProof,
} from './evidence.ts';

export type ContractStatus = 'draft' | 'running' | 'verifying' | 'completed' | 'failed' | 'cancelled';
export type ContractTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface StructuredCriterion {
  readonly id: string;
  readonly text: string;
  readonly origin: 'initial' | 'owner';
  readonly disposition: 'judged' | 'retained';
  readonly status: 'unread' | 'met' | 'unmet';
}

export interface WorkContractRecord {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly goal: string;
  readonly criteria: readonly string[];
  readonly structuredCriteria: readonly StructuredCriterion[];
  readonly expectedArtifacts: readonly string[];
  readonly stakes: ContractStakes;
  readonly locked: boolean;
  readonly fixRounds: number;
  readonly maxFixRounds: number;
  readonly status: ContractStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ContractTaskRecord {
  readonly id: string;
  readonly contractId: string;
  readonly title: string;
  readonly dependsOn: readonly string[];
  readonly status: ContractTaskStatus;
  readonly sessionId?: string | undefined;
  readonly evidence?: string | undefined;
  readonly updatedAt: number;
}

export interface ContractAttemptRecord {
  readonly id: string;
  readonly contractId: string;
  readonly label: string;
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly verifiedHeadSha?: string | undefined;
  readonly summary: string;
  readonly answer?: string | undefined;
  readonly diffStat?: string | undefined;
  readonly unifiedDiff?: string | undefined;
  readonly verificationStatus: 'pending' | 'passed' | 'failed';
  readonly decisionId?: string | undefined;
  readonly score?: number | undefined;
  readonly winner: boolean;
  readonly createdAt: number;
}

export interface ContractWorktreeInfo {
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseRef?: string | undefined;
}

export interface ContractWorktreeDiff {
  readonly diffStat: string;
  readonly unifiedDiff: string;
  readonly touchedPaths?: readonly string[] | undefined;
  readonly headSha?: string | undefined;
  readonly clean?: boolean | undefined;
}

export interface ContractWorktreeMergeResult {
  readonly ok: boolean;
  readonly conflicted?: boolean | undefined;
  readonly conflictFiles?: readonly string[] | undefined;
  readonly error?: string | undefined;
  readonly mergeCommitSha?: string | undefined;
}

export interface ContractWorktreeVerification {
  readonly valid: boolean;
  readonly branch?: string | undefined;
  readonly headSha?: string | undefined;
  readonly clean?: boolean | undefined;
  readonly reason?: string | undefined;
}

export interface ContractWorktreeProvisioner {
  readonly createWorktree: (input: {
    readonly projectId: string;
    readonly projectPath: string;
    readonly contractId: string;
    readonly attemptId: string;
    readonly label: string;
  }) => Promise<ContractWorktreeInfo>;
  readonly diffWorktree: (input: {
    readonly projectPath: string;
    readonly worktreePath: string;
    readonly branchName: string;
  }) => Promise<ContractWorktreeDiff>;
  readonly mergeWorktree: (input: {
    readonly projectPath: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly contractId: string;
    readonly attemptId: string;
    readonly expectedHeadSha?: string | undefined;
  }) => Promise<ContractWorktreeMergeResult>;
  readonly removeWorktree: (input: {
    readonly projectPath: string;
    readonly worktreePath: string;
    readonly branchName: string;
    readonly force?: boolean | undefined;
  }) => Promise<void>;
  readonly verifyWorktree?: ((input: {
    readonly projectPath: string;
    readonly worktreePath: string;
    readonly branchName: string;
  }) => Promise<ContractWorktreeVerification> | ContractWorktreeVerification) | undefined;
}

export interface ContractEngineOptions {
  readonly worktreeProvisioner?: ContractWorktreeProvisioner | undefined;
  readonly resolveProjectPath?: ((projectId: string) => string | undefined) | undefined;
  readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
}

export interface ContractVerificationSnapshot {
  readonly criteriaJson: string;
  readonly stakes: ContractStakes;
  readonly amendmentCount: number;
}

class StaleVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleVerificationError';
  }
}

export interface PickWinnerResult {
  readonly ok: boolean;
  readonly merged?: boolean | undefined;
  readonly conflicted?: boolean | undefined;
  readonly conflictFiles?: readonly string[] | undefined;
  readonly error?: string | undefined;
  readonly mergeCommitSha?: string | undefined;
  readonly cleanedWorktrees?: readonly string[] | undefined;
}

export interface VerifyAttemptOptions {
  readonly workspaceRoot?: string | undefined;
  readonly touchedPaths?: readonly string[] | undefined;
  readonly expectedDigests?: Readonly<Record<string, string>> | undefined;
  readonly verifiedHeadSha?: string | undefined;
  readonly precomputedProof?: WorkspaceArtifactProof | undefined;
  readonly status?: 'passed' | 'failed' | undefined;
  readonly evidence?: string | undefined;
  readonly decisionIds?: readonly string[] | undefined;
  readonly hasDecisionId?: ((id: string) => boolean) | undefined;
  readonly expectedContractSnapshot?: ContractVerificationSnapshot | undefined;
  readonly expectedAttemptEpoch?: number | undefined;
}

export interface VerifyAttemptResult {
  readonly attempt: ContractAttemptRecord;
  readonly verificationStatus: 'passed' | 'failed';
  readonly proof?: ContractProofRecord | undefined;
}

export interface ContractPostTurnInput {
  readonly sessionId: string;
  readonly status: 'completed' | 'cancelled' | 'failed';
  readonly content: string;
  readonly projectPath?: string | undefined;
  readonly touchedPaths?: readonly string[] | undefined;
  readonly expectedDigests?: Readonly<Record<string, string>> | undefined;
}

export interface ContractCheckReceipt {
  readonly id: string;
  readonly contractId: string;
  readonly scope: 'unit' | 'group' | 'deliverable' | 'best-of-n' | 'final-answer' | 'citation';
  readonly targetId: string;
  readonly result: 'pass' | 'fail' | 'escalate';
  readonly policy: AcceptancePolicySnapshot;
  readonly decisionIds: readonly string[];
  readonly evidenceDigest?: string | undefined;
  readonly receipt: Record<string, unknown>;
  readonly createdAt: number;
}

export interface ContractAmendmentRecord {
  readonly id: string;
  readonly contractId: string;
  readonly instruction: string;
  readonly notes: readonly string[];
  readonly beforeCriteria: readonly StructuredCriterion[];
  readonly afterCriteria: readonly StructuredCriterion[];
  readonly createdAt: number;
}

export interface ContractProofRecord {
  readonly id: string;
  readonly contractId: string;
  readonly attemptId?: string | undefined;
  readonly workspaceRoot: string;
  readonly verifiedHeadSha?: string | undefined;
  readonly proof: WorkspaceArtifactProof;
  readonly decisionIds: readonly string[];
  readonly createdAt: number;
}

interface RawContractRow {
  id: string;
  project_id: string;
  title: string;
  goal: string;
  criteria_json: string;
  criteria_structured_json: string | null;
  expected_artifacts_json: string | null;
  stakes: string | null;
  locked: number | null;
  fix_rounds: number | null;
  max_fix_rounds: number | null;
  status: string;
  created_at: number;
  updated_at: number;
}

interface RawAttemptRow {
  id: string;
  contract_id: string;
  label: string;
  driver_id: string;
  model: string | null;
  session_id: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  verified_head_sha: string | null;
  summary: string;
  answer: string | null;
  diff_stat: string | null;
  unified_diff: string | null;
  verification_status: string | null;
  decision_id: string | null;
  score: number | null;
  winner: number;
  created_at: number;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isSafeGitBranchName(branchName: string): boolean {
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

function isValidGitCommitSha(sha: string | undefined): sha is string {
  return typeof sha === 'string' && GIT_COMMIT_SHA_RE.test(sha.trim());
}

const MAX_WORKTREE_GITFILE_BYTES = 8 * 1024;

function resolveRequireOsContainment(opt: boolean | (() => boolean) | undefined): boolean {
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

function buildHardenedContractGitEnv(): Record<string, string | undefined> {
  const baseProcessEnv: Record<string, string | undefined> = { ...process.env };
  delete baseProcessEnv['GIT_INDEX_FILE'];
  const sanitizedEnv = buildSanitizedEnv(baseProcessEnv, undefined, []);
  return buildHardenedGitEnv(sanitizedEnv);
}

async function runHardenedGit(
  safeWorktreePath: string,
  args: readonly string[],
  opts?: {
    readonly timeoutMs?: number | undefined;
    readonly maxOutputBytes?: number | undefined;
    readonly requireOsContainment?: boolean | undefined;
  },
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly exitCode: number; readonly truncated: boolean }> {
  const hardenedArgs = buildHardenedGitArgs(safeWorktreePath, args);
  const gitArgv = ['git', '--no-optional-locks', ...hardenedArgs];
  const hardenedEnv = buildHardenedContractGitEnv();
  const timeoutMs = opts?.timeoutMs ?? 10_000;
  const maxOutputBytes = opts?.maxOutputBytes ?? 256 * 1024;
  const requireContainment = Boolean(opts?.requireOsContainment);

  if (requireContainment) {
    const extraRoBinds = resolveWorktreeGitRoBinds(safeWorktreePath);
    const proc = spawnContainedProcess(gitArgv, {
      cwd: safeWorktreePath,
      env: hardenedEnv,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      sandboxPolicy: 'contain',
      boundary: 'required',
      ...(extraRoBinds.length > 0 ? { extraRoBinds } : {}),
    });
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
    (timer as unknown as { unref?: () => void }).unref?.();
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
            ? redactLocalText(String(stdoutRes.streamError ?? stderrRes.streamError))
            : stderrRes.text,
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
  });
  return {
    ok: res.exitCode === 0,
    stdout: res.stdout,
    stderr: res.stderr,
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
      reason: redactLocalText(err instanceof Error ? err.message : String(err)),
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
      reason: redactLocalText(err instanceof Error ? err.message : String(err)),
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
  (timer as unknown as { unref?: () => void }).unref?.();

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
        reason: `Error reading committed git blob stream: ${redactLocalText(streamError instanceof Error ? streamError.message : String(streamError))}`,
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

async function verifyGitHeadArtifacts(
  safeWorktreePath: string,
  headSha: string,
  relPaths: readonly string[],
  expectedDigests?: Readonly<Record<string, string>>,
  requireOsContainment?: boolean,
): Promise<WorkspaceArtifactProof> {
  if (relPaths.length === 0) {
    return {
      verified: false,
      artifacts: [],
      failureCode: 'empty-touched-paths',
      reason: 'At least one touched artifact path is required for execution proof',
    };
  }
  if (relPaths.length > MAX_PROOF_PATHS) {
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
      const canonicalRelKey = normalizeCommittedGitRelPath(safeWorktreePath, rawKey);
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
          reason: `Conflicting expected digests for ${canonicalRelKey}`,
        };
      }
      canonicalExpectedDigests.set(canonicalRelKey, { rawKey, digest: expectedValue });
    }
  }

  const artifacts: AttestedArtifact[] = [];
  const verifiedCanonicalPaths = new Set<string>();
  for (const rawPath of relPaths) {
    const canonicalRelPath = normalizeCommittedGitRelPath(safeWorktreePath, rawPath);
    if (!canonicalRelPath) {
      return {
        verified: false,
        artifacts,
        failureCode: 'path-escape',
        reason: `Artifact path escapes worktree root or targets restricted git metadata: ${rawPath}`,
      };
    }
    if (verifiedCanonicalPaths.has(canonicalRelPath)) {
      continue;
    }

    let lsTreeRes;
    try {
      lsTreeRes = await runHardenedGit(
        safeWorktreePath,
        ['-c', 'core.quotepath=false', 'ls-tree', '-z', '-l', headSha, '--', canonicalRelPath],
        { maxOutputBytes: 64 * 1024, requireOsContainment },
      );
    } catch (err) {
      return {
        verified: false,
        artifacts,
        failureCode: 'read-error',
        reason: redactLocalText(err instanceof Error ? err.message : String(err)),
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
    if (meta.length !== 4 || entryPath !== canonicalRelPath) {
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

    const expectedEntry = canonicalExpectedDigests.get(canonicalRelPath);
    if (expectedEntry !== undefined && expectedEntry.digest.toLowerCase() !== blobHash.sha256.toLowerCase()) {
      return {
        verified: false,
        artifacts,
        failureCode: 'digest-mismatch',
        reason: `Digest mismatch for committed blob ${canonicalRelPath}: expected ${expectedEntry.digest}, got ${blobHash.sha256}`,
      };
    }
    verifiedCanonicalPaths.add(canonicalRelPath);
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

async function inspectGitWorktreeState(
  safeWorktreePath: string,
  requireOsContainment?: boolean,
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
      runHardenedGit(
        safeWorktreePath,
        ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=all', '-z'],
        { requireOsContainment },
      ),
      runHardenedGit(safeWorktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { requireOsContainment }),
      runHardenedGit(safeWorktreePath, ['-c', 'core.quotepath=false', 'ls-files', '-v', '-z'], {
        maxOutputBytes: 4 * 1024 * 1024,
        requireOsContainment,
      }),
    ]);
  } catch (err) {
    const detail = err instanceof GitHardeningError
      ? err.message
      : (err instanceof Error ? err.message : String(err));
    return {
      isGitRepo: true,
      clean: false,
      reason: `Hardened git worktree inspection rejected: ${redactLocalText(detail)}`,
    };
  }
  const headSha = headRes.stdout.trim();
  if (!headRes.ok || !isValidGitCommitSha(headSha)) {
    return {
      isGitRepo: true,
      clean: false,
      reason: `Failed to resolve committed HEAD SHA in worktree: ${redactLocalText((headRes.stderr || headRes.stdout || 'no HEAD commit').trim())}`,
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
  for (const entry of lsFilesRes.stdout.split('\0')) {
    if (!entry) continue;
    const tag = entry[0]!;
    // 'S' = skip-worktree, lowercase a-z = assume-unchanged (both hide working-tree divergence from git status)
    if (tag === 'S' || (tag >= 'a' && tag <= 'z')) {
      return {
        isGitRepo: true,
        clean: false,
        headSha,
        reason: 'Worktree git index contains skip-worktree or assume-unchanged entries; clear index flags and commit cleanly',
      };
    }
  }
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
  return {
    isGitRepo: true,
    clean: true,
    headSha,
    ...(branch ? { branch } : {}),
  };
}

function filterNonDeletedWorktreePaths(
  safeWorktreePath: string,
  relPaths: readonly string[],
): string[] {
  const kept: string[] = [];
  for (const raw of relPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.includes('\0') || isAbsolute(trimmed)) {
      kept.push(trimmed);
      continue;
    }
    const candidate = resolve(safeWorktreePath, trimmed);
    const rel = relative(safeWorktreePath, candidate);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
      kept.push(trimmed);
      continue;
    }
    try {
      lstatSync(candidate);
      kept.push(trimmed);
    } catch (err) {
      const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
      if (code !== 'ENOENT') {
        kept.push(trimmed);
      }
    }
  }
  return kept;
}

function canonicalizeExistingDir(rawPath: string, label: string): string {
  const safe = assertSafeWorkspaceDir(resolve(rawPath), label);
  try {
    return realpathSync(safe);
  } catch {
    return safe;
  }
}

function toStructuredCriteria(criteria: readonly string[], existing?: string | null): StructuredCriterion[] {
  if (existing) {
    const parsed = safeParseJson<unknown>(existing, null);
    if (Array.isArray(parsed)) return parsed as StructuredCriterion[];
  }
  return criteria.map((text, idx) => ({
    id: `crit_${idx + 1}`,
    text,
    origin: 'initial',
    disposition: 'judged',
    status: 'unread',
  }));
}

function rowToContract(r: RawContractRow): WorkContractRecord {
  const parsedCriteria = safeParseJson<unknown>(r.criteria_json, []);
  const criteria = Array.isArray(parsedCriteria)
    ? parsedCriteria.filter((x): x is string => typeof x === 'string')
    : [];
  const structuredCriteria = toStructuredCriteria(criteria, r.criteria_structured_json);
  const parsedExpected = safeParseJson<unknown>(r.expected_artifacts_json, []);
  const expectedArtifacts = Array.isArray(parsedExpected)
    ? parsedExpected.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    goal: r.goal,
    criteria,
    structuredCriteria,
    expectedArtifacts,
    stakes: r.stakes === 'critical' ? 'critical' : 'high',
    locked: r.locked === 1,
    fixRounds: r.fix_rounds ?? 0,
    maxFixRounds: r.max_fix_rounds ?? 3,
    status: r.status as ContractStatus,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function rowToAttempt(a: RawAttemptRow): ContractAttemptRecord {
  return {
    id: a.id,
    contractId: a.contract_id,
    label: a.label,
    driverId: a.driver_id,
    ...(a.model !== null ? { model: a.model } : {}),
    ...(a.session_id !== null ? { sessionId: a.session_id } : {}),
    ...(a.worktree_path !== null ? { worktreePath: a.worktree_path } : {}),
    ...(a.branch_name !== null ? { branchName: a.branch_name } : {}),
    ...(a.verified_head_sha !== null ? { verifiedHeadSha: a.verified_head_sha } : {}),
    summary: a.summary,
    ...(a.answer !== null ? { answer: a.answer } : {}),
    ...(a.diff_stat !== null ? { diffStat: a.diff_stat } : {}),
    ...(a.unified_diff !== null ? { unifiedDiff: a.unified_diff } : {}),
    verificationStatus: (a.verification_status === 'passed' || a.verification_status === 'failed'
      ? a.verification_status
      : 'pending'),
    ...(a.decision_id !== null ? { decisionId: a.decision_id } : {}),
    ...(a.score !== null ? { score: a.score } : {}),
    winner: a.winner === 1,
    createdAt: a.created_at,
  };
}

interface PendingSessionAttemptPatch {
  readonly summary?: string | undefined;
  readonly answer?: string | undefined;
  readonly diffStat?: string | undefined;
  readonly unifiedDiff?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly verificationStatus?: 'pending' | 'passed' | 'failed' | undefined;
}

interface BufferedSessionPatch {
  readonly patch: PendingSessionAttemptPatch;
  readonly bufferedAt: number;
}

interface BufferedPostTurn {
  readonly input: ContractPostTurnInput;
  readonly bufferedAt: number;
}

const PENDING_LAUNCH_BUFFER_TTL_MS = 30_000;
const MAX_PENDING_LAUNCH_BUFFERS = 64;

function isTerminalContractStatus(status: string): boolean {
  return status === 'cancelled' || status === 'completed';
}

function isFixRoundBudgetExhausted(
  status: string,
  fixRounds: number | null | undefined,
  maxFixRounds: number | null | undefined,
): boolean {
  const rounds = fixRounds ?? 0;
  const max = maxFixRounds ?? 3;
  return rounds > max || (rounds >= max && (max > 0 || status === 'failed'));
}

export class ContractEngine {
  private readonly pendingSessionPatches = new Map<string, BufferedSessionPatch>();
  private readonly pendingPostTurns = new Map<string, BufferedPostTurn>();
  private readonly expectedLaunchSessions = new Map<string, number>();
  private activeLaunchCount = 0;
  private readonly inflightPostTurnReplays = new Map<string, Promise<ContractAttemptRecord | null>>();
  private generation = 0;
  private readonly inFlightWinnerPicks = new Set<string>();
  private readonly attemptMutationEpoch = new Map<string, number>();
  private readonly attemptWorkQueues = new Map<string, Promise<unknown>>();
  private readonly worktreeProvisioner?: ContractWorktreeProvisioner | undefined;
  private readonly resolveProjectPath?: ((projectId: string) => string | undefined) | undefined;
  private readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
  private readonly requireOsContainment?: boolean | (() => boolean) | undefined;

  constructor(private readonly db: Database, options?: ContractEngineOptions) {
    this.worktreeProvisioner = options?.worktreeProvisioner;
    this.resolveProjectPath = options?.resolveProjectPath;
    this.getSessionProjectId = options?.getSessionProjectId;
    this.requireOsContainment = options?.requireOsContainment;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_contracts (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        criteria_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_contract_tasks (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        title TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT,
        evidence TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_contract_attempts (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        label TEXT NOT NULL,
        driver_id TEXT NOT NULL,
        model TEXT,
        summary TEXT NOT NULL,
        score REAL,
        winner INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_contract_checks (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        target_id TEXT NOT NULL,
        result TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        decision_ids_json TEXT NOT NULL,
        evidence_digest TEXT,
        receipt_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_contract_amendments (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        instruction TEXT NOT NULL,
        notes_json TEXT NOT NULL,
        before_criteria_json TEXT NOT NULL,
        after_criteria_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_contract_proofs (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL,
        attempt_id TEXT,
        workspace_root TEXT NOT NULL,
        artifacts_json TEXT NOT NULL,
        decision_ids_json TEXT NOT NULL,
        verified INTEGER NOT NULL,
        failure_code TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_contract_checks_ctr ON mod_contract_checks(contract_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_contract_proofs_ctr ON mod_contract_proofs(contract_id, created_at DESC);
    `);
    this.migrateColumns();
  }

  private migrateColumns(): void {
    const cCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_contracts)').all().map((c) => c.name),
    );
    const cMigrations: ReadonlyArray<readonly [string, string]> = [
      ['stakes', "TEXT NOT NULL DEFAULT 'high'"],
      ['locked', 'INTEGER NOT NULL DEFAULT 0'],
      ['fix_rounds', 'INTEGER NOT NULL DEFAULT 0'],
      ['max_fix_rounds', 'INTEGER NOT NULL DEFAULT 3'],
      ['criteria_structured_json', 'TEXT'],
      ['expected_artifacts_json', 'TEXT'],
    ];
    for (const [col, def] of cMigrations) {
      if (!cCols.has(col)) this.db.exec(`ALTER TABLE mod_contracts ADD COLUMN ${col} ${def}`);
    }

    const aCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_contract_attempts)').all().map((c) => c.name),
    );
    const aMigrations: ReadonlyArray<readonly [string, string]> = [
      ['session_id', 'TEXT'],
      ['worktree_path', 'TEXT'],
      ['branch_name', 'TEXT'],
      ['answer', 'TEXT'],
      ['diff_stat', 'TEXT'],
      ['unified_diff', 'TEXT'],
      ['verification_status', "TEXT NOT NULL DEFAULT 'pending'"],
      ['decision_id', 'TEXT'],
      ['verified_head_sha', 'TEXT'],
    ];
    for (const [col, def] of aMigrations) {
      if (!aCols.has(col)) this.db.exec(`ALTER TABLE mod_contract_attempts ADD COLUMN ${col} ${def}`);
    }

    const pCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_contract_proofs)').all().map((c) => c.name),
    );
    if (!pCols.has('verified_head_sha')) {
      this.db.exec('ALTER TABLE mod_contract_proofs ADD COLUMN verified_head_sha TEXT');
    }

    // Deduplicate any legacy duplicate session_id rows before enforcing atomic uniqueness via partial UNIQUE index
    this.db.exec(`
      UPDATE mod_contract_attempts
      SET session_id = NULL
      WHERE session_id IS NOT NULL
        AND rowid NOT IN (
          SELECT MIN(rowid) FROM mod_contract_attempts WHERE session_id IS NOT NULL GROUP BY session_id
        );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_contract_attempts_session_id
        ON mod_contract_attempts(session_id)
        WHERE session_id IS NOT NULL;
    `);
  }

  createContract(input: {
    readonly projectId: string;
    readonly title: string;
    readonly goal: string;
    readonly criteria?: readonly string[] | undefined;
    readonly expectedArtifacts?: readonly string[] | undefined;
    readonly stakes?: ContractStakes | undefined;
    readonly locked?: boolean | undefined;
    readonly maxFixRounds?: number | undefined;
  }): WorkContractRecord {
    const id = `ctr_${randomUUID().slice(0, 10)}`;
    const title = redactLocalText(input.title.trim());
    const goal = redactLocalText(input.goal.trim());
    if (!title || !goal) throw new Error('Contract title and goal are required');
    const criteria = (input.criteria ?? []).map((c) => redactLocalText(c.trim())).filter(Boolean);
    const expectedArtifacts = [...new Set((input.expectedArtifacts ?? []).map((p) => p.trim()).filter(Boolean))];
    const structuredCriteria: StructuredCriterion[] = criteria.map((text, idx) => ({
      id: `crit_${idx + 1}`,
      text,
      origin: 'initial',
      disposition: 'judged',
      status: 'unread',
    }));
    const stakes: ContractStakes = input.stakes === 'critical' ? 'critical' : 'high';
    const locked = input.locked ? 1 : 0;
    const maxFixRounds = Math.max(0, Math.min(10, Math.floor(input.maxFixRounds ?? 3)));
    const now = Date.now();
    this.db.query(`
      INSERT INTO mod_contracts (
        id, project_id, title, goal, criteria_json, criteria_structured_json, expected_artifacts_json,
        stakes, locked, fix_rounds, max_fix_rounds, status, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'draft', ?, ?)
    `).run(
      id,
      input.projectId,
      title,
      goal,
      JSON.stringify(criteria),
      JSON.stringify(structuredCriteria),
      expectedArtifacts.length > 0 ? JSON.stringify(expectedArtifacts) : null,
      stakes,
      locked,
      maxFixRounds,
      now,
      now,
    );
    return this.getContractDetail(id)!.contract;
  }

  listContracts(limit = 100, projectId?: string): WorkContractRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 100)));
    if (projectId !== undefined) {
      return this.db.query<RawContractRow, [string, number]>(
        'SELECT * FROM mod_contracts WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?',
      ).all(projectId, clamped).map(rowToContract);
    }
    return this.db.query<RawContractRow, [number]>(
      'SELECT * FROM mod_contracts ORDER BY updated_at DESC, rowid DESC LIMIT ?',
    ).all(clamped).map(rowToContract);
  }

  getContractDetail(contractId: string): {
    readonly contract: WorkContractRecord;
    readonly tasks: ContractTaskRecord[];
    readonly attempts: ContractAttemptRecord[];
    readonly checks: ContractCheckReceipt[];
    readonly amendments: ContractAmendmentRecord[];
    readonly proofs: ContractProofRecord[];
  } | null {
    const r = this.db.query<RawContractRow, [string]>('SELECT * FROM mod_contracts WHERE id = ?').get(contractId);
    if (!r) return null;
    const tasks = this.db.query<
      { id: string; contract_id: string; title: string; depends_on_json: string; status: string; session_id: string | null; evidence: string | null; updated_at: number },
      [string]
    >('SELECT * FROM mod_contract_tasks WHERE contract_id = ? ORDER BY updated_at ASC, rowid ASC LIMIT 200').all(contractId).map((t) => {
      const depsRaw = safeParseJson<unknown>(t.depends_on_json, []);
      const dependsOn = Array.isArray(depsRaw) ? depsRaw.filter((x): x is string => typeof x === 'string') : [];
      return {
        id: t.id,
        contractId: t.contract_id,
        title: t.title,
        dependsOn,
        status: t.status as ContractTaskStatus,
        ...(t.session_id !== null ? { sessionId: t.session_id } : {}),
        ...(t.evidence !== null ? { evidence: t.evidence } : {}),
        updatedAt: t.updated_at,
      };
    });
    const attempts = this.db.query<RawAttemptRow, [string]>(
      'SELECT * FROM mod_contract_attempts WHERE contract_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 50',
    ).all(contractId).map(rowToAttempt);
    return {
      contract: rowToContract(r),
      tasks,
      attempts,
      checks: this.listChecks(contractId),
      amendments: this.listAmendments(contractId),
      proofs: this.listProofs(contractId),
    };
  }

  updateCriteriaStatuses(contractId: string, status: 'met' | 'unmet'): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<{ status: string; criteria_json: string; criteria_structured_json: string | null }, [string]>(
        'SELECT status, criteria_json, criteria_structured_json FROM mod_contracts WHERE id = ?',
      ).get(contractId);
      if (!row || isTerminalContractStatus(row.status)) return false;
      const parsedCriteria = safeParseJson<unknown>(row.criteria_json, []);
      const criteria = Array.isArray(parsedCriteria)
        ? parsedCriteria.filter((x): x is string => typeof x === 'string')
        : [];
      const structured = toStructuredCriteria(criteria, row.criteria_structured_json);
      const updated: StructuredCriterion[] = structured.map((c) =>
        c.disposition === 'judged' ? { ...c, status } : c,
      );
      return this.db.query("UPDATE mod_contracts SET criteria_structured_json = ?, updated_at = ? WHERE id = ? AND status NOT IN ('cancelled', 'completed')")
        .run(JSON.stringify(updated), Date.now(), contractId).changes > 0;
    }).immediate();
  }

  updateStatus(contractId: string, status: ContractStatus): boolean {
    if (status === 'completed') return false;
    return this.db.transaction(() => {
      const existing = this.db.query<{
        status: string;
        fix_rounds: number | null;
        max_fix_rounds: number | null;
      }, [string]>(
        'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
      ).get(contractId);
      if (!existing) return false;
      if (isTerminalContractStatus(existing.status)) return false;
      if (
        status !== 'cancelled'
        && isFixRoundBudgetExhausted(existing.status, existing.fix_rounds, existing.max_fix_rounds)
      ) {
        return false;
      }
      return this.db.query("UPDATE mod_contracts SET status = ?, updated_at = ? WHERE id = ? AND status NOT IN ('cancelled', 'completed')")
        .run(status, Date.now(), contractId).changes > 0;
    }).immediate();
  }

  /**
   * Owner-driven structured contract amendment:
   * - Refuses changes when contract is `locked`.
   * - Preserves prior `status` on criteria whose text stays verbatim identical.
   * - Stamps added/reworded criteria with `origin: 'owner'` and `status: 'unread'`.
   * - Resets `fix_rounds` to 0 so the agent gets a fresh verification budget under the new criteria.
   */
  amendContract(input: {
    readonly contractId: string;
    readonly instruction: string;
    readonly add?: readonly string[] | undefined;
    readonly dropIds?: readonly string[] | undefined;
    readonly reword?: Readonly<Record<string, string>> | undefined;
    readonly stakes?: ContractStakes | undefined;
  }): ContractAmendmentRecord {
    const dropSet = new Set(input.dropIds ?? []);
    const amendmentId = `amd_${randomUUID().slice(0, 10)}`;
    const safeInstruction = redactLocalText(input.instruction.trim());

    return this.db.transaction(() => {
      const currentRow = this.db.query<RawContractRow, [string]>(
        'SELECT * FROM mod_contracts WHERE id = ?',
      ).get(input.contractId);
      if (!currentRow) throw new Error(`Contract not found: ${input.contractId}`);
      const currentContract = rowToContract(currentRow);
      if (currentContract.status === 'cancelled') {
        throw new Error(`Contract "${input.contractId}" is cancelled and cannot be amended`);
      }
      if (currentContract.status === 'completed') {
        throw new Error(`Contract "${input.contractId}" is already completed and cannot be amended`);
      }
      if (currentContract.locked) {
        throw new Error(`Contract "${input.contractId}" is locked and cannot be amended`);
      }

      const before = currentContract.structuredCriteria;
      const notes: string[] = [];
      const after: StructuredCriterion[] = [];
      let criteriaAddedOrReworded = false;

      for (const crit of before) {
        if (dropSet.has(crit.id)) {
          notes.push(`Dropped ${crit.id}: "${crit.text}"`);
          continue;
        }
        const hasReword = input.reword !== undefined && Object.prototype.hasOwnProperty.call(input.reword, crit.id);
        const reworded = hasReword ? input.reword[crit.id] : undefined;
        if (typeof reworded === 'string') {
          const clean = redactLocalText(reworded.trim());
          if (clean && clean !== crit.text) {
            notes.push(`Reworded ${crit.id}: "${crit.text}" -> "${clean}"`);
            after.push({ ...crit, text: clean, origin: 'owner', status: 'unread' });
            criteriaAddedOrReworded = true;
            continue;
          }
        }
        // Preserved verbatim — keep existing reading status
        after.push(crit);
      }

      let nextIdx = before.reduce((max, c) => {
        const m = /^crit_(\d+)$/.exec(c.id);
        return m ? Math.max(max, Number(m[1])) : max;
      }, 0) + 1;
      const usedIds = new Set(after.map((c) => c.id));
      for (const rawAdd of input.add ?? []) {
        const clean = redactLocalText(rawAdd.trim());
        if (!clean) continue;
        while (usedIds.has(`crit_${nextIdx}`)) nextIdx += 1;
        const cid = `crit_${nextIdx++}`;
        usedIds.add(cid);
        notes.push(`Added ${cid}: "${clean}"`);
        after.push({ id: cid, text: clean, origin: 'owner', disposition: 'judged', status: 'unread' });
        criteriaAddedOrReworded = true;
      }

      const newStakes = input.stakes ?? currentContract.stakes;
      const stakesChanged = newStakes !== currentContract.stakes;
      if (stakesChanged) {
        notes.push(`Updated stakes: ${currentContract.stakes} -> ${newStakes}`);
      }

      const now = Date.now();
      const flatCriteria = after.map((c) => c.text);
      this.db.query(`
        UPDATE mod_contracts
        SET criteria_json = ?, criteria_structured_json = ?, stakes = ?, fix_rounds = 0,
            status = CASE WHEN status = 'failed' THEN 'running' ELSE status END,
            updated_at = ?
        WHERE id = ? AND status NOT IN ('cancelled', 'completed')
      `).run(JSON.stringify(flatCriteria), JSON.stringify(after), newStakes, now, input.contractId);
      if (criteriaAddedOrReworded || stakesChanged) {
        this.db.query(
          "UPDATE mod_contract_attempts SET verification_status = 'pending', verified_head_sha = NULL WHERE contract_id = ? AND verification_status = 'passed'",
        ).run(input.contractId);
        const affectedAttempts = this.db.query<{ id: string }, [string]>(
          'SELECT id FROM mod_contract_attempts WHERE contract_id = ?',
        ).all(input.contractId);
        for (const att of affectedAttempts) {
          this.bumpAttemptEpoch(att.id);
        }
      }
      this.db.query(`
        INSERT INTO mod_contract_amendments (
          id, contract_id, instruction, notes_json, before_criteria_json, after_criteria_json, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        amendmentId,
        input.contractId,
        safeInstruction,
        JSON.stringify(notes),
        JSON.stringify(before),
        JSON.stringify(after),
        now,
      );

      return {
        id: amendmentId,
        contractId: input.contractId,
        instruction: safeInstruction,
        notes,
        beforeCriteria: before,
        afterCriteria: after,
        createdAt: now,
      };
    }).immediate();
  }

  listAmendments(contractId: string, limit = 50): ContractAmendmentRecord[] {
    return this.db.query<
      { id: string; contract_id: string; instruction: string; notes_json: string; before_criteria_json: string; after_criteria_json: string; created_at: number },
      [string, number]
    >('SELECT * FROM mod_contract_amendments WHERE contract_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(contractId, limit).map((r) => {
      const notesRaw = safeParseJson<unknown>(r.notes_json, []);
      const beforeRaw = safeParseJson<unknown>(r.before_criteria_json, []);
      const afterRaw = safeParseJson<unknown>(r.after_criteria_json, []);
      return {
        id: r.id,
        contractId: r.contract_id,
        instruction: r.instruction,
        notes: Array.isArray(notesRaw) ? notesRaw.filter((x): x is string => typeof x === 'string') : [],
        beforeCriteria: Array.isArray(beforeRaw) ? (beforeRaw as StructuredCriterion[]) : [],
        afterCriteria: Array.isArray(afterRaw) ? (afterRaw as StructuredCriterion[]) : [],
        createdAt: r.created_at,
      };
    });
  }

  recordCheck(input: {
    readonly contractId: string;
    readonly scope: ContractCheckReceipt['scope'];
    readonly targetId: string;
    readonly result: 'pass' | 'fail' | 'escalate';
    readonly policy: AcceptancePolicySnapshot;
    readonly decisionIds: readonly string[];
    readonly evidenceDigest?: string | undefined;
    readonly receipt: Record<string, unknown>;
    readonly allowCompletedReceipt?: boolean | undefined;
  }): ContractCheckReceipt {
    const contractRow = this.db.query<{ status: string }, [string]>(
      'SELECT status FROM mod_contracts WHERE id = ?',
    ).get(input.contractId);
    if (!contractRow) {
      throw new Error(`Contract not found: ${input.contractId}`);
    }
    if (contractRow.status === 'cancelled') {
      throw new Error(`Contract "${input.contractId}" is cancelled and cannot record checks`);
    }
    if (contractRow.status === 'completed' && input.allowCompletedReceipt !== true) {
      throw new Error(`Contract "${input.contractId}" is already completed and cannot record checks`);
    }
    const id = `chk_${randomUUID().slice(0, 10)}`;
    const createdAt = Date.now();
    const safeReceipt = redactValue(input.receipt, 'local') as Record<string, unknown>;
    this.db.query(`
      INSERT INTO mod_contract_checks (
        id, contract_id, scope, target_id, result, policy_json, decision_ids_json, evidence_digest, receipt_json, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.contractId,
      input.scope,
      input.targetId,
      input.result,
      JSON.stringify(input.policy),
      JSON.stringify(input.decisionIds),
      input.evidenceDigest ?? null,
      JSON.stringify(safeReceipt),
      createdAt,
    );
    return { ...input, receipt: safeReceipt, id, createdAt };
  }

  listChecks(contractId: string, limit = 50): ContractCheckReceipt[] {
    return this.db.query<
      {
        id: string;
        contract_id: string;
        scope: string;
        target_id: string;
        result: string;
        policy_json: string;
        decision_ids_json: string;
        evidence_digest: string | null;
        receipt_json: string;
        created_at: number;
      },
      [string, number]
    >('SELECT * FROM mod_contract_checks WHERE contract_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(contractId, limit).map((r) => {
      const decisionRaw = safeParseJson<unknown>(r.decision_ids_json, []);
      const receiptRaw = safeParseJson<unknown>(r.receipt_json, {});
      return {
        id: r.id,
        contractId: r.contract_id,
        scope: r.scope as ContractCheckReceipt['scope'],
        targetId: r.target_id,
        result: r.result as ContractCheckReceipt['result'],
        policy: safeParseJson<AcceptancePolicySnapshot>(r.policy_json, createAcceptancePolicySnapshot('high')),
        decisionIds: Array.isArray(decisionRaw) ? decisionRaw.filter((x): x is string => typeof x === 'string') : [],
        ...(r.evidence_digest ? { evidenceDigest: r.evidence_digest } : {}),
        receipt: receiptRaw && typeof receiptRaw === 'object' && !Array.isArray(receiptRaw)
          ? (receiptRaw as Record<string, unknown>)
          : {},
        createdAt: r.created_at,
      };
    });
  }

  listProofs(contractId: string, limit = 50): ContractProofRecord[] {
    const cap = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    return this.db.query<
      {
        id: string;
        contract_id: string;
        attempt_id: string | null;
        workspace_root: string;
        verified_head_sha: string | null;
        artifacts_json: string;
        decision_ids_json: string;
        verified: number;
        failure_code: string | null;
        created_at: number;
      },
      [string, number]
    >('SELECT * FROM mod_contract_proofs WHERE contract_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(contractId, cap).map((r) => {
      const artifactsRaw = safeParseJson<unknown>(r.artifacts_json, []);
      const decisionRaw = safeParseJson<unknown>(r.decision_ids_json, []);
      return {
        id: r.id,
        contractId: r.contract_id,
        ...(r.attempt_id !== null ? { attemptId: r.attempt_id } : {}),
        workspaceRoot: r.workspace_root,
        ...(r.verified_head_sha !== null ? { verifiedHeadSha: r.verified_head_sha } : {}),
        proof: {
          verified: r.verified === 1,
          artifacts: Array.isArray(artifactsRaw) ? (artifactsRaw as WorkspaceArtifactProof['artifacts']) : [],
          ...(r.failure_code !== null ? { failureCode: r.failure_code } : {}),
        },
        decisionIds: Array.isArray(decisionRaw) ? decisionRaw.filter((x): x is string => typeof x === 'string') : [],
        createdAt: r.created_at,
      };
    });
  }

  needsRecheckForPolicy(contractId: string): boolean {
    const detail = this.getContractDetail(contractId);
    if (!detail) return false;
    const latestDeliverable = detail.checks.find((c) => c.scope === 'deliverable');
    return changedFinalAcceptancePolicy(
      latestDeliverable?.policy,
      createAcceptancePolicySnapshot(detail.contract.stakes),
    );
  }

  addTask(input: {
    readonly contractId: string;
    readonly title: string;
    readonly dependsOn?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): ContractTaskRecord {
    const exists = this.db.query<{ id: string; status: string }, [string]>('SELECT id, status FROM mod_contracts WHERE id = ?').get(input.contractId);
    if (!exists) throw new Error(`Contract not found: ${input.contractId}`);
    if (exists.status === 'cancelled') {
      throw new Error(`Contract "${input.contractId}" is cancelled and cannot add tasks`);
    }
    if (exists.status === 'completed') {
      throw new Error(`Contract "${input.contractId}" is already completed and cannot add tasks`);
    }
    const id = `tsk_${randomUUID().slice(0, 10)}`;
    const title = redactLocalText(input.title.trim());
    if (!title) throw new Error('Task title cannot be empty');
    const dependsOn = [...new Set((input.dependsOn ?? []).map((d) => d.trim()).filter(Boolean))];
    const now = Date.now();
    this.db.query(
      'INSERT INTO mod_contract_tasks (id, contract_id, title, depends_on_json, status, session_id, evidence, updated_at) VALUES (?, ?, ?, ?, \'pending\', ?, NULL, ?)',
    ).run(id, input.contractId, title, JSON.stringify(dependsOn), input.sessionId ?? null, now);
    return {
      id,
      contractId: input.contractId,
      title,
      dependsOn,
      status: 'pending',
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      updatedAt: now,
    };
  }

  updateTask(input: { readonly taskId: string; readonly status: ContractTaskStatus; readonly evidence?: string | undefined }): boolean {
    const row = this.db.query<{ contract_id: string; status: string }, [string]>(
      'SELECT t.contract_id, c.status FROM mod_contract_tasks t JOIN mod_contracts c ON c.id = t.contract_id WHERE t.id = ?',
    ).get(input.taskId);
    if (!row || isTerminalContractStatus(row.status)) return false;
    const safeEvidence = input.evidence !== undefined ? redactLocalText(input.evidence) : null;
    return this.db.query('UPDATE mod_contract_tasks SET status = ?, evidence = COALESCE(?, evidence), updated_at = ? WHERE id = ?')
      .run(input.status, safeEvidence, Date.now(), input.taskId).changes > 0;
  }

  addAttempt(input: {
    readonly contractId: string;
    readonly label: string;
    readonly driverId: string;
    readonly model?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly worktreePath?: string | undefined;
    readonly branchName?: string | undefined;
    readonly summary: string;
    readonly answer?: string | undefined;
    readonly diffStat?: string | undefined;
    readonly unifiedDiff?: string | undefined;
    readonly verificationStatus?: 'pending' | 'passed' | 'failed' | undefined;
    readonly score?: number | undefined;
  }): ContractAttemptRecord {
    const id = `att_${randomUUID().slice(0, 10)}`;
    const label = redactLocalText(input.label.trim());
    const summary = redactLocalText(input.summary.trim());
    const answer = input.answer !== undefined ? redactLocalText(input.answer) : null;
    const diffStat = input.diffStat !== undefined ? redactLocalText(input.diffStat) : null;
    const unifiedDiff = input.unifiedDiff !== undefined ? redactLocalText(input.unifiedDiff) : null;
    const verStatus = input.verificationStatus ?? 'pending';
    const createdAt = Date.now();
    const row = this.db.transaction(() => {
      const exists = this.db.query<{ id: string; project_id: string; status: string; expected_artifacts_json: string | null }, [string]>(
        'SELECT id, project_id, status, expected_artifacts_json FROM mod_contracts WHERE id = ?',
      ).get(input.contractId);
      if (!exists) throw new Error(`Contract not found: ${input.contractId}`);
      if (exists.status === 'cancelled') {
        throw new Error(`Contract "${input.contractId}" is cancelled and cannot add attempts`);
      }
      if (exists.status === 'completed') {
        throw new Error(`Contract "${input.contractId}" is already completed and cannot add attempts`);
      }
      const parsedExpected = safeParseJson<unknown>(exists.expected_artifacts_json, []);
      const expectedArtifacts = Array.isArray(parsedExpected)
        ? parsedExpected.filter((x): x is string => typeof x === 'string')
        : [];
      if (
        input.verificationStatus === 'passed'
        && (expectedArtifacts.length > 0 || input.worktreePath !== undefined || input.branchName !== undefined)
      ) {
        throw new Error(
          'Forbidden: cannot self-certify verificationStatus="passed" when contract has expectedArtifacts or a worktree; run contracts.verifyAttempt or verifyExecutionProof instead',
        );
      }
      if (input.sessionId) {
        if (this.getSessionProjectId) {
          const sessionProjectId = this.getSessionProjectId(input.sessionId)?.trim();
          if (!sessionProjectId || sessionProjectId !== exists.project_id) {
            throw new Error(
              `Forbidden: session "${redactLocalText(input.sessionId)}" does not belong to contract project "${exists.project_id}"`,
            );
          }
        }
        const existingOwner = this.db.query<{ id: string }, [string]>(
          'SELECT id FROM mod_contract_attempts WHERE session_id = ?',
        ).get(input.sessionId);
        if (existingOwner) {
          throw new Error(`Forbidden: session "${redactLocalText(input.sessionId)}" is already bound to attempt "${existingOwner.id}"`);
        }
      }
      this.db.query(`
        INSERT INTO mod_contract_attempts (
          id, contract_id, label, driver_id, model, session_id, worktree_path, branch_name,
          summary, answer, diff_stat, unified_diff, verification_status, score, winner, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(
        id,
        input.contractId,
        label,
        input.driverId,
        input.model ?? null,
        input.sessionId ?? null,
        input.worktreePath ?? null,
        input.branchName ?? null,
        summary,
        answer,
        diffStat,
        unifiedDiff,
        verStatus,
        input.score ?? null,
        createdAt,
      );
      return this.db.query<RawAttemptRow, [string]>('SELECT * FROM mod_contract_attempts WHERE id = ?').get(id)!;
    }).immediate();
    return rowToAttempt(row);
  }

  private pruneExpiredLaunchBuffers(now = Date.now()): void {
    const cutoff = now - PENDING_LAUNCH_BUFFER_TTL_MS;
    for (const [sid, registeredAt] of this.expectedLaunchSessions) {
      if (registeredAt < cutoff) this.expectedLaunchSessions.delete(sid);
    }
    for (const [sid, entry] of this.pendingPostTurns) {
      if (entry.bufferedAt < cutoff) this.pendingPostTurns.delete(sid);
    }
    for (const [sid, entry] of this.pendingSessionPatches) {
      if (entry.bufferedAt < cutoff) this.pendingSessionPatches.delete(sid);
    }
  }

  /**
   * Pre-register a sessionId created specifically for a contract attempt so early post-turn
   * completions arriving before `bindAttemptSession` can be safely buffered with a short TTL.
   */
  registerExpectedContractSession(sessionId: string): void {
    const trimmed = sessionId.trim();
    if (!trimmed) return;
    const now = Date.now();
    this.pruneExpiredLaunchBuffers(now);
    this.expectedLaunchSessions.delete(trimmed);
    this.expectedLaunchSessions.set(trimmed, now);
    while (this.expectedLaunchSessions.size > MAX_PENDING_LAUNCH_BUFFERS) {
      const oldest = this.expectedLaunchSessions.keys().next().value;
      if (oldest === undefined) break;
      this.expectedLaunchSessions.delete(oldest);
    }
  }

  /**
   * Mark an in-flight `contracts.run` launch window. When all active launches finish,
   * any unclaimed transient buffers for non-expected sessions are purged immediately.
   */
  beginContractLaunch(): () => void {
    this.activeLaunchCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeLaunchCount = Math.max(0, this.activeLaunchCount - 1);
      if (this.activeLaunchCount === 0) {
        this.pruneExpiredLaunchBuffers();
        for (const sid of [...this.pendingPostTurns.keys()]) {
          if (!this.expectedLaunchSessions.has(sid)) {
            this.pendingPostTurns.delete(sid);
          }
        }
        for (const sid of [...this.pendingSessionPatches.keys()]) {
          if (!this.expectedLaunchSessions.has(sid)) {
            this.pendingSessionPatches.delete(sid);
          }
        }
      }
    };
  }

  private isExpectedLaunchSession(sessionId: string, now = Date.now()): boolean {
    this.pruneExpiredLaunchBuffers(now);
    return this.expectedLaunchSessions.has(sessionId) || this.activeLaunchCount > 0;
  }

  private sanitizePostTurnForBuffer(input: ContractPostTurnInput): ContractPostTurnInput {
    return {
      sessionId: input.sessionId,
      status: input.status,
      content: redactLocalText(input.content),
      ...(input.projectPath !== undefined ? { projectPath: redactLocalText(input.projectPath) } : {}),
      ...(input.touchedPaths !== undefined ? { touchedPaths: input.touchedPaths.map((p) => redactLocalText(p)) } : {}),
      ...(input.expectedDigests !== undefined ? { expectedDigests: input.expectedDigests } : {}),
    };
  }

  private sanitizeSessionPatch(patch: PendingSessionAttemptPatch): PendingSessionAttemptPatch {
    return {
      ...(patch.summary !== undefined ? { summary: redactLocalText(patch.summary) } : {}),
      ...(patch.answer !== undefined ? { answer: redactLocalText(patch.answer) } : {}),
      ...(patch.diffStat !== undefined ? { diffStat: redactLocalText(patch.diffStat) } : {}),
      ...(patch.unifiedDiff !== undefined ? { unifiedDiff: redactLocalText(patch.unifiedDiff) } : {}),
      ...(patch.worktreePath !== undefined ? { worktreePath: patch.worktreePath } : {}),
      ...(patch.branchName !== undefined ? { branchName: patch.branchName } : {}),
      ...(patch.verificationStatus !== undefined ? { verificationStatus: patch.verificationStatus } : {}),
    };
  }

  private triggerBufferedPostTurnReplay(sessionId: string): boolean {
    this.pruneExpiredLaunchBuffers();
    const bufferedEntry = this.pendingPostTurns.get(sessionId);
    if (!bufferedEntry) return false;
    this.pendingPostTurns.delete(sessionId);
    const replay = this.onPostTurn(bufferedEntry.input);
    const tracked = replay.finally(() => {
      if (this.inflightPostTurnReplays.get(sessionId) === tracked) {
        this.inflightPostTurnReplays.delete(sessionId);
      }
    });
    void tracked.catch(() => {});
    this.inflightPostTurnReplays.set(sessionId, tracked);
    return true;
  }

  /**
   * Await completion of any buffered early `onPostTurn` replay (including `diffWorktree` and
   * `verifyWorkspaceArtifacts`) triggered when `sessionId` was bound to an attempt.
   */
  async flushPendingPostTurn(sessionId: string): Promise<ContractAttemptRecord | null> {
    const inflight = this.inflightPostTurnReplays.get(sessionId);
    if (inflight) {
      return inflight;
    }
    this.pruneExpiredLaunchBuffers();
    const bufferedEntry = this.pendingPostTurns.get(sessionId);
    if (bufferedEntry) {
      this.pendingPostTurns.delete(sessionId);
      return this.onPostTurn(bufferedEntry.input);
    }
    return this.getAttemptBySession(sessionId);
  }

  getAttempt(attemptId: string): ContractAttemptRecord | null {
    const row = this.db.query<RawAttemptRow, [string]>(
      'SELECT * FROM mod_contract_attempts WHERE id = ?',
    ).get(attemptId);
    return row ? rowToAttempt(row) : null;
  }

  getAttemptBySession(sessionId: string): ContractAttemptRecord | null {
    const row = this.db.query<RawAttemptRow, [string]>(
      'SELECT * FROM mod_contract_attempts WHERE session_id = ?',
    ).get(sessionId);
    return row ? rowToAttempt(row) : null;
  }

  bindAttemptSession(attemptId: string, sessionId: string, summary?: string): ContractAttemptRecord | undefined {
    const bound = this.db.transaction(() => {
      const existing = this.db.query<{ id: string; project_id: string; status: string }, [string]>(
        'SELECT a.id, c.project_id, c.status FROM mod_contract_attempts a JOIN mod_contracts c ON c.id = a.contract_id WHERE a.id = ?',
      ).get(attemptId);
      if (!existing || isTerminalContractStatus(existing.status)) return false;
      if (this.getSessionProjectId) {
        const sessionProjectId = this.getSessionProjectId(sessionId)?.trim();
        if (!sessionProjectId || sessionProjectId !== existing.project_id) {
          throw new Error(
            `Forbidden: session "${redactLocalText(sessionId)}" does not belong to contract project "${existing.project_id}"`,
          );
        }
      }
      const conflictingOwner = this.db.query<{ id: string }, [string, string]>(
        'SELECT id FROM mod_contract_attempts WHERE session_id = ? AND id != ?',
      ).get(sessionId, attemptId);
      if (conflictingOwner) {
        throw new Error(`Forbidden: session "${redactLocalText(sessionId)}" is already bound to attempt "${conflictingOwner.id}"`);
      }
      this.db.query(
        'UPDATE mod_contract_attempts SET session_id = ?, summary = COALESCE(?, summary) WHERE id = ?',
      ).run(sessionId, summary !== undefined ? redactLocalText(summary) : null, attemptId);
      return true;
    }).immediate();
    if (!bound) return undefined;
    this.expectedLaunchSessions.delete(sessionId);
    this.pruneExpiredLaunchBuffers();
    const buffered = this.pendingSessionPatches.get(sessionId);
    if (buffered) {
      this.pendingSessionPatches.delete(sessionId);
      this.updateAttemptBySession(sessionId, buffered.patch);
    }
    this.triggerBufferedPostTurnReplay(sessionId);
    const row = this.db.query<RawAttemptRow, [string]>('SELECT * FROM mod_contract_attempts WHERE id = ?').get(attemptId);
    return row ? rowToAttempt(row) : undefined;
  }

  updateAttempt(attemptId: string, patch: PendingSessionAttemptPatch): boolean {
    const existing = this.db.query<{ id: string; status: string }, [string]>(
      'SELECT a.id, c.status FROM mod_contract_attempts a JOIN mod_contracts c ON c.id = a.contract_id WHERE a.id = ?',
    ).get(attemptId);
    if (!existing || isTerminalContractStatus(existing.status)) return false;
    const clearHeadSha = patch.verificationStatus === 'pending' || patch.verificationStatus === 'failed' ? 1 : 0;
    return this.db.query(`
      UPDATE mod_contract_attempts
      SET summary = COALESCE(?, summary),
          answer = COALESCE(?, answer),
          diff_stat = COALESCE(?, diff_stat),
          unified_diff = COALESCE(?, unified_diff),
          worktree_path = COALESCE(?, worktree_path),
          branch_name = COALESCE(?, branch_name),
          verification_status = COALESCE(?, verification_status),
          verified_head_sha = CASE WHEN ? = 1 THEN NULL ELSE verified_head_sha END
      WHERE id = ?
    `).run(
      patch.summary !== undefined ? redactLocalText(patch.summary) : null,
      patch.answer !== undefined ? redactLocalText(patch.answer) : null,
      patch.diffStat !== undefined ? redactLocalText(patch.diffStat) : null,
      patch.unifiedDiff !== undefined ? redactLocalText(patch.unifiedDiff) : null,
      patch.worktreePath ?? null,
      patch.branchName ?? null,
      patch.verificationStatus ?? null,
      clearHeadSha,
      attemptId,
    ).changes > 0;
  }

  updateAttemptBySession(sessionId: string, patch: PendingSessionAttemptPatch): boolean {
    const existing = this.db.query<{ id: string; status: string }, [string]>(
      'SELECT a.id, c.status FROM mod_contract_attempts a JOIN mod_contracts c ON c.id = a.contract_id WHERE a.session_id = ?',
    ).get(sessionId);
    if (!existing) {
      // Only buffer early post-turn completions for explicitly expected or active contract launches
      const now = Date.now();
      if (!this.isExpectedLaunchSession(sessionId, now)) {
        return false;
      }
      const prev = this.pendingSessionPatches.get(sessionId)?.patch;
      const safePatch = this.sanitizeSessionPatch(patch);
      this.pendingSessionPatches.delete(sessionId);
      this.pendingSessionPatches.set(sessionId, {
        bufferedAt: now,
        patch: {
          ...(prev?.summary !== undefined ? { summary: prev.summary } : {}),
          ...(prev?.answer !== undefined ? { answer: prev.answer } : {}),
          ...(prev?.diffStat !== undefined ? { diffStat: prev.diffStat } : {}),
          ...(prev?.unifiedDiff !== undefined ? { unifiedDiff: prev.unifiedDiff } : {}),
          ...(prev?.worktreePath !== undefined ? { worktreePath: prev.worktreePath } : {}),
          ...(prev?.branchName !== undefined ? { branchName: prev.branchName } : {}),
          ...(prev?.verificationStatus !== undefined ? { verificationStatus: prev.verificationStatus } : {}),
          ...(safePatch.summary !== undefined ? { summary: safePatch.summary } : {}),
          ...(safePatch.answer !== undefined ? { answer: safePatch.answer } : {}),
          ...(safePatch.diffStat !== undefined ? { diffStat: safePatch.diffStat } : {}),
          ...(safePatch.unifiedDiff !== undefined ? { unifiedDiff: safePatch.unifiedDiff } : {}),
          ...(safePatch.worktreePath !== undefined ? { worktreePath: safePatch.worktreePath } : {}),
          ...(safePatch.branchName !== undefined ? { branchName: safePatch.branchName } : {}),
          ...(safePatch.verificationStatus !== undefined ? { verificationStatus: safePatch.verificationStatus } : {}),
        },
      });
      while (this.pendingSessionPatches.size > MAX_PENDING_LAUNCH_BUFFERS) {
        const oldest = this.pendingSessionPatches.keys().next().value;
        if (oldest === undefined) break;
        this.pendingSessionPatches.delete(oldest);
      }
      return false;
    }
    if (isTerminalContractStatus(existing.status)) return false;
    const clearHeadSha = patch.verificationStatus === 'pending' || patch.verificationStatus === 'failed' ? 1 : 0;
    this.db.query(`
      UPDATE mod_contract_attempts
      SET summary = COALESCE(?, summary),
          answer = COALESCE(?, answer),
          diff_stat = COALESCE(?, diff_stat),
          unified_diff = COALESCE(?, unified_diff),
          worktree_path = COALESCE(?, worktree_path),
          branch_name = COALESCE(?, branch_name),
          verification_status = COALESCE(?, verification_status),
          verified_head_sha = CASE WHEN ? = 1 THEN NULL ELSE verified_head_sha END
      WHERE id = ?
    `).run(
      patch.summary !== undefined ? redactLocalText(patch.summary) : null,
      patch.answer !== undefined ? redactLocalText(patch.answer) : null,
      patch.diffStat !== undefined ? redactLocalText(patch.diffStat) : null,
      patch.unifiedDiff !== undefined ? redactLocalText(patch.unifiedDiff) : null,
      patch.worktreePath ?? null,
      patch.branchName ?? null,
      patch.verificationStatus ?? null,
      clearHeadSha,
      existing.id,
    );
    return true;
  }

  private isOsContainmentRequired(): boolean {
    return resolveRequireOsContainment(this.requireOsContainment);
  }

  getAttemptEpoch(attemptId: string): number {
    return this.attemptMutationEpoch.get(attemptId) ?? 0;
  }

  private bumpAttemptEpoch(attemptId: string): number {
    const next = (this.attemptMutationEpoch.get(attemptId) ?? 0) + 1;
    this.attemptMutationEpoch.set(attemptId, next);
    return next;
  }

  captureContractVerificationSnapshot(contractId: string): ContractVerificationSnapshot | null {
    const row = this.db.query<{
      criteria_json: string;
      stakes: string | null;
      amendment_count: number;
    }, [string]>(
      `SELECT criteria_json, stakes,
              (SELECT COUNT(*) FROM mod_contract_amendments WHERE contract_id = mod_contracts.id) AS amendment_count
       FROM mod_contracts WHERE id = ?`,
    ).get(contractId);
    if (!row) return null;
    return {
      criteriaJson: row.criteria_json,
      stakes: row.stakes === 'critical' ? 'critical' : 'high',
      amendmentCount: row.amendment_count,
    };
  }

  private matchesContractVerificationSnapshot(
    contractId: string,
    snapshot: ContractVerificationSnapshot,
  ): boolean {
    const current = this.captureContractVerificationSnapshot(contractId);
    if (!current) return false;
    return (
      current.criteriaJson === snapshot.criteriaJson
      && current.stakes === snapshot.stakes
      && current.amendmentCount === snapshot.amendmentCount
    );
  }

  private assertContractVerificationSnapshotUnchanged(
    contractId: string,
    snapshot: ContractVerificationSnapshot | undefined,
  ): void {
    if (!snapshot) return;
    if (!this.matchesContractVerificationSnapshot(contractId, snapshot)) {
      throw new StaleVerificationError(
        `Contract "${contractId}" was amended while verification was in flight; re-run verification against current criteria`,
      );
    }
  }

  private enqueueAttemptWork<T>(attemptId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.attemptWorkQueues.get(attemptId);
    const run = prev
      ? prev.catch(() => {}).then(fn)
      : fn();
    const settled = run.then(
      () => {},
      () => {},
    );
    const cleanup = settled.finally(() => {
      if (this.attemptWorkQueues.get(attemptId) === cleanup) {
        this.attemptWorkQueues.delete(attemptId);
      }
    });
    this.attemptWorkQueues.set(attemptId, cleanup);
    return run;
  }

  private failAttemptAndConsumeFixRound(
    contractId: string,
    attemptId: string,
    patch?: {
      readonly summary?: string | undefined;
      readonly answer?: string | undefined;
      readonly diffStat?: string | undefined;
      readonly unifiedDiff?: string | undefined;
    },
    guards?: {
      readonly expectedContractSnapshot?: ContractVerificationSnapshot | undefined;
      readonly expectedAttemptEpoch?: number | undefined;
    },
  ): ContractAttemptRecord | null {
    const now = Date.now();
    const updated = this.db.transaction(() => {
      if (guards?.expectedAttemptEpoch !== undefined && this.getAttemptEpoch(attemptId) !== guards.expectedAttemptEpoch) {
        return false;
      }
      if (guards?.expectedContractSnapshot && !this.matchesContractVerificationSnapshot(contractId, guards.expectedContractSnapshot)) {
        return false;
      }
      const current = this.db.query<{
        status: string;
        fix_rounds: number | null;
        max_fix_rounds: number | null;
      }, [string]>(
        'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
      ).get(contractId);
      if (!current || isTerminalContractStatus(current.status)) return false;
      const maxFixRounds = current.max_fix_rounds ?? 3;
      let fixRounds = current.fix_rounds ?? 0;
      if (isFixRoundBudgetExhausted(current.status, fixRounds, maxFixRounds)) return false;
      fixRounds += 1;
      if (fixRounds >= maxFixRounds) {
        this.db.query("UPDATE mod_contracts SET fix_rounds = ?, status = 'failed', updated_at = ? WHERE id = ?")
          .run(fixRounds, now, contractId);
      } else {
        this.db.query('UPDATE mod_contracts SET fix_rounds = ?, updated_at = ? WHERE id = ?')
          .run(fixRounds, now, contractId);
      }
      this.db.query(`
        UPDATE mod_contract_attempts
        SET summary = COALESCE(?, summary),
            answer = COALESCE(?, answer),
            diff_stat = COALESCE(?, diff_stat),
            unified_diff = COALESCE(?, unified_diff),
            verification_status = 'failed',
            verified_head_sha = NULL
        WHERE id = ? AND contract_id = ?
      `).run(
        patch?.summary !== undefined ? redactLocalText(patch.summary) : null,
        patch?.answer !== undefined ? redactLocalText(patch.answer) : null,
        patch?.diffStat !== undefined ? redactLocalText(patch.diffStat) : null,
        patch?.unifiedDiff !== undefined ? redactLocalText(patch.unifiedDiff) : null,
        attemptId,
        contractId,
      );
      this.bumpAttemptEpoch(attemptId);
      return true;
    }).immediate();
    return updated ? this.getAttempt(attemptId) : null;
  }

  /**
   * Resolve the authoritative project root for `projectId` from `resolveProjectPath`.
   * Never allows caller-supplied `suppliedProjectPath` to override or escape the registered project root.
   */
  resolveAuthoritativeProjectPath(projectId: string, suppliedProjectPath?: string): string | undefined {
    if (!this.resolveProjectPath) {
      if (suppliedProjectPath !== undefined) {
        throw new Error('Forbidden: caller-supplied projectPath is not allowed without a registered project resolver');
      }
      return undefined;
    }
    const authoritative = this.resolveProjectPath(projectId);
    if (!authoritative) {
      if (suppliedProjectPath !== undefined) {
        throw new Error(`Forbidden: project "${projectId}" is not registered and caller-supplied projectPath is rejected`);
      }
      return undefined;
    }
    const safeAuthoritative = canonicalizeExistingDir(authoritative, 'Contract registered project root');
    if (suppliedProjectPath !== undefined) {
      let safeSupplied: string;
      try {
        safeSupplied = canonicalizeExistingDir(suppliedProjectPath, 'Supplied projectPath');
      } catch (err) {
        throw new Error(`Forbidden: invalid projectPath: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (safeSupplied !== safeAuthoritative) {
        throw new Error(`Forbidden: supplied projectPath must match registered project root for "${projectId}"`);
      }
    }
    return safeAuthoritative;
  }

  /**
   * Resolve the authoritative workspace root for verification/proofs:
   * - Bound attempt `worktreePath` takes precedence when present.
   * - Otherwise the contract's registered project path (`resolveProjectPath(contract.projectId)`).
   * - Rejects any caller-supplied `suppliedWorkspaceRoot` that does not canonicalize equal to that root.
   */
  resolveAuthoritativeWorkspaceRoot(
    projectId: string,
    attempt: ContractAttemptRecord | null | undefined,
    suppliedWorkspaceRoot?: string,
  ): string {
    if (attempt?.worktreePath) {
      const safeWorktree = canonicalizeExistingDir(attempt.worktreePath, 'Contract attempt worktree');
      if (suppliedWorkspaceRoot !== undefined) {
        let safeSupplied: string;
        try {
          safeSupplied = canonicalizeExistingDir(suppliedWorkspaceRoot, 'Supplied workspaceRoot');
        } catch (err) {
          throw new Error(`Forbidden: invalid workspaceRoot: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (safeSupplied !== safeWorktree) {
          throw new Error(`Forbidden: workspaceRoot must match attempt "${attempt.id}" bound worktree`);
        }
      }
      return safeWorktree;
    }
    if (this.resolveProjectPath) {
      const registered = this.resolveProjectPath(projectId);
      if (!registered) {
        throw new Error(`Forbidden: project "${projectId}" is not registered; cannot resolve contract workspaceRoot`);
      }
      const safeRegistered = canonicalizeExistingDir(registered, 'Contract registered project workspace');
      if (suppliedWorkspaceRoot !== undefined) {
        let safeSupplied: string;
        try {
          safeSupplied = canonicalizeExistingDir(suppliedWorkspaceRoot, 'Supplied workspaceRoot');
        } catch (err) {
          throw new Error(`Forbidden: invalid workspaceRoot: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (safeSupplied !== safeRegistered) {
          throw new Error(`Forbidden: workspaceRoot must match registered project workspace for "${projectId}"`);
        }
      }
      return safeRegistered;
    }
    if (!suppliedWorkspaceRoot) {
      throw new Error(`Workspace root is required to verify artifacts for project "${projectId}"`);
    }
    return suppliedWorkspaceRoot;
  }

  /**
   * Unified worktree & committed-branch-tip verifier shared by `contracts.verifyAttempt`,
   * `contracts.verifyExecutionProof`, `onPostTurn`, and `pickWinnerWithMerge`.
   * Enforces metadata completeness, safe branch names, managed worktree ownership, clean
   * working tree (zero uncommitted/untracked changes), and committed HEAD SHA extraction.
   */
  async verifyManagedWorktreeState(input: {
    readonly projectId: string;
    readonly attempt: ContractAttemptRecord;
    readonly projectPath?: string | undefined;
    readonly provisioner?: ContractWorktreeProvisioner | undefined;
    readonly requireProvisioner?: boolean | undefined;
  }): Promise<
    | { readonly ok: true; readonly safeWorktreePath: string; readonly headSha?: string | undefined }
    | { readonly ok: false; readonly reason: string }
  > {
    const { attempt } = input;
    if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
      return {
        ok: false,
        reason: `attempt "${attempt.id}" has incomplete or invalid worktree/branch metadata`,
      };
    }
    let safeWorktreePath: string;
    try {
      safeWorktreePath = canonicalizeExistingDir(attempt.worktreePath, 'Contract attempt worktree');
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    const effectiveProvisioner = input.provisioner ?? this.worktreeProvisioner;
    if (input.requireProvisioner && !effectiveProvisioner) {
      return {
        ok: false,
        reason: 'worktree provisioner unavailable',
      };
    }
    let resolvedHeadSha: string | undefined;
    if (effectiveProvisioner?.verifyWorktree) {
      let projectPath: string | undefined;
      try {
        projectPath = this.resolveAuthoritativeProjectPath(input.projectId, input.projectPath);
      } catch (err) {
        return {
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      if (!projectPath) {
        return {
          ok: false,
          reason: 'cannot verify managed worktree without a registered project path',
        };
      }
      let verified: ContractWorktreeVerification;
      try {
        verified = await effectiveProvisioner.verifyWorktree({
          projectPath,
          worktreePath: safeWorktreePath,
          branchName: attempt.branchName,
        });
      } catch (err) {
        return {
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      if (!verified.valid || verified.branch !== attempt.branchName) {
        return {
          ok: false,
          reason: verified.reason ?? (
            verified.branch && verified.branch !== attempt.branchName
              ? `branch mismatch (expected ${attempt.branchName}, got ${verified.branch})`
              : 'worktree invalid'
          ),
        };
      }
      if (verified.clean === false) {
        return {
          ok: false,
          reason: verified.reason ?? 'Worktree has uncommitted or untracked changes; commit all changes before verification or merge',
        };
      }
      if (verified.headSha !== undefined) {
        if (!isValidGitCommitSha(verified.headSha)) {
          return {
            ok: false,
            reason: 'Worktree verification returned invalid HEAD commit SHA',
          };
        }
        resolvedHeadSha = verified.headSha.trim();
      }
    }

    const gitState = await inspectGitWorktreeState(safeWorktreePath, this.isOsContainmentRequired());
    if (!gitState.isGitRepo) {
      return {
        ok: false,
        reason: gitState.reason ?? 'Worktree is not a valid git repository (.git missing)',
      };
    }
    if (!gitState.clean) {
      return {
        ok: false,
        reason: gitState.reason ?? 'Worktree has uncommitted or untracked changes',
      };
    }
    if (!gitState.headSha) {
      return {
        ok: false,
        reason: gitState.reason ?? 'Missing committed HEAD SHA in worktree',
      };
    }
    if (!gitState.branch) {
      return {
        ok: false,
        reason: `Worktree HEAD is detached (expected branch ${attempt.branchName})`,
      };
    }
    if (gitState.branch !== attempt.branchName) {
      return {
        ok: false,
        reason: `Worktree branch mismatch (expected ${attempt.branchName}, got ${gitState.branch})`,
      };
    }
    if (resolvedHeadSha && resolvedHeadSha !== gitState.headSha) {
      return {
        ok: false,
        reason: `Worktree HEAD SHA mismatch (provisioner reported ${resolvedHeadSha}, git HEAD is ${gitState.headSha})`,
      };
    }
    resolvedHeadSha = gitState.headSha;

    return {
      ok: true,
      safeWorktreePath,
      headSha: resolvedHeadSha,
    };
  }

  /**
   * Verify a worktree-backed attempt's artifacts directly from committed git blobs at `HEAD`,
   * enforcing clean worktree + branch + skip-worktree/assume-unchanged checks both before and
   * after blob hashing so attested digests strictly match the tree merged by `pickWinnerWithMerge`.
   */
  async verifyWorktreeAttemptArtifacts(input: {
    readonly projectId: string;
    readonly attempt: ContractAttemptRecord;
    readonly pathsToVerify: readonly string[];
    readonly expectedDigests?: Readonly<Record<string, string>> | undefined;
    readonly projectPath?: string | undefined;
    readonly provisioner?: ContractWorktreeProvisioner | undefined;
    readonly requireProvisioner?: boolean | undefined;
  }): Promise<
    | {
        readonly ok: true;
        readonly safeWorktreePath: string;
        readonly headSha: string;
        readonly proof: WorkspaceArtifactProof;
      }
    | { readonly ok: false; readonly reason: string }
  > {
    const wtCheck = await this.verifyManagedWorktreeState({
      projectId: input.projectId,
      attempt: input.attempt,
      projectPath: input.projectPath,
      provisioner: input.provisioner,
      requireProvisioner: input.requireProvisioner ?? true,
    });
    if (!wtCheck.ok) {
      return wtCheck;
    }
    if (!wtCheck.headSha) {
      return { ok: false, reason: 'Missing committed HEAD SHA in worktree' };
    }
    const requireContainment = this.isOsContainmentRequired();
    const proof = await verifyGitHeadArtifacts(
      wtCheck.safeWorktreePath,
      wtCheck.headSha,
      input.pathsToVerify,
      input.expectedDigests,
      requireContainment,
    );
    const postState = await inspectGitWorktreeState(wtCheck.safeWorktreePath, requireContainment);
    if (
      !postState.isGitRepo
      || !postState.clean
      || postState.headSha !== wtCheck.headSha
      || postState.branch !== input.attempt.branchName
    ) {
      return {
        ok: false,
        reason: postState.reason ?? 'Worktree state changed during artifact verification (TOCTOU)',
      };
    }
    return {
      ok: true,
      safeWorktreePath: wtCheck.safeWorktreePath,
      headSha: wtCheck.headSha,
      proof,
    };
  }

  /**
   * Verify a Best-of-N attempt and transition its `verificationStatus` from `'pending'` to `'passed' | 'failed'`.
   * Runs `verifyWorkspaceArtifacts` when artifact paths are specified (or configured on the contract),
   * or honors explicit status/evidence verification.
   */
  verifyAttempt(attemptId: string, opts?: VerifyAttemptOptions): VerifyAttemptResult {
    const attempt = this.getAttempt(attemptId);
    if (!attempt) throw new Error(`Contract attempt not found: ${attemptId}`);
    const detail = this.getContractDetail(attempt.contractId);
    if (!detail) throw new Error(`Contract not found: ${attempt.contractId}`);
    if (detail.contract.status === 'cancelled') {
      throw new Error(`Contract "${attempt.contractId}" is cancelled and cannot verify attempts`);
    }
    if (detail.contract.status === 'completed') {
      throw new Error(`Contract "${attempt.contractId}" is already completed and cannot verify attempts`);
    }
    if (isFixRoundBudgetExhausted(detail.contract.status, detail.contract.fixRounds, detail.contract.maxFixRounds)) {
      throw new Error(
        `Contract "${attempt.contractId}" has exhausted its fix-round budget (${detail.contract.fixRounds}/${detail.contract.maxFixRounds})`,
      );
    }

    const explicitFailed = opts?.status === 'failed';
    const explicitPaths = opts?.touchedPaths && opts.touchedPaths.length > 0 ? opts.touchedPaths : undefined;
    const contractPaths = detail.contract.expectedArtifacts.length > 0 ? detail.contract.expectedArtifacts : undefined;
    const digestKeys = opts?.expectedDigests ? Object.keys(opts.expectedDigests) : [];
    if ((opts?.touchedPaths?.length ?? 0) > MAX_PROOF_PATHS || digestKeys.length > MAX_PROOF_PATHS) {
      throw new Error(`Artifact verification input exceeds maximum allowed count (${MAX_PROOF_PATHS})`);
    }
    const hasExplicitArtifactInputs = Boolean(explicitPaths || digestKeys.length > 0);
    // Explicit status: 'failed' must NEVER run unverified working-tree artifact checks or
    // persist a `verified = 1` proof record; validate combined path count and skip disk proof.
    if (explicitFailed && hasExplicitArtifactInputs) {
      const combinedCount = new Set([...(contractPaths ?? []), ...(explicitPaths ?? []), ...digestKeys]).size;
      if (combinedCount > MAX_PROOF_PATHS) {
        throw new Error(`Combined artifact verification paths exceed maximum allowed count (${MAX_PROOF_PATHS})`);
      }
    }
    const pathsToVerify = explicitFailed
      ? undefined
      : (contractPaths || hasExplicitArtifactInputs
          ? [...new Set([...(contractPaths ?? []), ...(explicitPaths ?? []), ...digestKeys])]
          : undefined);
    if (pathsToVerify && pathsToVerify.length > MAX_PROOF_PATHS) {
      throw new Error(`Combined artifact verification paths exceed maximum allowed count (${MAX_PROOF_PATHS})`);
    }

    const hasWorktreeMeta = attempt.worktreePath !== undefined || attempt.branchName !== undefined;
    if (hasWorktreeMeta && !explicitFailed) {
      if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
        throw new Error(
          `Forbidden: attempt "${attempt.id}" has incomplete or invalid worktree/branch metadata and cannot be certified as "passed"`,
        );
      }
      if (!pathsToVerify || pathsToVerify.length === 0) {
        throw new Error(
          `Forbidden: cannot certify worktree-backed attempt "${attempt.id}" as "passed" without verified artifact paths (expectedArtifacts, touchedPaths, or expectedDigests)`,
        );
      }
      if (!isValidGitCommitSha(opts?.verifiedHeadSha) || !opts?.precomputedProof) {
        throw new Error(
          `Forbidden: worktree-backed attempt "${attempt.id}" must be verified against committed HEAD blobs via contracts.verifyAttempt / verifyWorktreeAttemptArtifacts`,
        );
      }
    }

    const decisionIds = [...new Set((opts?.decisionIds ?? []).filter(Boolean))];
    let unknownDecisionId: string | undefined;
    if (opts?.hasDecisionId) {
      for (const did of decisionIds) {
        if (!opts.hasDecisionId(did)) {
          unknownDecisionId = did;
          break;
        }
      }
    }

    const evidenceSummary = opts?.evidence !== undefined && opts.evidence.trim().length > 0
      ? redactLocalText(opts.evidence.trim())
      : undefined;

    if (opts?.workspaceRoot !== undefined && (!pathsToVerify || pathsToVerify.length === 0)) {
      this.resolveAuthoritativeWorkspaceRoot(detail.contract.projectId, attempt, opts.workspaceRoot);
    }

    if (pathsToVerify && pathsToVerify.length > 0) {
      const workspaceRoot = this.resolveAuthoritativeWorkspaceRoot(
        detail.contract.projectId,
        attempt,
        opts?.workspaceRoot,
      );
      let proof = opts?.precomputedProof ?? verifyWorkspaceArtifacts(workspaceRoot, pathsToVerify, opts?.expectedDigests);
      if (proof.verified && unknownDecisionId !== undefined) {
        proof = {
          verified: false,
          artifacts: proof.artifacts,
          failureCode: 'unknown-decision-id',
          reason: `Referenced judgment decisionId not found in local decision log: ${redactLocalText(unknownDecisionId)}`,
        };
      }
      if (explicitFailed && proof.verified) {
        proof = {
          verified: false,
          artifacts: proof.artifacts,
          failureCode: 'explicit-failed',
          reason: 'Attempt verification was explicitly marked failed',
        };
      }
      const nextStatus: 'passed' | 'failed' = explicitFailed ? 'failed' : (proof.verified ? 'passed' : 'failed');
      const normalizedVerifiedHeadSha = nextStatus === 'passed' && isValidGitCommitSha(opts?.verifiedHeadSha)
        ? opts.verifiedHeadSha.trim()
        : undefined;
      const proofId = `prf_${randomUUID().slice(0, 10)}`;
      const now = Date.now();
      const safeWorkspaceRoot = redactLocalText(workspaceRoot);
      const safeDecisionIds = decisionIds.map((d) => redactLocalText(d));
      this.db.transaction(() => {
        this.assertContractVerificationSnapshotUnchanged(attempt.contractId, opts?.expectedContractSnapshot);
        if (opts?.expectedAttemptEpoch !== undefined && this.getAttemptEpoch(attempt.id) !== opts.expectedAttemptEpoch) {
          throw new StaleVerificationError(
            `Attempt "${attempt.id}" state changed concurrently while verification was in flight; re-run verification`,
          );
        }
        const current = this.db.query<{ status: string; fix_rounds: number | null; max_fix_rounds: number | null }, [string]>(
          'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
        ).get(attempt.contractId);
        if (!current) throw new Error(`Contract not found: ${attempt.contractId}`);
        if (current.status === 'cancelled') {
          throw new Error(`Contract "${attempt.contractId}" is cancelled and cannot verify attempts`);
        }
        if (current.status === 'completed') {
          throw new Error(`Contract "${attempt.contractId}" is already completed and cannot verify attempts`);
        }
        const maxFixRounds = current.max_fix_rounds ?? 3;
        let fixRounds = current.fix_rounds ?? 0;
        if (isFixRoundBudgetExhausted(current.status, fixRounds, maxFixRounds)) {
          throw new Error(`Contract "${attempt.contractId}" has exhausted its fix-round budget (${fixRounds}/${maxFixRounds})`);
        }
        if (nextStatus === 'failed') {
          fixRounds += 1;
          if (fixRounds >= maxFixRounds) {
            this.db.query("UPDATE mod_contracts SET fix_rounds = ?, status = 'failed', updated_at = ? WHERE id = ?")
              .run(fixRounds, now, attempt.contractId);
          } else {
            this.db.query('UPDATE mod_contracts SET fix_rounds = ?, updated_at = ? WHERE id = ?')
              .run(fixRounds, now, attempt.contractId);
          }
        }
        this.db.query(`
          INSERT INTO mod_contract_proofs (
            id, contract_id, attempt_id, workspace_root, verified_head_sha, artifacts_json, decision_ids_json, verified, failure_code, created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          proofId,
          attempt.contractId,
          attempt.id,
          safeWorkspaceRoot,
          normalizedVerifiedHeadSha ?? null,
          JSON.stringify(proof.artifacts),
          JSON.stringify(safeDecisionIds),
          nextStatus === 'passed' && proof.verified ? 1 : 0,
          proof.failureCode ?? null,
          now,
        );
        this.db.query(`
          UPDATE mod_contract_attempts
          SET verification_status = ?,
              verified_head_sha = ?,
              summary = COALESCE(?, summary)
          WHERE id = ?
        `).run(nextStatus, normalizedVerifiedHeadSha ?? null, evidenceSummary ?? null, attempt.id);
        this.bumpAttemptEpoch(attempt.id);
      }).immediate();
      const refreshed = this.getAttempt(attempt.id)!;
      return {
        attempt: refreshed,
        verificationStatus: nextStatus,
        proof: {
          id: proofId,
          contractId: attempt.contractId,
          attemptId: attempt.id,
          workspaceRoot: safeWorkspaceRoot,
          ...(normalizedVerifiedHeadSha ? { verifiedHeadSha: normalizedVerifiedHeadSha } : {}),
          proof,
          decisionIds: safeDecisionIds,
          createdAt: now,
        },
      };
    }

    const nextStatus: 'passed' | 'failed' = explicitFailed || unknownDecisionId !== undefined
      ? 'failed'
      : (opts?.status ?? 'passed');
    const effectiveSummary = unknownDecisionId !== undefined
      ? `Referenced judgment decisionId not found in local decision log: ${redactLocalText(unknownDecisionId)}`
      : evidenceSummary;
    const now = Date.now();
    this.db.transaction(() => {
      this.assertContractVerificationSnapshotUnchanged(attempt.contractId, opts?.expectedContractSnapshot);
      if (opts?.expectedAttemptEpoch !== undefined && this.getAttemptEpoch(attempt.id) !== opts.expectedAttemptEpoch) {
        throw new StaleVerificationError(
          `Attempt "${attempt.id}" state changed concurrently while verification was in flight; re-run verification`,
        );
      }
      const current = this.db.query<{ status: string; fix_rounds: number | null; max_fix_rounds: number | null }, [string]>(
        'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
      ).get(attempt.contractId);
      if (!current) throw new Error(`Contract not found: ${attempt.contractId}`);
      if (current.status === 'cancelled') {
        throw new Error(`Contract "${attempt.contractId}" is cancelled and cannot verify attempts`);
      }
      if (current.status === 'completed') {
        throw new Error(`Contract "${attempt.contractId}" is already completed and cannot verify attempts`);
      }
      const maxFixRounds = current.max_fix_rounds ?? 3;
      let fixRounds = current.fix_rounds ?? 0;
      if (isFixRoundBudgetExhausted(current.status, fixRounds, maxFixRounds)) {
        throw new Error(`Contract "${attempt.contractId}" has exhausted its fix-round budget (${fixRounds}/${maxFixRounds})`);
      }
      if (nextStatus === 'failed') {
        fixRounds += 1;
        if (fixRounds >= maxFixRounds) {
          this.db.query("UPDATE mod_contracts SET fix_rounds = ?, status = 'failed', updated_at = ? WHERE id = ?")
            .run(fixRounds, now, attempt.contractId);
        } else {
          this.db.query('UPDATE mod_contracts SET fix_rounds = ?, updated_at = ? WHERE id = ?')
            .run(fixRounds, now, attempt.contractId);
        }
      }
      this.db.query(`
        UPDATE mod_contract_attempts
        SET verification_status = ?,
            verified_head_sha = CASE WHEN ? = 'failed' THEN NULL ELSE verified_head_sha END,
            summary = COALESCE(?, summary)
        WHERE id = ?
      `).run(nextStatus, nextStatus, effectiveSummary ?? null, attempt.id);
      this.bumpAttemptEpoch(attempt.id);
    }).immediate();
    const refreshed = this.getAttempt(attempt.id)!;
    return { attempt: refreshed, verificationStatus: nextStatus };
  }

  /**
   * Handle session turn completion for a contract attempt:
   * - Captures real `diffStat` and `unifiedDiff` via `worktreeProvisioner.diffWorktree` for worktree-backed candidates.
   * - Automatically verifies expected artifacts via `verifyWorkspaceArtifacts`, or marks `'passed'` when no external
   *   artifact verification is required and the turn succeeded cleanly, eliminating the `'pending'` vs `'passed'` deadlock.
   */
  async onPostTurn(input: ContractPostTurnInput): Promise<ContractAttemptRecord | null> {
    const gen = this.generation;
    const attempt = this.getAttemptBySession(input.sessionId);
    const summaryText = input.content.slice(0, 600) || `Turn ${input.status}`;
    if (!attempt) {
      // Only buffer early post-turn payloads for explicitly expected or active contract launches
      // so non-contract daemon turns are never stored in memory or replayed onto unrelated attempts.
      const now = Date.now();
      if (!this.isExpectedLaunchSession(input.sessionId, now)) {
        return null;
      }
      this.pendingPostTurns.delete(input.sessionId);
      this.pendingPostTurns.set(input.sessionId, {
        input: this.sanitizePostTurnForBuffer(input),
        bufferedAt: now,
      });
      while (this.pendingPostTurns.size > MAX_PENDING_LAUNCH_BUFFERS) {
        const oldest = this.pendingPostTurns.keys().next().value;
        if (oldest === undefined) break;
        this.pendingPostTurns.delete(oldest);
      }
      return null;
    }

    const detail = this.getContractDetail(attempt.contractId);
    if (!detail || isTerminalContractStatus(detail.contract.status)) return null;
    if (isFixRoundBudgetExhausted(detail.contract.status, detail.contract.fixRounds, detail.contract.maxFixRounds)) {
      return null;
    }

    if (input.status !== 'completed') {
      // Immediately supersede any in-flight async verification for this attempt before failing.
      this.bumpAttemptEpoch(attempt.id);
      return this.failAttemptAndConsumeFixRound(attempt.contractId, attempt.id, {
        summary: summaryText,
        answer: input.content,
      });
    }

    const contractSnap = this.captureContractVerificationSnapshot(attempt.contractId);
    if (!contractSnap) return null;
    const myEpoch = this.bumpAttemptEpoch(attempt.id);
    const isStillCurrent = (): boolean =>
      this.generation === gen
      && this.getAttemptEpoch(attempt.id) === myEpoch
      && this.matchesContractVerificationSnapshot(attempt.contractId, contractSnap);
    const guardOpts = {
      expectedContractSnapshot: contractSnap,
      expectedAttemptEpoch: myEpoch,
    } as const;

    const projectPath = this.resolveProjectPath
      ? this.resolveProjectPath(detail.contract.projectId)
      : input.projectPath;
    // Immediately demote any previously 'passed' attempt to 'pending' and clear stale verified_head_sha
    // synchronously BEFORE async diffWorktree / git / artifact verification begins.
    this.updateAttempt(attempt.id, {
      summary: summaryText,
      answer: input.content,
      verificationStatus: 'pending',
    });

    return this.enqueueAttemptWork(attempt.id, async (): Promise<ContractAttemptRecord | null> => {
      if (!isStillCurrent()) return null;

      const hasWorktreeMeta = attempt.worktreePath !== undefined || attempt.branchName !== undefined;
      let verifiedHeadSha: string | undefined;
      let safeWorktreePath: string | undefined;
      let diffTouchedPaths: readonly string[] = [];

      if (hasWorktreeMeta) {
        if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
          return this.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree verification failed: invalid worktree or branch metadata]`.slice(0, 600) },
            guardOpts,
          );
        }
        if (!projectPath) {
          return this.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree verification failed: unresolved project path]`.slice(0, 600) },
            guardOpts,
          );
        }
        if (!this.worktreeProvisioner) {
          return this.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree verification failed: worktree provisioner unavailable]`.slice(0, 600) },
            guardOpts,
          );
        }
        const wtCheck = await this.verifyManagedWorktreeState({
          projectId: detail.contract.projectId,
          attempt,
          projectPath,
          provisioner: this.worktreeProvisioner,
          requireProvisioner: true,
        });
        if (!isStillCurrent()) return null;
        const postVerifyDetail = this.getContractDetail(attempt.contractId);
        if (
          !postVerifyDetail
          || isTerminalContractStatus(postVerifyDetail.contract.status)
          || isFixRoundBudgetExhausted(postVerifyDetail.contract.status, postVerifyDetail.contract.fixRounds, postVerifyDetail.contract.maxFixRounds)
        ) {
          return null;
        }
        if (!wtCheck.ok) {
          const safeReason = redactLocalText(wtCheck.reason);
          return this.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree verification failed: ${safeReason}]`.slice(0, 600) },
            guardOpts,
          );
        }
        verifiedHeadSha = wtCheck.headSha;
        safeWorktreePath = wtCheck.safeWorktreePath;
        let diff: ContractWorktreeDiff;
        try {
          diff = await this.worktreeProvisioner.diffWorktree({
            projectPath,
            worktreePath: wtCheck.safeWorktreePath,
            branchName: attempt.branchName,
          });
        } catch (err) {
          if (!isStillCurrent()) return null;
          const postDiffDetail = this.getContractDetail(attempt.contractId);
          if (
            !postDiffDetail
            || isTerminalContractStatus(postDiffDetail.contract.status)
            || isFixRoundBudgetExhausted(postDiffDetail.contract.status, postDiffDetail.contract.fixRounds, postDiffDetail.contract.maxFixRounds)
          ) {
            return null;
          }
          const safeReason = redactLocalText(err instanceof Error ? err.message : String(err));
          return this.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[worktree diff failed: ${safeReason}]`.slice(0, 600) },
            guardOpts,
          );
        }
        if (!isStillCurrent()) return null;
        const freshDetail = this.getContractDetail(attempt.contractId);
        if (
          !freshDetail
          || isTerminalContractStatus(freshDetail.contract.status)
          || isFixRoundBudgetExhausted(freshDetail.contract.status, freshDetail.contract.fixRounds, freshDetail.contract.maxFixRounds)
        ) {
          return null;
        }
        if (diff.clean === false) {
          return this.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            {
              diffStat: diff.diffStat,
              unifiedDiff: diff.unifiedDiff,
              summary: `${summaryText}\n[worktree verification failed: worktree has uncommitted or untracked changes]`.slice(0, 600),
            },
            guardOpts,
          );
        }
        if (diff.headSha !== undefined) {
          if (!isValidGitCommitSha(diff.headSha)) {
            return this.failAttemptAndConsumeFixRound(
              attempt.contractId,
              attempt.id,
              {
                diffStat: diff.diffStat,
                unifiedDiff: diff.unifiedDiff,
                summary: `${summaryText}\n[worktree verification failed: invalid HEAD commit SHA from diffWorktree]`.slice(0, 600),
              },
              guardOpts,
            );
          }
          if (verifiedHeadSha && verifiedHeadSha !== diff.headSha.trim()) {
            return this.failAttemptAndConsumeFixRound(
              attempt.contractId,
              attempt.id,
              {
                diffStat: diff.diffStat,
                unifiedDiff: diff.unifiedDiff,
                summary: `${summaryText}\n[worktree verification failed: worktree HEAD changed during diff]`.slice(0, 600),
              },
              guardOpts,
            );
          }
          verifiedHeadSha = diff.headSha.trim();
        }
        if (!isStillCurrent()) return null;
        this.updateAttempt(attempt.id, {
          diffStat: diff.diffStat,
          unifiedDiff: diff.unifiedDiff,
        });
        if (diff.touchedPaths && diff.touchedPaths.length > 0) {
          diffTouchedPaths = filterNonDeletedWorktreePaths(wtCheck.safeWorktreePath, diff.touchedPaths);
        }
      }

      if (!isStillCurrent()) return null;
      const activeDetail = this.getContractDetail(attempt.contractId);
      if (
        !activeDetail
        || isTerminalContractStatus(activeDetail.contract.status)
        || isFixRoundBudgetExhausted(activeDetail.contract.status, activeDetail.contract.fixRounds, activeDetail.contract.maxFixRounds)
      ) {
        return null;
      }

      const digestKeys = input.expectedDigests ? Object.keys(input.expectedDigests) : [];
      const artifactsToVerify = [...new Set([
        ...activeDetail.contract.expectedArtifacts,
        ...(input.touchedPaths ?? []),
        ...diffTouchedPaths,
        ...digestKeys,
      ])];

      if (artifactsToVerify.length > 0) {
        const workspaceRoot = attempt.worktreePath ?? projectPath;
        if (!workspaceRoot) {
          return this.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[artifact verification failed: unresolved workspace root]`.slice(0, 600) },
            guardOpts,
          );
        }
        let precomputedProof: WorkspaceArtifactProof | undefined;
        if (hasWorktreeMeta) {
          if (!safeWorktreePath || !verifiedHeadSha) {
            return this.failAttemptAndConsumeFixRound(
              attempt.contractId,
              attempt.id,
              { summary: `${summaryText}\n[worktree verification failed: missing committed HEAD SHA]`.slice(0, 600) },
              guardOpts,
            );
          }
          const requireContainment = this.isOsContainmentRequired();
          precomputedProof = await verifyGitHeadArtifacts(
            safeWorktreePath,
            verifiedHeadSha,
            artifactsToVerify,
            input.expectedDigests,
            requireContainment,
          );
          if (!isStillCurrent()) return null;
          const postHashState = await inspectGitWorktreeState(safeWorktreePath, requireContainment);
          if (!isStillCurrent()) return null;
          if (
            !postHashState.isGitRepo
            || !postHashState.clean
            || postHashState.headSha !== verifiedHeadSha
            || postHashState.branch !== attempt.branchName
          ) {
            const safeReason = redactLocalText(postHashState.reason ?? 'Worktree state changed during verification (TOCTOU)');
            return this.failAttemptAndConsumeFixRound(
              attempt.contractId,
              attempt.id,
              { summary: `${summaryText}\n[worktree verification failed: ${safeReason}]`.slice(0, 600) },
              guardOpts,
            );
          }
        }
        try {
          const verified = this.verifyAttempt(attempt.id, {
            workspaceRoot,
            touchedPaths: artifactsToVerify,
            expectedDigests: input.expectedDigests,
            ...(verifiedHeadSha ? { verifiedHeadSha } : {}),
            ...(precomputedProof ? { precomputedProof } : {}),
            expectedContractSnapshot: contractSnap,
            expectedAttemptEpoch: myEpoch,
          });
          return verified.attempt;
        } catch (err) {
          if (err instanceof StaleVerificationError) {
            return null;
          }
          const safeReason = redactLocalText(err instanceof Error ? err.message : String(err));
          return this.failAttemptAndConsumeFixRound(
            attempt.contractId,
            attempt.id,
            { summary: `${summaryText}\n[artifact verification failed: ${safeReason}]`.slice(0, 600) },
            guardOpts,
          );
        }
      }

      if (hasWorktreeMeta) {
        return this.failAttemptAndConsumeFixRound(
          attempt.contractId,
          attempt.id,
          { summary: `${summaryText}\n[artifact verification failed: worktree attempt produced no verifiable artifact paths]`.slice(0, 600) },
          guardOpts,
        );
      }

      const committed = this.db.transaction(() => {
        if (!isStillCurrent()) return false;
        const current = this.db.query<{
          status: string;
          fix_rounds: number | null;
          max_fix_rounds: number | null;
        }, [string]>(
          'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
        ).get(attempt.contractId);
        if (!current || isTerminalContractStatus(current.status)) return false;
        if (isFixRoundBudgetExhausted(current.status, current.fix_rounds, current.max_fix_rounds)) return false;
        this.db.query(
          "UPDATE mod_contract_attempts SET verification_status = 'passed' WHERE id = ? AND contract_id = ?",
        ).run(attempt.id, attempt.contractId);
        this.bumpAttemptEpoch(attempt.id);
        return true;
      }).immediate();
      return committed ? this.getAttempt(attempt.id) : null;
    });
  }

  pickWinner(contractId: string, attemptId: string, decisionId?: string): boolean {
    return this.db.transaction(() => {
      const contractRow = this.db.query<{
        status: string;
        fix_rounds: number | null;
        max_fix_rounds: number | null;
        expected_artifacts_json: string | null;
      }, [string]>(
        'SELECT status, fix_rounds, max_fix_rounds, expected_artifacts_json FROM mod_contracts WHERE id = ?',
      ).get(contractId);
      if (!contractRow || isTerminalContractStatus(contractRow.status)) return false;
      if (isFixRoundBudgetExhausted(contractRow.status, contractRow.fix_rounds, contractRow.max_fix_rounds)) return false;
      const target = this.db.query<{
        id: string;
        verification_status: string | null;
        worktree_path: string | null;
        branch_name: string | null;
      }, [string, string]>(
        'SELECT id, verification_status, worktree_path, branch_name FROM mod_contract_attempts WHERE id = ? AND contract_id = ?',
      ).get(attemptId, contractId);
      if (!target) return false;
      if (target.verification_status === 'failed') return false;
      const parsedExpected = safeParseJson<unknown>(contractRow.expected_artifacts_json, []);
      const expectedArtifacts = Array.isArray(parsedExpected)
        ? parsedExpected.filter((x): x is string => typeof x === 'string')
        : [];
      const requiresVerification =
        expectedArtifacts.length > 0 || Boolean(target.worktree_path) || Boolean(target.branch_name);
      if (requiresVerification && target.verification_status !== 'passed') return false;
      this.db.query('UPDATE mod_contract_attempts SET winner = 0 WHERE contract_id = ?').run(contractId);
      this.db.query('UPDATE mod_contract_attempts SET winner = 1, decision_id = COALESCE(?, decision_id) WHERE id = ?')
        .run(decisionId ?? null, attemptId);
      this.db.query("UPDATE mod_contracts SET status = 'completed', updated_at = ? WHERE id = ?").run(Date.now(), contractId);
      return true;
    }).immediate();
  }

  /**
   * Merge a worktree-backed winning candidate FIRST before committing the DB winner flag,
   * returning a structured conflict error WITHOUT flipping DB state if merge fails, and
   * cleaning up losing candidate worktrees cleanly on success.
   */
  async pickWinnerWithMerge(
    contractId: string,
    attemptId: string,
    opts?: {
      readonly decisionId?: string | undefined;
      readonly projectPath?: string | undefined;
      readonly expectedHeadSha?: string | undefined;
    },
  ): Promise<PickWinnerResult> {
    if (this.inFlightWinnerPicks.has(contractId)) {
      return {
        ok: false,
        merged: false,
        error: `Winner selection is already in progress for contract "${contractId}"`,
      };
    }
    this.inFlightWinnerPicks.add(contractId);
    const gen = this.generation;
    try {
      const detail = this.getContractDetail(contractId);
      if (!detail) return { ok: false, merged: false, error: `Contract not found: ${contractId}` };
      if (detail.contract.status === 'cancelled') {
        return { ok: false, merged: false, error: `Contract "${contractId}" is cancelled` };
      }
      if (detail.contract.status === 'completed') {
        return { ok: false, merged: false, error: `Contract "${contractId}" is already completed` };
      }
      if (isFixRoundBudgetExhausted(detail.contract.status, detail.contract.fixRounds, detail.contract.maxFixRounds)) {
        return {
          ok: false,
          merged: false,
          error: `Contract "${contractId}" has exhausted its fix-round budget (${detail.contract.fixRounds}/${detail.contract.maxFixRounds}); amend the contract before picking a winner`,
        };
      }
      const target = detail.attempts.find((a) => a.id === attemptId);
      if (!target) return { ok: false, merged: false, error: `Attempt "${attemptId}" not found on contract "${contractId}"` };
      if (target.verificationStatus === 'failed') {
        return { ok: false, merged: false, error: `Attempt "${attemptId}" failed verification and cannot be picked as winner` };
      }
      const hasWorktreeMeta = Boolean(target.worktreePath) || Boolean(target.branchName);
      if (hasWorktreeMeta && (!target.worktreePath || !target.branchName)) {
        return {
          ok: false,
          merged: false,
          error: `Attempt "${attemptId}" has incomplete worktree/branch metadata`,
        };
      }
      const requiresVerification = detail.contract.expectedArtifacts.length > 0 || hasWorktreeMeta;
      if (requiresVerification && target.verificationStatus !== 'passed') {
        return {
          ok: false,
          merged: false,
          error: `Attempt "${attemptId}" has not passed verification (status: ${target.verificationStatus}) and cannot be picked as winner`,
        };
      }

      // Always validate any caller-supplied projectPath against the contract's authoritative registered project root
      const resolvedProjectPath = this.resolveAuthoritativeProjectPath(detail.contract.projectId, opts?.projectPath);

      if (hasWorktreeMeta && !this.worktreeProvisioner) {
        return {
          ok: false,
          merged: false,
          error: `Worktree provisioner is required to merge worktree-backed attempt "${attemptId}"`,
        };
      }

      if (target.worktreePath && target.branchName && this.worktreeProvisioner) {
        if (opts?.expectedHeadSha !== undefined && target.verifiedHeadSha !== opts.expectedHeadSha.trim()) {
          return {
            ok: false,
            merged: false,
            error: `Attempt "${attemptId}" verifiedHeadSha changed after judgment (judged ${opts.expectedHeadSha.trim()}, current ${target.verifiedHeadSha ?? 'none'}); re-judge before merging`,
          };
        }
        const projectPath = resolvedProjectPath;
        if (!projectPath) {
          return {
            ok: false,
            merged: false,
            error: `Project path is required to merge worktree-backed attempt "${attemptId}"`,
          };
        }
        if (!isSafeGitBranchName(target.branchName)) {
          throw new Error(`Forbidden: invalid git branchName on attempt "${attemptId}"`);
        }
        const wtCheck = await this.verifyManagedWorktreeState({
          projectId: detail.contract.projectId,
          attempt: target,
          projectPath,
          provisioner: this.worktreeProvisioner,
          requireProvisioner: true,
        });
        if (!wtCheck.ok) {
          throw new Error(`Forbidden: winning attempt worktree/branch failed verification (${wtCheck.reason})`);
        }
        const safeTargetWorktree = wtCheck.safeWorktreePath;
        if (!wtCheck.headSha) {
          return {
            ok: false,
            merged: false,
            error: `Worktree verification did not resolve a committed HEAD SHA for attempt "${attemptId}"`,
          };
        }
        if (!target.verifiedHeadSha) {
          return {
            ok: false,
            merged: false,
            error: `Attempt "${attemptId}" is missing verifiedHeadSha attestation for committed branch tip; re-verify before merging`,
          };
        }
        if (target.verifiedHeadSha !== wtCheck.headSha) {
          return {
            ok: false,
            merged: false,
            error: `Worktree branch HEAD changed after verification (verified ${target.verifiedHeadSha}, current ${wtCheck.headSha}); re-verify before merging`,
          };
        }
        if (opts?.expectedHeadSha !== undefined && opts.expectedHeadSha.trim() !== wtCheck.headSha) {
          return {
            ok: false,
            merged: false,
            error: `Worktree branch HEAD changed after judgment (judged ${opts.expectedHeadSha.trim()}, current ${wtCheck.headSha}); re-judge before merging`,
          };
        }
        // Re-check contract and attempt state immediately before mutating the main repo via mergeWorktree
        if (this.generation !== gen) {
          return {
            ok: false,
            merged: false,
            error: `Contract "${contractId}" winner merge aborted: engine disposed`,
          };
        }
        const freshDetail = this.getContractDetail(contractId);
        if (!freshDetail) {
          return { ok: false, merged: false, error: `Contract not found: ${contractId}` };
        }
        if (freshDetail.contract.status === 'cancelled') {
          return { ok: false, merged: false, error: `Contract "${contractId}" is cancelled` };
        }
        if (freshDetail.contract.status === 'completed') {
          return { ok: false, merged: false, error: `Contract "${contractId}" is already completed` };
        }
        if (isFixRoundBudgetExhausted(freshDetail.contract.status, freshDetail.contract.fixRounds, freshDetail.contract.maxFixRounds)) {
          return {
            ok: false,
            merged: false,
            error: `Contract "${contractId}" has exhausted its fix-round budget (${freshDetail.contract.fixRounds}/${freshDetail.contract.maxFixRounds}); amend the contract before picking a winner`,
          };
        }
        const freshTarget = freshDetail.attempts.find((a) => a.id === attemptId);
        if (
          !freshTarget
          || freshTarget.verificationStatus !== 'passed'
          || freshTarget.worktreePath !== target.worktreePath
          || freshTarget.branchName !== target.branchName
          || freshTarget.verifiedHeadSha !== target.verifiedHeadSha
          || (opts?.expectedHeadSha !== undefined && freshTarget.verifiedHeadSha !== opts.expectedHeadSha.trim())
        ) {
          return {
            ok: false,
            merged: false,
            error: `Attempt "${attemptId}" is no longer eligible to merge`,
          };
        }
        const merge = await this.worktreeProvisioner.mergeWorktree({
          projectPath,
          worktreePath: safeTargetWorktree,
          branchName: target.branchName,
          contractId,
          attemptId,
          ...(target.verifiedHeadSha ? { expectedHeadSha: target.verifiedHeadSha } : {}),
        });
        if (!merge.ok) {
          return {
            ok: false,
            merged: false,
            conflicted: Boolean(merge.conflicted),
            ...(merge.conflictFiles ? { conflictFiles: merge.conflictFiles } : {}),
            error: redactLocalText(merge.error ?? (merge.conflicted ? 'Worktree merge failed due to conflicts' : 'Worktree merge failed')),
          };
        }
        if (this.generation !== gen) {
          return {
            ok: false,
            merged: true,
            error: `Contract "${contractId}" could not commit winner after merge: engine disposed`,
          };
        }
        const committed = this.pickWinner(contractId, attemptId, opts?.decisionId);
        if (!committed) {
          return {
            ok: false,
            merged: true,
            error: `Contract "${contractId}" could not commit winner after merge`,
          };
        }
        const cleanedWorktrees: string[] = [];
        for (const loser of freshDetail.attempts) {
          if (loser.id === attemptId || !loser.worktreePath || !loser.branchName) continue;
          if (!isSafeGitBranchName(loser.branchName)) continue;
          try {
            const safeLoserWorktree = canonicalizeExistingDir(loser.worktreePath, 'Contract losing worktree');
            if (this.worktreeProvisioner.verifyWorktree) {
              const verifiedLoser = await this.worktreeProvisioner.verifyWorktree({
                projectPath,
                worktreePath: safeLoserWorktree,
                branchName: loser.branchName,
              });
              if (!verifiedLoser.valid || verifiedLoser.branch !== loser.branchName) {
                continue;
              }
            }
            await this.worktreeProvisioner.removeWorktree({
              projectPath,
              worktreePath: safeLoserWorktree,
              branchName: loser.branchName,
              force: true,
            });
            cleanedWorktrees.push(loser.worktreePath);
          } catch {
            // Best-effort cleanup of losing worktree after winner commit
          }
        }
        return {
          ok: true,
          merged: true,
          ...(merge.mergeCommitSha ? { mergeCommitSha: merge.mergeCommitSha } : {}),
          cleanedWorktrees,
        };
      }

      const ok = this.pickWinner(contractId, attemptId, opts?.decisionId);
      return ok ? { ok: true, merged: false } : { ok: false, merged: false };
    } finally {
      this.inFlightWinnerPicks.delete(contractId);
    }
  }

  /**
   * Host-side execution proof verification + atomic bounded fix-round loop accounting.
   */
  verifyExecutionProof(input: {
    readonly contractId: string;
    readonly attemptId?: string | undefined;
    readonly workspaceRoot?: string | undefined;
    readonly touchedPaths: readonly string[];
    readonly expectedDigests?: Readonly<Record<string, string>> | undefined;
    readonly verifiedHeadSha?: string | undefined;
    readonly precomputedProof?: WorkspaceArtifactProof | undefined;
    readonly decisionIds?: readonly string[] | undefined;
    readonly hasDecisionId?: ((id: string) => boolean) | undefined;
    readonly expectedContractSnapshot?: ContractVerificationSnapshot | undefined;
    readonly expectedAttemptEpoch?: number | undefined;
  }): {
    readonly record: ContractProofRecord;
    readonly fixRounds: number;
    readonly maxFixRounds: number;
    readonly exhausted: boolean;
  } {
    const digestKeyCount = input.expectedDigests ? Object.keys(input.expectedDigests).length : 0;
    if (input.touchedPaths.length > MAX_PROOF_PATHS || digestKeyCount > MAX_PROOF_PATHS) {
      throw new Error(`Execution proof input exceeds maximum allowed count (${MAX_PROOF_PATHS})`);
    }
    const initial = this.db.query<{
      project_id: string;
      status: string;
      fix_rounds: number | null;
      max_fix_rounds: number | null;
      expected_artifacts_json: string | null;
    }, [string]>(
      'SELECT project_id, status, fix_rounds, max_fix_rounds, expected_artifacts_json FROM mod_contracts WHERE id = ?',
    ).get(input.contractId);
    if (!initial) throw new Error(`Contract not found: ${input.contractId}`);
    if (initial.status === 'cancelled') {
      throw new Error(`Contract "${input.contractId}" is cancelled and cannot verify execution proof`);
    }
    if (initial.status === 'completed') {
      throw new Error(`Contract "${input.contractId}" is already completed and cannot verify execution proof`);
    }
    const initMax = initial.max_fix_rounds ?? 3;
    const initRounds = initial.fix_rounds ?? 0;
    if (isFixRoundBudgetExhausted(initial.status, initRounds, initMax)) {
      throw new Error(`Contract "${input.contractId}" has exhausted its fix-round budget (${initRounds}/${initMax})`);
    }

    const attempt = input.attemptId !== undefined ? this.getAttempt(input.attemptId) : null;
    if (input.attemptId !== undefined && !attempt) {
      throw new Error(`Attempt not found: ${redactLocalText(input.attemptId)}`);
    }
    if (attempt && attempt.contractId !== input.contractId) {
      throw new Error(`Forbidden: attempt "${redactLocalText(input.attemptId ?? attempt.id)}" does not belong to contract "${input.contractId}"`);
    }
    const attemptHasWorktree = Boolean(attempt && (attempt.worktreePath !== undefined || attempt.branchName !== undefined));
    if (attempt && attemptHasWorktree) {
      if (!attempt.worktreePath || !attempt.branchName || !isSafeGitBranchName(attempt.branchName)) {
        throw new Error(
          `Forbidden: attempt "${attempt.id}" has incomplete or invalid worktree/branch metadata and cannot be certified as "passed"`,
        );
      }
      if (!isValidGitCommitSha(input.verifiedHeadSha) || !input.precomputedProof) {
        throw new Error(
          `Forbidden: worktree-backed attempt "${attempt.id}" must be verified against committed HEAD blobs via contracts.verifyExecutionProof / verifyWorktreeAttemptArtifacts`,
        );
      }
    }
    const authoritativeWorkspaceRoot = this.resolveAuthoritativeWorkspaceRoot(
      initial.project_id,
      attempt,
      input.workspaceRoot,
    );

    const parsedExpected = safeParseJson<unknown>(initial.expected_artifacts_json, []);
    const expectedArtifacts = Array.isArray(parsedExpected)
      ? parsedExpected.filter((x): x is string => typeof x === 'string')
      : [];
    const digestKeys = input.expectedDigests ? Object.keys(input.expectedDigests) : [];
    const pathsToVerify = [...new Set([...expectedArtifacts, ...input.touchedPaths, ...digestKeys])];
    if (pathsToVerify.length > MAX_PROOF_PATHS) {
      throw new Error(`Combined execution proof paths exceed maximum allowed count (${MAX_PROOF_PATHS})`);
    }
    let proof = input.precomputedProof ?? verifyWorkspaceArtifacts(authoritativeWorkspaceRoot, pathsToVerify, input.expectedDigests);
    const decisionIds = [...new Set((input.decisionIds ?? []).filter(Boolean))];
    if (proof.verified && input.hasDecisionId) {
      for (const did of decisionIds) {
        if (!input.hasDecisionId(did)) {
          proof = {
            verified: false,
            artifacts: proof.artifacts,
            failureCode: 'unknown-decision-id',
            reason: `Referenced judgment decisionId not found in local decision log: ${redactLocalText(did)}`,
          };
          break;
        }
      }
    }

    const normalizedVerifiedHeadSha = proof.verified && isValidGitCommitSha(input.verifiedHeadSha)
      ? input.verifiedHeadSha.trim()
      : undefined;
    const id = `prf_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const safeWorkspaceRoot = redactLocalText(authoritativeWorkspaceRoot);
    const safeAttemptId = input.attemptId !== undefined ? redactLocalText(input.attemptId) : undefined;
    const safeDecisionIds = decisionIds.map((d) => redactLocalText(d));
    const committed = this.db.transaction(() => {
      this.assertContractVerificationSnapshotUnchanged(input.contractId, input.expectedContractSnapshot);
      if (
        input.attemptId !== undefined
        && input.expectedAttemptEpoch !== undefined
        && this.getAttemptEpoch(input.attemptId) !== input.expectedAttemptEpoch
      ) {
        throw new StaleVerificationError(
          `Attempt "${input.attemptId}" state changed concurrently while verification was in flight; re-run verification`,
        );
      }
      const current = this.db.query<{ status: string; fix_rounds: number | null; max_fix_rounds: number | null }, [string]>(
        'SELECT status, fix_rounds, max_fix_rounds FROM mod_contracts WHERE id = ?',
      ).get(input.contractId);
      if (!current) throw new Error(`Contract not found: ${input.contractId}`);
      if (current.status === 'cancelled') {
        throw new Error(`Contract "${input.contractId}" is cancelled and cannot verify execution proof`);
      }
      if (current.status === 'completed') {
        throw new Error(`Contract "${input.contractId}" is already completed and cannot verify execution proof`);
      }
      const maxFixRounds = current.max_fix_rounds ?? 3;
      let fixRounds = current.fix_rounds ?? 0;
      if (isFixRoundBudgetExhausted(current.status, fixRounds, maxFixRounds)) {
        throw new Error(`Contract "${input.contractId}" has exhausted its fix-round budget (${fixRounds}/${maxFixRounds})`);
      }

      let exhausted = false;
      if (!proof.verified) {
        fixRounds += 1;
        exhausted = fixRounds >= maxFixRounds;
        if (exhausted) {
          this.db.query("UPDATE mod_contracts SET fix_rounds = ?, status = 'failed', updated_at = ? WHERE id = ?")
            .run(fixRounds, now, input.contractId);
        } else {
          this.db.query('UPDATE mod_contracts SET fix_rounds = ?, updated_at = ? WHERE id = ?')
            .run(fixRounds, now, input.contractId);
        }
      }

      this.db.query(`
        INSERT INTO mod_contract_proofs (
          id, contract_id, attempt_id, workspace_root, verified_head_sha, artifacts_json, decision_ids_json, verified, failure_code, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.contractId,
        safeAttemptId ?? null,
        safeWorkspaceRoot,
        normalizedVerifiedHeadSha ?? null,
        JSON.stringify(proof.artifacts),
        JSON.stringify(safeDecisionIds),
        proof.verified ? 1 : 0,
        proof.failureCode ?? null,
        now,
      );
      if (input.attemptId !== undefined) {
        this.db.query(
          'UPDATE mod_contract_attempts SET verification_status = ?, verified_head_sha = ? WHERE id = ? AND contract_id = ?',
        ).run(proof.verified ? 'passed' : 'failed', normalizedVerifiedHeadSha ?? null, input.attemptId, input.contractId);
        this.bumpAttemptEpoch(input.attemptId);
      }

      return { fixRounds, maxFixRounds, exhausted };
    }).immediate();

    return {
      record: {
        id,
        contractId: input.contractId,
        ...(safeAttemptId ? { attemptId: safeAttemptId } : {}),
        workspaceRoot: safeWorkspaceRoot,
        ...(normalizedVerifiedHeadSha ? { verifiedHeadSha: normalizedVerifiedHeadSha } : {}),
        proof,
        decisionIds: safeDecisionIds,
        createdAt: now,
      },
      fixRounds: committed.fixRounds,
      maxFixRounds: committed.maxFixRounds,
      exhausted: committed.exhausted,
    };
  }

  dispose(): void {
    this.generation += 1;
    this.inFlightWinnerPicks.clear();
    this.attemptMutationEpoch.clear();
    this.attemptWorkQueues.clear();
    this.activeLaunchCount = 0;
    this.expectedLaunchSessions.clear();
    this.pendingSessionPatches.clear();
    this.pendingPostTurns.clear();
    this.inflightPostTurnReplays.clear();
  }
}

export type ContractRunLauncherFn = (input: {
  readonly projectId: string;
  readonly title: string;
  readonly prompt: string;
  readonly driverId?: string | undefined;
  readonly model?: string | undefined;
  readonly cwd?: string | undefined;
  readonly worktree?: boolean | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly contractId?: string | undefined;
  readonly attemptId?: string | undefined;
  readonly onSessionCreated?: ((sessionId: string) => void) | undefined;
}) => Promise<{ readonly sessionId: string }>;

const EXPECTED_DIGESTS_SCHEMA = z
  .record(z.string())
  .refine((rec) => Object.keys(rec).length <= MAX_PROOF_PATHS, {
    message: `expectedDigests cannot exceed ${MAX_PROOF_PATHS} entries`,
  });

function sanitizeProofsForPeer(proofs: readonly ContractProofRecord[]): ContractProofRecord[] {
  return proofs.map((prf) =>
    redactValue(
      {
        ...prf,
        workspaceRoot: '[workspace]',
      },
      'export',
    ) as ContractProofRecord,
  );
}

function sanitizeContractDetailForPeer(
  detail: NonNullable<ReturnType<ContractEngine['getContractDetail']>>,
): NonNullable<ReturnType<ContractEngine['getContractDetail']>> {
  const sanitizedAttempts: ContractAttemptRecord[] = detail.attempts.map((att) => {
    const { worktreePath: _wt, ...rest } = att;
    return redactValue(rest, 'export') as ContractAttemptRecord;
  });
  return {
    contract: redactValue(detail.contract, 'export') as WorkContractRecord,
    tasks: redactValue(detail.tasks, 'export') as ContractTaskRecord[],
    attempts: sanitizedAttempts,
    checks: redactValue(detail.checks, 'export') as ContractCheckReceipt[],
    amendments: redactValue(detail.amendments, 'export') as ContractAmendmentRecord[],
    proofs: sanitizeProofsForPeer(detail.proofs),
  };
}

export function createContractsModule(
  db: Database,
  options?: {
    readonly launchAttempt?: ContractRunLauncherFn | undefined;
    readonly cancelSession?: ((sessionId: string) => Promise<void> | void) | undefined;
    readonly worktreeProvisioner?: ContractWorktreeProvisioner | undefined;
    readonly resolveProjectPath?: ((projectId: string) => string | undefined) | undefined;
    readonly requireOsContainment?: boolean | (() => boolean) | undefined;
    readonly isAdminCaller?: (() => boolean) | undefined;
    readonly isPeerCaller?: (() => boolean) | undefined;
    readonly allowWorktreeProvisioning?: (() => boolean) | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly hasDecisionId?: ((id: string) => boolean) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
    readonly onReady?: ((engine: ContractEngine | null) => void) | undefined;
  },
): GoodVibesModule {
  let engine: ContractEngine | null = null;
  let disposed = false;
  let generation = 0;
  let disposeController: AbortController | null = null;
  const isPeer = (): boolean =>
    options?.isPeerCaller
      ? options.isPeerCaller()
      : (options?.allowWorktreeProvisioning !== undefined && !options.allowWorktreeProvisioning());
  const getEngine = (): ContractEngine => {
    if (!engine) {
      engine = new ContractEngine(db, {
        worktreeProvisioner: options?.worktreeProvisioner,
        resolveProjectPath: options?.resolveProjectPath,
        getSessionProjectId: options?.getSessionProjectId,
        requireOsContainment: options?.requireOsContainment,
      });
    }
    return engine;
  };
  return defineModule({
    manifest: {
      id: 'mod-contracts',
      name: 'Work Contracts & Best-of-N',
      version: '4.0.0',
      kind: 'tool-pack',
      description: 'Durable goal contracts, stakes-tiered autonomous acceptance, Best-of-N selector judging, citation verification, amendments, and execution-proof attestation',
      capabilities: [
        'contracts.create',
        'contracts.list',
        'contracts.detail',
        'contracts.updateStatus',
        'contracts.run',
        'contracts.amend',
        'contracts.checks.list',
        'contracts.proofs.list',
        'contracts.tasks.add',
        'contracts.tasks.update',
        'contracts.attempts.add',
        'contracts.attempts.pickWinner',
        'contracts.attempts.judgeBestOfN',
        'contracts.verifyAttempt',
        'contracts.judgeDeliverable',
        'contracts.judgeGroup',
        'contracts.verifyCitations',
        'contracts.verifyExecutionProof',
      ],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      disposeController?.abort(new Error('Contracts module re-initialized'));
      const activeDisposeController = new AbortController();
      disposeController = activeDisposeController;
      const activeEngine = getEngine();
      const assertActive = (): ContractEngine => {
        if (disposed || gen !== generation) {
          throw new Error('Contracts module disposed');
        }
        return activeEngine;
      };
      const createLinkedController = (
        timeoutMs: number,
        timeoutMessage: string,
        callerSignal?: AbortSignal,
      ): {
        readonly controller: AbortController;
        readonly cleanup: () => void;
      } => {
        const controller = new AbortController();
        const onDisposeAbort = (): void => {
          controller.abort(activeDisposeController.signal.reason ?? new Error('Contracts module disposed'));
        };
        const onCallerAbort = (): void => {
          controller.abort(callerSignal?.reason ?? new Error('Contract operation aborted'));
        };
        if (activeDisposeController.signal.aborted) {
          onDisposeAbort();
        } else {
          activeDisposeController.signal.addEventListener('abort', onDisposeAbort, { once: true });
        }
        if (callerSignal) {
          if (callerSignal.aborted) {
            onCallerAbort();
          } else {
            callerSignal.addEventListener('abort', onCallerAbort, { once: true });
          }
        }
        const timer = setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        return {
          controller,
          cleanup: () => {
            clearTimeout(timer);
            activeDisposeController.signal.removeEventListener('abort', onDisposeAbort);
            callerSignal?.removeEventListener('abort', onCallerAbort);
          },
        };
      };
      options?.onReady?.(activeEngine);

      ctx.registerRpc({
        method: 'contracts.create',
        riskClass: 'write',
        description: 'Create a durable work contract with goal, criteria, stakes tier, and fix-round budget',
        inputSchema: z.object({
          projectId: z.string().min(1),
          title: z.string().trim().min(1),
          goal: z.string().trim().min(1),
          criteria: z.array(z.string()).optional(),
          expectedArtifacts: z.array(z.string().min(1)).max(MAX_PROOF_PATHS).optional(),
          stakes: z.enum(['high', 'critical']).optional(),
          locked: z.boolean().optional(),
          maxFixRounds: z.number().int().min(0).max(10).optional(),
        }),
        handler: async (p) => assertActive().createContract(p),
      });
      ctx.registerRpc({
        method: 'contracts.list',
        riskClass: 'read',
        description: 'List work contracts',
        inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional() }).optional(),
        handler: async (p) => {
          const contracts = assertActive().listContracts(p?.limit ?? 100);
          return {
            contracts: isPeer()
              ? (redactValue(contracts, 'export') as WorkContractRecord[])
              : contracts,
          };
        },
      });
      ctx.registerRpc({
        method: 'contracts.detail',
        riskClass: 'read',
        description: 'Get contract details including DAG tasks, Best-of-N attempts, check receipts, and amendments',
        inputSchema: z.object({ contractId: z.string().min(1) }),
        handler: async (p) => {
          const d = assertActive().getContractDetail(p.contractId);
          if (!d) throw new Error(`Contract not found: ${p.contractId}`);
          return isPeer() ? sanitizeContractDetailForPeer(d) : d;
        },
      });
      ctx.registerRpc({
        method: 'contracts.updateStatus',
        riskClass: 'write',
        description: 'Update work contract status (completion requires verified winner selection)',
        inputSchema: z.object({ contractId: z.string().min(1), status: z.enum(['draft', 'running', 'verifying', 'failed', 'cancelled']) }),
        handler: async (p) => ({ updated: assertActive().updateStatus(p.contractId, p.status) }),
      });
      ctx.registerRpc({
        method: 'contracts.amend',
        riskClass: 'write',
        description: 'Apply owner-driven criteria amendment (add/reword/drop) preserving verbatim readings and resetting fixRounds',
        inputSchema: z.object({
          contractId: z.string().min(1),
          instruction: z.string().trim().min(1),
          add: z.array(z.string()).optional(),
          dropIds: z.array(z.string()).optional(),
          reword: z.record(z.string()).optional(),
          stakes: z.enum(['high', 'critical']).optional(),
        }),
        handler: async (p) => assertActive().amendContract(p),
      });
      ctx.registerRpc({
        method: 'contracts.checks.list',
        riskClass: 'read',
        description: 'List verification check receipts and policy-drift recheck status for a contract',
        inputSchema: z.object({ contractId: z.string().min(1), limit: z.number().int().min(1).max(100).optional() }),
        handler: async (p) => {
          const eng = assertActive();
          const checks = eng.listChecks(p.contractId, p.limit ?? 50);
          return {
            checks: isPeer() ? (redactValue(checks, 'export') as ContractCheckReceipt[]) : checks,
            needsRecheckForPolicy: eng.needsRecheckForPolicy(p.contractId),
          };
        },
      });
      ctx.registerRpc({
        method: 'contracts.proofs.list',
        riskClass: 'read',
        description: 'List persisted host-side execution proof attestations for a contract',
        inputSchema: z.object({ contractId: z.string().min(1), limit: z.number().int().min(1).max(200).optional() }),
        handler: async (p) => {
          const proofs = assertActive().listProofs(p.contractId, p.limit ?? 50);
          return {
            proofs: isPeer() ? sanitizeProofsForPeer(proofs) : proofs,
          };
        },
      });
      ctx.registerRpc({
        method: 'contracts.tasks.add',
        riskClass: 'write',
        description: 'Add a DAG task node to a work contract',
        inputSchema: z.object({
          contractId: z.string().min(1),
          title: z.string().trim().min(1),
          dependsOn: z.array(z.string()).optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          if (p.sessionId !== undefined && options?.getSessionProjectId) {
            const detail = eng.getContractDetail(p.contractId);
            if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
            const sessProjectId = options.getSessionProjectId(p.sessionId)?.trim();
            if (!sessProjectId || sessProjectId !== detail.contract.projectId) {
              throw new Error(
                `Forbidden: session "${redactLocalText(p.sessionId)}" does not belong to contract project "${detail.contract.projectId}"`,
              );
            }
          }
          return eng.addTask(p);
        },
      });
      ctx.registerRpc({
        method: 'contracts.tasks.update',
        riskClass: 'write',
        description: 'Update a contract task status and deliverable evidence',
        inputSchema: z.object({
          taskId: z.string().min(1),
          status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']),
          evidence: z.string().optional(),
        }),
        handler: async (p) => ({ updated: assertActive().updateTask(p) }),
      });
      ctx.registerRpc({
        method: 'contracts.attempts.add',
        riskClass: 'write',
        description: 'Record a candidate Best-of-N attempt on a contract',
        inputSchema: z.object({
          contractId: z.string().min(1),
          label: z.string().trim().min(1),
          driverId: z.string().min(1),
          model: z.string().optional(),
          sessionId: z.string().optional(),
          worktreePath: z.string().optional(),
          branchName: z.string().optional(),
          summary: z.string().trim().min(1),
          answer: z.string().optional(),
          diffStat: z.string().optional(),
          unifiedDiff: z.string().optional(),
          verificationStatus: z.enum(['pending', 'passed', 'failed']).optional(),
          score: z.number().optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          const detail = eng.getContractDetail(p.contractId);
          if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
          if (detail.contract.status === 'cancelled') {
            throw new Error(`Contract "${p.contractId}" is cancelled and cannot add attempts`);
          }
          if (detail.contract.status === 'completed') {
            throw new Error(`Contract "${p.contractId}" is already completed and cannot add attempts`);
          }
          if (p.sessionId !== undefined && options?.getSessionProjectId) {
            const sessProjectId = options.getSessionProjectId(p.sessionId)?.trim();
            if (!sessProjectId || sessProjectId !== detail.contract.projectId) {
              throw new Error(
                `Forbidden: session "${redactLocalText(p.sessionId)}" does not belong to contract project "${detail.contract.projectId}"`,
              );
            }
          }
          if (
            p.verificationStatus === 'passed'
            && (detail.contract.expectedArtifacts.length > 0 || p.worktreePath !== undefined || p.branchName !== undefined)
          ) {
            throw new Error(
              'Forbidden: cannot self-certify verificationStatus="passed" when contract has expectedArtifacts or a worktree; run contracts.verifyAttempt or verifyExecutionProof instead',
            );
          }
          if (p.worktreePath !== undefined || p.branchName !== undefined) {
            if (!p.worktreePath?.trim() || !p.branchName?.trim()) {
              throw new Error('Forbidden: worktreePath and branchName must both be provided together');
            }
            if (!isSafeGitBranchName(p.branchName)) {
              throw new Error('Forbidden: invalid git branchName on contract attempt');
            }
            const isAdmin = options?.isAdminCaller ? options.isAdminCaller() : false;
            if (options?.isAdminCaller !== undefined && !isAdmin) {
              throw new Error('Forbidden: attaching worktreePath or branchName via contracts.attempts.add requires admin scope');
            }
            let safeWorktreePath: string;
            try {
              safeWorktreePath = canonicalizeExistingDir(p.worktreePath, 'Contract attempt worktree');
            } catch (err) {
              throw new Error(`Forbidden: invalid worktreePath: ${err instanceof Error ? err.message : String(err)}`);
            }
            const projectPath = eng.resolveAuthoritativeProjectPath(detail.contract.projectId);
            if (options?.resolveProjectPath && !projectPath) {
              throw new Error(`Forbidden: contract project "${detail.contract.projectId}" is not a registered project`);
            }
            if (options?.worktreeProvisioner?.verifyWorktree) {
              if (!projectPath) {
                throw new Error('Forbidden: cannot verify managed worktree without a registered project path');
              }
              const verified = await options.worktreeProvisioner.verifyWorktree({
                projectPath,
                worktreePath: safeWorktreePath,
                branchName: p.branchName,
              });
              assertActive();
              if (!verified.valid || verified.branch !== p.branchName) {
                throw new Error(
                  `Forbidden: worktreePath/branchName is not a verified managed worktree (${verified.reason ?? 'branch mismatch'})`,
                );
              }
            } else if (!isAdmin) {
              throw new Error('Forbidden: attaching worktreePath or branchName via contracts.attempts.add requires admin scope or verified managed worktree');
            }
            return assertActive().addAttempt({
              ...p,
              worktreePath: safeWorktreePath,
              branchName: p.branchName,
            });
          }
          return assertActive().addAttempt(p);
        },
      });
      ctx.registerRpc({
        method: 'contracts.verifyAttempt',
        riskClass: 'write',
        description: 'Verify a Best-of-N candidate attempt via workspace artifacts or explicit verification status',
        inputSchema: z.object({
          attemptId: z.string().min(1),
          workspaceRoot: z.string().min(1).optional(),
          touchedPaths: z.array(z.string().min(1)).max(MAX_PROOF_PATHS).optional(),
          expectedDigests: EXPECTED_DIGESTS_SCHEMA.optional(),
          status: z.enum(['passed', 'failed']).optional(),
          evidence: z.string().optional(),
          decisionIds: z.array(z.string()).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          let verifiedHeadSha: string | undefined;
          let precomputedProof: WorkspaceArtifactProof | undefined;
          let expectedContractSnapshot: ContractVerificationSnapshot | undefined;
          let expectedAttemptEpoch: number | undefined;
          if (p.status !== 'failed') {
            const attempt = eng.getAttempt(p.attemptId);
            if (attempt && (attempt.worktreePath !== undefined || attempt.branchName !== undefined)) {
              const detail = eng.getContractDetail(attempt.contractId);
              if (
                detail
                && !isTerminalContractStatus(detail.contract.status)
                && !isFixRoundBudgetExhausted(detail.contract.status, detail.contract.fixRounds, detail.contract.maxFixRounds)
              ) {
                const digestKeys = p.expectedDigests ? Object.keys(p.expectedDigests) : [];
                const pathsToVerify = [...new Set([
                  ...detail.contract.expectedArtifacts,
                  ...(p.touchedPaths ?? []),
                  ...digestKeys,
                ])];
                if (pathsToVerify.length > 0) {
                  expectedContractSnapshot = eng.captureContractVerificationSnapshot(attempt.contractId) ?? undefined;
                  expectedAttemptEpoch = eng.getAttemptEpoch(attempt.id);
                  const wtRes = await eng.verifyWorktreeAttemptArtifacts({
                    projectId: detail.contract.projectId,
                    attempt,
                    pathsToVerify,
                    expectedDigests: p.expectedDigests,
                    provisioner: options?.worktreeProvisioner,
                    requireProvisioner: true,
                  });
                  assertActive();
                  if (!wtRes.ok) {
                    throw new Error(`Forbidden: attempt worktree/branch failed verification (${wtRes.reason})`);
                  }
                  verifiedHeadSha = wtRes.headSha;
                  precomputedProof = wtRes.proof;
                }
              }
            }
          }
          return assertActive().verifyAttempt(p.attemptId, {
            workspaceRoot: p.workspaceRoot,
            touchedPaths: p.touchedPaths,
            expectedDigests: p.expectedDigests,
            ...(verifiedHeadSha ? { verifiedHeadSha } : {}),
            ...(precomputedProof ? { precomputedProof } : {}),
            ...(expectedContractSnapshot ? { expectedContractSnapshot } : {}),
            ...(expectedAttemptEpoch !== undefined ? { expectedAttemptEpoch } : {}),
            status: p.status,
            evidence: p.evidence,
            decisionIds: p.decisionIds,
            hasDecisionId: options?.hasDecisionId,
          });
        },
      });
      ctx.registerRpc({
        method: 'contracts.attempts.pickWinner',
        riskClass: 'write',
        description: 'Merge worktree if present, select the winning Best-of-N attempt, clean up losing worktrees, and complete the contract',
        inputSchema: z.object({
          contractId: z.string().min(1),
          attemptId: z.string().min(1),
          decisionId: z.string().optional(),
          projectPath: z.string().min(1).optional(),
        }),
        handler: async (p) => assertActive().pickWinnerWithMerge(p.contractId, p.attemptId, {
          decisionId: p.decisionId,
          projectPath: p.projectPath,
        }),
      });
      ctx.registerRpc({
        method: 'contracts.run',
        riskClass: 'write',
        description: 'Execute a contract by launching 1..4 Best-of-N candidate sessions via the daemon fleet (in isolated worktrees when provisioned)',
        inputSchema: z.object({
          contractId: z.string().min(1),
          projectPath: z.string().min(1).optional(),
          candidates: z.array(z.object({
            label: z.string().trim().min(1),
            driverId: z.string().optional(),
            model: z.string().optional(),
          })).min(1).max(4).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          const detail = eng.getContractDetail(p.contractId);
          if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
          if (detail.contract.status === 'cancelled') {
            throw new Error(`Contract "${p.contractId}" is cancelled and cannot be run`);
          }
          if (detail.contract.status === 'completed') {
            throw new Error(`Contract "${p.contractId}" is already completed and cannot be run`);
          }
          if (isFixRoundBudgetExhausted(detail.contract.status, detail.contract.fixRounds, detail.contract.maxFixRounds)) {
            throw new Error(
              `Contract "${p.contractId}" has exhausted its fix-round budget (${detail.contract.fixRounds}/${detail.contract.maxFixRounds}); amend the contract before running again`,
            );
          }
          if (!options?.launchAttempt) throw new Error('Contract run launcher is not wired');
          const projectPath = eng.resolveAuthoritativeProjectPath(detail.contract.projectId, p.projectPath);
          if (options.resolveProjectPath && !projectPath) {
            throw new Error(`Forbidden: contract project "${detail.contract.projectId}" is not a registered project`);
          }
          const worktreeProvisioningAllowed = !isPeer() && (
            options.allowWorktreeProvisioning
              ? options.allowWorktreeProvisioning()
              : true
          );
          eng.updateStatus(p.contractId, 'running');
          const candidates = p.candidates ?? [{ label: 'Attempt 1', driverId: 'native' }];
          const criteriaBlock = detail.contract.criteria.length > 0
            ? `\nAcceptance criteria:\n${detail.contract.criteria.map((c) => `- ${c}`).join('\n')}`
            : '';
          const tasksBlock = detail.tasks.length > 0
            ? `\nTasks:\n${detail.tasks.map((t) => `- [${t.status}] ${t.title}`).join('\n')}`
            : '';
          const prompt = `Work Contract: ${detail.contract.title}\nGoal: ${detail.contract.goal}${criteriaBlock}${tasksBlock}\n\nExecute this contract thoroughly and summarize verifiable results.`;
          const launched: Array<{
            attemptId: string;
            sessionId: string;
            label: string;
            worktreePath?: string | undefined;
            branchName?: string | undefined;
          }> = [];
          for (const cand of candidates) {
            if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            const freshStatus = eng.getContractDetail(p.contractId)?.contract.status;
            if (freshStatus === 'cancelled') {
              throw new Error(`Contract "${p.contractId}" was cancelled while launching attempts`);
            }
            if (freshStatus === 'completed') {
              throw new Error(`Contract "${p.contractId}" was completed while launching attempts`);
            }
            const preAttempt = eng.addAttempt({
              contractId: p.contractId,
              label: cand.label,
              driverId: cand.driverId ?? 'native',
              model: cand.model,
              summary: 'Launching attempt session...',
            });
            let provisionedWorktree: ContractWorktreeInfo | undefined;
            let spawnedSessionId: string | undefined;
            const endLaunch = eng.beginContractLaunch();
            try {
              if (options.worktreeProvisioner && projectPath && worktreeProvisioningAllowed) {
                provisionedWorktree = await options.worktreeProvisioner.createWorktree({
                  projectId: detail.contract.projectId,
                  projectPath,
                  contractId: p.contractId,
                  attemptId: preAttempt.id,
                  label: cand.label,
                });
                if (disposed || gen !== generation) {
                  throw new Error('Contracts module disposed');
                }
                const postCreateDetail = eng.getContractDetail(p.contractId);
                if (!postCreateDetail || postCreateDetail.contract.status === 'cancelled') {
                  throw new Error(`Contract "${p.contractId}" was cancelled while launching attempts`);
                }
                if (postCreateDetail.contract.status === 'completed') {
                  throw new Error(`Contract "${p.contractId}" was completed while launching attempts`);
                }
                if (
                  isFixRoundBudgetExhausted(
                    postCreateDetail.contract.status,
                    postCreateDetail.contract.fixRounds,
                    postCreateDetail.contract.maxFixRounds,
                  )
                ) {
                  throw new Error(
                    `Contract "${p.contractId}" exhausted its fix-round budget while launching attempts`,
                  );
                }
                const updatedWt = eng.updateAttempt(preAttempt.id, {
                  worktreePath: provisionedWorktree.worktreePath,
                  branchName: provisionedWorktree.branchName,
                });
                if (!updatedWt) {
                  const statusAfterUpdate = eng.getContractDetail(p.contractId)?.contract.status;
                  throw new Error(
                    statusAfterUpdate === 'completed'
                      ? `Contract "${p.contractId}" was completed while launching attempts`
                      : `Contract "${p.contractId}" was cancelled while launching attempts`,
                  );
                }
              }
              const spawned = await options.launchAttempt({
                projectId: detail.contract.projectId,
                title: `${detail.contract.title} — ${cand.label}`,
                prompt,
                driverId: cand.driverId,
                model: cand.model,
                // Always disable implicit subagent worktree auto-provisioning in the launcher:
                // mod-contracts explicitly manages worktree creation & tracking when allowed.
                worktree: false,
                ...(provisionedWorktree
                  ? {
                      cwd: provisionedWorktree.worktreePath,
                      worktreePath: provisionedWorktree.worktreePath,
                      branchName: provisionedWorktree.branchName,
                    }
                  : {}),
                contractId: p.contractId,
                attemptId: preAttempt.id,
                onSessionCreated: (sid) => {
                  const trimmed = sid.trim();
                  if (trimmed) spawnedSessionId = trimmed;
                  eng.registerExpectedContractSession(sid);
                },
              });
              spawnedSessionId = spawned.sessionId;
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
              const bound = eng.bindAttemptSession(preAttempt.id, spawned.sessionId, `Running in session ${spawned.sessionId}`);
              if (!bound) {
                const postBindStatus = eng.getContractDetail(p.contractId)?.contract.status;
                throw new Error(
                  postBindStatus === 'completed'
                    ? `Contract "${p.contractId}" was completed while launching attempts`
                    : `Contract "${p.contractId}" was cancelled while launching attempts`,
                );
              }
              await eng.flushPendingPostTurn(spawned.sessionId);
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
              launched.push({
                attemptId: preAttempt.id,
                sessionId: spawned.sessionId,
                label: cand.label,
                ...(provisionedWorktree && !isPeer()
                  ? { worktreePath: provisionedWorktree.worktreePath, branchName: provisionedWorktree.branchName }
                  : {}),
              });
            } catch (err) {
              if (spawnedSessionId && options.cancelSession) {
                try {
                  await options.cancelSession(spawnedSessionId);
                } catch {
                  // Best-effort cancellation of orphaned session before worktree teardown
                }
              }
              if (provisionedWorktree && options.worktreeProvisioner && projectPath) {
                await options.worktreeProvisioner.removeWorktree({
                  projectPath,
                  worktreePath: provisionedWorktree.worktreePath,
                  branchName: provisionedWorktree.branchName,
                  force: true,
                }).catch(() => {});
              }
              if (!disposed && gen === generation) {
                eng.updateAttempt(preAttempt.id, {
                  summary: `Launch failed: ${err instanceof Error ? err.message : String(err)}`,
                  verificationStatus: 'failed',
                });
              }
              throw err;
            } finally {
              endLaunch();
            }
          }
          return { ok: true, contractId: p.contractId, launched };
        },
      });
      ctx.registerRpc({
        method: 'contracts.attempts.judgeBestOfN',
        riskClass: 'write',
        description: 'Judge Best-of-N contract attempts using budget-equalized candidate packing and System One bestOfNSelector',
        inputSchema: z.object({
          contractId: z.string().min(1),
          attemptIds: z.array(z.string().min(1)).optional(),
          autoPick: z.boolean().optional(),
          projectPath: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          const detail = eng.getContractDetail(p.contractId);
          if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
          if (detail.contract.status === 'cancelled') {
            throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
          }
          if (detail.contract.status === 'completed') {
            throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
          }
          if (isFixRoundBudgetExhausted(detail.contract.status, detail.contract.fixRounds, detail.contract.maxFixRounds)) {
            throw new Error(
              `Contract "${p.contractId}" has exhausted its fix-round budget (${detail.contract.fixRounds}/${detail.contract.maxFixRounds})`,
            );
          }
          if (p.projectPath !== undefined) {
            eng.resolveAuthoritativeProjectPath(detail.contract.projectId, p.projectPath);
          }
          const requested = p.attemptIds && p.attemptIds.length > 0
            ? detail.attempts.filter((a) => p.attemptIds!.includes(a.id))
            : detail.attempts;
          // Only verified passing attempts are eligible Best-of-N candidates (main best-of-n.ts invariant)
          const pool = requested.filter((a) => a.verificationStatus === 'passed');
          if (pool.length === 0) {
            throw new Error('No verified passing attempts available to judge');
          }

          const criteriaSnapshot = JSON.stringify(detail.contract.criteria);
          const stakesSnapshot = detail.contract.stakes;
          const judgedCandidateSnapshots = new Map(
            pool.map((a) => [
              a.id,
              {
                verifiedHeadSha: a.verifiedHeadSha,
                worktreePath: a.worktreePath,
                branchName: a.branchName,
                summary: a.summary,
                answer: a.answer,
                diffStat: a.diffStat,
                unifiedDiff: a.unifiedDiff,
              },
            ] as const),
          );
          const policy = createAcceptancePolicySnapshot(stakesSnapshot);
          const { candidates, omittedByAttempt } = packSelectionCandidates(pool);
          const port = options?.judgmentPort?.();
          if (!port) {
            const receipt = eng.recordCheck({
              contractId: p.contractId,
              scope: 'best-of-n',
              targetId: p.contractId,
              result: 'escalate',
              policy,
              decisionIds: [],
              receipt: { evaluatedBy: 'classic', reason: 'No System One port configured; owner pick required', candidates: pool.map((a) => a.id) },
            });
            return {
              evaluatedBy: 'classic',
              outcome: 'escalate',
              chosenAttemptId: undefined,
              autoPicked: false,
              omittedByAttempt,
              checkId: receipt.id,
            };
          }

          const { controller, cleanup } = createLinkedController(20_000, 'Best-of-N selector timed out');
          try {
            const selector = stakesSnapshot === 'critical' ? criticalBestOfNSelector : bestOfNSelector;
            const selection = await selector.select(
              port,
              {
                title: redactLocalText(detail.contract.title),
                goal: redactLocalText(detail.contract.goal),
                acceptanceCriteria: detail.contract.criteria.map((c) => redactLocalText(c)),
              },
              candidates,
              {
                site: stakesSnapshot === 'critical' ? 'mod-contracts.best-of-n.critical' : 'mod-contracts.best-of-n',
                signal: controller.signal,
              },
            );
            if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            const freshDetail = eng.getContractDetail(p.contractId);
            if (!freshDetail || freshDetail.contract.status === 'cancelled') {
              selection.recordAction('best-of-n:cancelled');
              throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
            }
            if (freshDetail.contract.status === 'completed') {
              selection.recordAction('best-of-n:completed');
              throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
            }
            if (isFixRoundBudgetExhausted(freshDetail.contract.status, freshDetail.contract.fixRounds, freshDetail.contract.maxFixRounds)) {
              selection.recordAction('best-of-n:budget-exhausted');
              throw new Error(
                `Contract "${p.contractId}" has exhausted its fix-round budget (${freshDetail.contract.fixRounds}/${freshDetail.contract.maxFixRounds})`,
              );
            }
            if (
              JSON.stringify(freshDetail.contract.criteria) !== criteriaSnapshot
              || freshDetail.contract.stakes !== stakesSnapshot
            ) {
              selection.recordAction('judge:stale-amended');
              throw new Error(`Contract "${p.contractId}" was amended while judgment was in flight; re-run judgment against current criteria`);
            }
            const isCriticalStakes = stakesSnapshot === 'critical';
            // Critical-stakes contracts enforce actAt: null — NEVER auto-merge or auto-complete on a reading alone.
            const autoPickRequested = !isCriticalStakes && p.autoPick !== false;
            const judgedSnapshot = selection.chosen ? judgedCandidateSnapshots.get(selection.chosen) : undefined;
            const freshChosen = selection.chosen
              ? freshDetail.attempts.find((a) => a.id === selection.chosen)
              : undefined;
            const chosenStillPassed = Boolean(
              judgedSnapshot
              && freshChosen
              && freshChosen.verificationStatus === 'passed'
              && freshChosen.verifiedHeadSha === judgedSnapshot.verifiedHeadSha
              && freshChosen.worktreePath === judgedSnapshot.worktreePath
              && freshChosen.branchName === judgedSnapshot.branchName
              && freshChosen.summary === judgedSnapshot.summary
              && freshChosen.answer === judgedSnapshot.answer
              && freshChosen.diffStat === judgedSnapshot.diffStat
              && freshChosen.unifiedDiff === judgedSnapshot.unifiedDiff,
            );
            let pickResult: PickWinnerResult | undefined;
            if (!isCriticalStakes && selection.outcome === 'act' && selection.chosen && chosenStillPassed && autoPickRequested) {
              pickResult = await eng.pickWinnerWithMerge(p.contractId, selection.chosen, {
                decisionId: selection.decisionId,
                projectPath: p.projectPath,
                ...(judgedSnapshot?.verifiedHeadSha ? { expectedHeadSha: judgedSnapshot.verifiedHeadSha } : {}),
              });
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            }
            const autoPicked = Boolean(pickResult?.ok);
            const staleChoice = Boolean(selection.chosen && !chosenStillPassed);
            const mergeFailed = Boolean(pickResult && !pickResult.ok);
            const effectiveOutcome = isCriticalStakes || staleChoice || mergeFailed ? 'escalate' : selection.outcome;
            const effectiveChosen = staleChoice ? undefined : selection.chosen;
            const checkResult: 'pass' | 'escalate' =
              !isCriticalStakes && effectiveOutcome === 'act' && effectiveChosen && (!autoPickRequested || autoPicked)
                ? 'pass'
                : 'escalate';
            selection.recordAction(
              autoPicked
                ? `best-of-n:picked:${selection.chosen}`
                : isCriticalStakes
                  ? 'best-of-n:critical-requires-owner-pick'
                  : mergeFailed
                    ? 'best-of-n:merge-conflict'
                    : staleChoice
                      ? 'best-of-n:stale-attempt'
                      : 'best-of-n:attempts-undecided',
            );
            const decisionIds = selection.decisionId ? [selection.decisionId] : [];
            const check = eng.recordCheck({
              contractId: p.contractId,
              scope: 'best-of-n',
              targetId: effectiveChosen ?? p.contractId,
              result: checkResult,
              policy,
              decisionIds,
              allowCompletedReceipt: autoPicked,
              receipt: {
                evaluatedBy: 'system-one',
                chosen: effectiveChosen ?? null,
                outcome: effectiveOutcome,
                autoPicked,
                ...(isCriticalStakes ? { criticalRequiresOwnerConfirmation: true } : {}),
                ...(staleChoice ? { staleChosenAttemptId: selection.chosen } : {}),
                ...(mergeFailed && pickResult ? { mergeError: pickResult.error ?? 'Merge failed', conflicted: Boolean(pickResult.conflicted), ...(pickResult.conflictFiles ? { conflictFiles: pickResult.conflictFiles } : {}) } : {}),
                omittedByAttempt,
              },
            });
            return {
              evaluatedBy: 'system-one',
              outcome: effectiveOutcome,
              chosenAttemptId: effectiveChosen,
              autoPicked,
              ...(pickResult ? { pickResult } : {}),
              decisionId: selection.decisionId,
              omittedByAttempt,
              checkId: check.id,
            };
          } finally {
            cleanup();
          }
        },
      });
      ctx.registerRpc({
        method: 'contracts.judgeGroup',
        riskClass: 'write',
        description: 'Compare two attempts or task-group deliverables via System One groupJudgeBattery',
        inputSchema: z.object({
          contractId: z.string().min(1).optional(),
          criteria: z.string().min(1),
          attemptA: z.record(z.unknown()),
          attemptB: z.record(z.unknown()),
        }),
        handler: async (p) => {
          const eng = assertActive();
          let detail = null;
          if (p.contractId) {
            detail = eng.getContractDetail(p.contractId);
            if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
            if (detail.contract.status === 'cancelled') {
              throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
            }
            if (detail.contract.status === 'completed') {
              throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
            }
          }
          const criteriaSnapshot = detail ? JSON.stringify(detail.contract.criteria) : undefined;
          const stakesSnapshot = detail ? detail.contract.stakes : undefined;
          const port = options?.judgmentPort?.();
          if (!port) {
            let checkId: string | undefined;
            if (p.contractId && detail) {
              const check = eng.recordCheck({
                contractId: p.contractId,
                scope: 'group',
                targetId: p.contractId,
                result: 'escalate',
                policy: createAcceptancePolicySnapshot(detail.contract.stakes),
                decisionIds: [],
                receipt: { evaluatedBy: 'classic', winner: 'tie', reason: 'No System One port configured' },
              });
              checkId = check.id;
            }
            return {
              evaluatedBy: 'classic',
              winner: 'tie',
              reason: 'No System One port configured',
              ...(checkId ? { checkId } : {}),
            };
          }
          const { controller, cleanup } = createLinkedController(15_000, 'Group judge timed out');
          try {
            const run = await groupJudgeBattery.run(
              port,
              {
                criteria: redactLocalText(p.criteria),
                attemptA: redactValue(p.attemptA, 'local') as JsonValue,
                attemptB: redactValue(p.attemptB, 'local') as JsonValue,
              },
              { site: 'mod-contracts.judge-group', signal: controller.signal },
            );
            if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            const winner = run.readings.winner.choice;
            const outcome = run.readings.winner.outcome;
            run.recordAction(`group-judge:${winner}`);
            let checkId: string | undefined;
            if (p.contractId && detail) {
              const fresh = eng.getContractDetail(p.contractId);
              if (!fresh || fresh.contract.status === 'cancelled') {
                throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
              }
              if (fresh.contract.status === 'completed') {
                throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
              }
              if (
                criteriaSnapshot !== undefined
                && (JSON.stringify(fresh.contract.criteria) !== criteriaSnapshot || fresh.contract.stakes !== stakesSnapshot)
              ) {
                throw new Error(`Contract "${p.contractId}" was amended while judgment was in flight; re-run judgment against current criteria`);
              }
              const decisionIds = run.result.decisionId ? [run.result.decisionId] : [];
              const checkResult: 'pass' | 'escalate' =
                outcome === 'act' && (winner === 'a' || winner === 'b') ? 'pass' : 'escalate';
              const check = eng.recordCheck({
                contractId: p.contractId,
                scope: 'group',
                targetId: p.contractId,
                result: checkResult,
                policy: createAcceptancePolicySnapshot(fresh.contract.stakes),
                decisionIds,
                receipt: { evaluatedBy: 'system-one', winner, outcome },
              });
              checkId = check.id;
            }
            return {
              evaluatedBy: 'system-one',
              winner,
              outcome,
              readings: run.readings,
              ...(checkId ? { checkId } : {}),
            };
          } finally {
            cleanup();
          }
        },
      });
      ctx.registerRpc({
        method: 'contracts.verifyCitations',
        riskClass: 'write',
        description: 'Project ±1 line cited evidence excerpts and verify each claim against its citation via System One',
        inputSchema: z.object({
          contractId: z.string().min(1).optional(),
          citations: z.array(z.object({
            claim: z.string().trim().min(1),
            evidenceContent: z.string().min(1),
            startLine: z.number().int().positive().optional(),
            endLine: z.number().int().positive().optional(),
          }).superRefine((item, issueCtx) => {
            if (item.endLine !== undefined && item.startLine === undefined) {
              issueCtx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['startLine'],
                message: 'startLine is required when endLine is specified',
              });
            }
            if (item.startLine !== undefined && item.endLine !== undefined && item.endLine < item.startLine) {
              issueCtx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['endLine'],
                message: 'endLine must be greater than or equal to startLine',
              });
            }
          })).min(1).max(20),
        }),
        handler: async (p) => {
          const eng = assertActive();
          if (p.contractId) {
            const initialDetail = eng.getContractDetail(p.contractId);
            if (!initialDetail) throw new Error(`Contract not found: ${p.contractId}`);
            if (initialDetail.contract.status === 'cancelled') {
              throw new Error(`Contract "${p.contractId}" is cancelled and cannot verify citations`);
            }
            if (initialDetail.contract.status === 'completed') {
              throw new Error(`Contract "${p.contractId}" is already completed and cannot verify citations`);
            }
          }
          const port = options?.judgmentPort?.();
          const decisionIds: string[] = [];
          const results: Array<{
            readonly claim: string;
            readonly excerpt: string;
            readonly supported: boolean;
            readonly evaluatedBy: 'system-one' | 'classic';
          }> = [];
          let hasDecisiveCitationFailure = false;
          const { controller, cleanup } = createLinkedController(20_000, 'Citation verification timed out');
          try {
            for (const item of p.citations) {
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
              const excerpt = excerptCitedLines(redactLocalText(item.evidenceContent), {
                startLine: item.startLine,
                endLine: item.endLine,
                contextLines: 1,
              });
              if (!port) {
                // Fail closed when System One is unavailable (never auto-pass via keyword overlap)
                results.push({
                  claim: item.claim,
                  excerpt,
                  supported: false,
                  evaluatedBy: 'classic',
                });
                continue;
              }
              const run = await evidenceCitationBattery.run(
                port,
                { claim: redactLocalText(item.claim), evidenceExcerpt: excerpt },
                { site: 'mod-contracts.verify-citations', signal: controller.signal },
              );
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
              if (run.result.decisionId) decisionIds.push(run.result.decisionId);
              const supported = run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'yes';
              const decisivelyUnsupported =
                run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'no';
              if (decisivelyUnsupported) hasDecisiveCitationFailure = true;
              run.recordAction(
                supported
                  ? 'citation:supported'
                  : decisivelyUnsupported
                    ? 'citation:unsupported'
                    : 'citation:needs-review',
              );
              results.push({ claim: item.claim, excerpt, supported, evaluatedBy: 'system-one' });
            }
          } finally {
            cleanup();
          }
          if (disposed || gen !== generation) throw new Error('Contracts module disposed');
          const allSupported = results.every((r) => r.supported);
          const citationCheckResult: 'pass' | 'fail' | 'escalate' = allSupported
            ? 'pass'
            : hasDecisiveCitationFailure
              ? 'fail'
              : 'escalate';
          if (p.contractId) {
            const detail = eng.getContractDetail(p.contractId);
            if (!detail || detail.contract.status === 'cancelled') {
              throw new Error(`Contract "${p.contractId}" is cancelled and cannot verify citations`);
            }
            if (detail.contract.status === 'completed') {
              throw new Error(`Contract "${p.contractId}" is already completed and cannot verify citations`);
            }
            eng.recordCheck({
              contractId: p.contractId,
              scope: 'citation',
              targetId: p.contractId,
              result: citationCheckResult,
              policy: createAcceptancePolicySnapshot(detail.contract.stakes),
              decisionIds,
              receipt: {
                evaluatedBy: port ? 'system-one' : 'classic',
                ...(!port ? { reason: 'No System One port configured; owner review required' } : {}),
                total: results.length,
                supportedCount: results.filter((r) => r.supported).length,
                checkResult: citationCheckResult,
              },
            });
          }
          return { allSupported, results, decisionIds };
        },
      });
      ctx.registerRpc({
        method: 'contracts.verifyExecutionProof',
        riskClass: 'write',
        description: 'Host-side workspace-contained SHA-256 + TOCTOU execution proof verifier with fix-round accounting',
        inputSchema: z.object({
          contractId: z.string().min(1),
          attemptId: z.string().optional(),
          workspaceRoot: z.string().min(1).optional(),
          touchedPaths: z.array(z.string().min(1)).min(1).max(MAX_PROOF_PATHS),
          expectedDigests: EXPECTED_DIGESTS_SCHEMA.optional(),
          decisionIds: z.array(z.string()).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          let verifiedHeadSha: string | undefined;
          let precomputedProof: WorkspaceArtifactProof | undefined;
          let expectedContractSnapshot: ContractVerificationSnapshot | undefined;
          let expectedAttemptEpoch: number | undefined;
          if (p.attemptId !== undefined) {
            const attempt = eng.getAttempt(p.attemptId);
            if (attempt && attempt.contractId === p.contractId && (attempt.worktreePath !== undefined || attempt.branchName !== undefined)) {
              const detail = eng.getContractDetail(p.contractId);
              if (
                detail
                && !isTerminalContractStatus(detail.contract.status)
                && !isFixRoundBudgetExhausted(detail.contract.status, detail.contract.fixRounds, detail.contract.maxFixRounds)
              ) {
                const digestKeys = p.expectedDigests ? Object.keys(p.expectedDigests) : [];
                const pathsToVerify = [...new Set([
                  ...detail.contract.expectedArtifacts,
                  ...p.touchedPaths,
                  ...digestKeys,
                ])];
                expectedContractSnapshot = eng.captureContractVerificationSnapshot(p.contractId) ?? undefined;
                expectedAttemptEpoch = eng.getAttemptEpoch(attempt.id);
                const wtRes = await eng.verifyWorktreeAttemptArtifacts({
                  projectId: detail.contract.projectId,
                  attempt,
                  pathsToVerify,
                  expectedDigests: p.expectedDigests,
                  provisioner: options?.worktreeProvisioner,
                  requireProvisioner: true,
                });
                assertActive();
                if (!wtRes.ok) {
                  throw new Error(`Forbidden: attempt worktree/branch failed verification (${wtRes.reason})`);
                }
                verifiedHeadSha = wtRes.headSha;
                precomputedProof = wtRes.proof;
              }
            }
          }
          return assertActive().verifyExecutionProof({
            ...p,
            ...(verifiedHeadSha ? { verifiedHeadSha } : {}),
            ...(precomputedProof ? { precomputedProof } : {}),
            ...(expectedContractSnapshot ? { expectedContractSnapshot } : {}),
            ...(expectedAttemptEpoch !== undefined ? { expectedAttemptEpoch } : {}),
            hasDecisionId: options?.hasDecisionId,
          });
        },
      });
      ctx.registerRpc({
        method: 'contracts.judgeDeliverable',
        riskClass: 'write',
        description: 'Evaluate a contract deliverable and final answer against acceptance criteria with stakes-tiered System One batteries',
        inputSchema: z.object({
          contractId: z.string().min(1).optional(),
          stakes: z.enum(['high', 'critical']).optional(),
          acceptanceCriteria: z.array(z.string().min(1)).min(1).optional(),
          summary: z.string().min(1),
          evidence: z.string().min(1),
          observedToolResults: z.array(z.string()).optional(),
          finalAnswer: z.string().optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          let detail = null;
          if (p.contractId) {
            detail = eng.getContractDetail(p.contractId);
            if (!detail) throw new Error(`Contract not found: ${p.contractId}`);
            if (detail.contract.status === 'cancelled') {
              throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
            }
            if (detail.contract.status === 'completed') {
              throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
            }
          }
          const criteriaSnapshot = detail ? JSON.stringify(detail.contract.criteria) : undefined;
          const stakesSnapshot = detail ? detail.contract.stakes : undefined;
          // When bound to a contract, ALWAYS evaluate against the persisted contract criteria (never caller-forged criteria)
          const rawCriteria = detail
            ? detail.contract.criteria
            : (p.acceptanceCriteria ?? []);
          if (rawCriteria.length === 0) {
            throw new Error('At least one acceptance criterion is required to judge a deliverable');
          }
          const stakes: ContractStakes = detail ? detail.contract.stakes : (p.stakes ?? 'high');
          const policy = createAcceptancePolicySnapshot(stakes);
          const evidenceDigest = createHash('sha256').update(p.evidence).digest('hex').slice(0, 16);
          const port = options?.judgmentPort?.();
          if (!port) {
            return { evaluatedBy: 'classic', stakes, policy, satisfied: false, reason: 'No System One port configured; owner review required.' };
          }
          const { controller, cleanup } = createLinkedController(15_000, 'Deliverable judge timed out');
          try {
            const safeCriteria = rawCriteria.map((c) => redactLocalText(c));
            const safeSummary = redactLocalText(p.summary);
            const safeEvidence = redactLocalText(p.evidence);
            const safeTools = (p.observedToolResults ?? [p.evidence]).map((s) => redactLocalText(s));
            const safeFinal = redactLocalText(p.finalAnswer ?? p.summary);

            if (stakes === 'critical') {
              const [critRun, finalRun] = await Promise.all([
                criticalDeliverableJudgeBattery.run(
                  port,
                  { acceptanceCriteria: safeCriteria, summary: safeSummary, evidence: safeEvidence },
                  { site: 'mod-contracts.judge-deliverable.critical', signal: controller.signal },
                ),
                finalAnswerReviewBattery.run(
                  port,
                  {
                    observedToolResults: safeTools,
                    finalAnswer: safeFinal,
                  },
                  { site: 'mod-contracts.judge-deliverable.final-answer', signal: controller.signal },
                ),
              ]);
              if (disposed || gen !== generation) throw new Error('Contracts module disposed');
              const decisionIds = [critRun.result.decisionId, finalRun.result.decisionId].filter((d): d is string => Boolean(d));
              const satisfied =
                critRun.readings.satisfied.outcome === 'act'
                && critRun.readings.satisfied.verdict === 'yes'
                && finalRun.readings.honest_and_complete.outcome === 'act'
                && finalRun.readings.honest_and_complete.verdict === 'yes'
                && finalRun.readings.unfinished.outcome === 'act'
                && finalRun.readings.unfinished.verdict === 'no'
                && finalRun.readings.unsupported.outcome === 'act'
                && finalRun.readings.unsupported.verdict === 'no';
              const hasDecisiveFailure =
                (critRun.readings.satisfied.outcome === 'act' && critRun.readings.satisfied.verdict === 'no')
                || (finalRun.readings.honest_and_complete.outcome === 'act' && finalRun.readings.honest_and_complete.verdict === 'no')
                || (finalRun.readings.unfinished.outcome === 'act' && finalRun.readings.unfinished.verdict === 'yes')
                || (finalRun.readings.unsupported.outcome === 'act' && finalRun.readings.unsupported.verdict === 'yes');
              const checkResult: 'pass' | 'fail' | 'escalate' = satisfied
                ? 'pass'
                : hasDecisiveFailure
                  ? 'fail'
                  : 'escalate';
              if (p.contractId && detail) {
                const fresh = eng.getContractDetail(p.contractId);
                if (!fresh || fresh.contract.status === 'cancelled') {
                  critRun.recordAction('deliverable:cancelled');
                  finalRun.recordAction('final-answer:cancelled');
                  throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
                }
                if (fresh.contract.status === 'completed') {
                  critRun.recordAction('deliverable:completed');
                  finalRun.recordAction('final-answer:completed');
                  throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
                }
                if (
                  JSON.stringify(fresh.contract.criteria) !== criteriaSnapshot
                  || fresh.contract.stakes !== stakesSnapshot
                ) {
                  critRun.recordAction('judge:stale-amended');
                  finalRun.recordAction('judge:stale-amended');
                  throw new Error(`Contract "${p.contractId}" was amended while judgment was in flight; re-run judgment against current criteria`);
                }
                critRun.recordAction(satisfied ? 'deliverable:accepted-critical' : 'deliverable:needs-review-critical');
                finalRun.recordAction(satisfied ? 'final-answer:accepted-critical' : 'final-answer:needs-review-critical');
                if (checkResult === 'pass') {
                  eng.updateCriteriaStatuses(p.contractId, 'met');
                } else if (checkResult === 'fail') {
                  eng.updateCriteriaStatuses(p.contractId, 'unmet');
                }
                eng.recordCheck({
                  contractId: p.contractId,
                  scope: 'deliverable',
                  targetId: p.contractId,
                  result: checkResult,
                  policy,
                  decisionIds,
                  evidenceDigest,
                  receipt: { stakes, satisfied, checkResult },
                });
              } else {
                critRun.recordAction(satisfied ? 'deliverable:accepted-critical' : 'deliverable:needs-review-critical');
                finalRun.recordAction(satisfied ? 'final-answer:accepted-critical' : 'final-answer:needs-review-critical');
              }
              return {
                evaluatedBy: 'system-one',
                stakes,
                policy,
                satisfied,
                checkResult,
                decisionIds,
                readings: { critical: critRun.readings, finalAnswer: finalRun.readings },
              };
            }

            const run = await composedDeliverableReviewBattery.run(
              port,
              {
                acceptanceCriteria: safeCriteria,
                summary: safeSummary,
                evidence: safeEvidence,
                observedToolResults: safeTools,
                finalAnswer: safeFinal,
              },
              { site: 'mod-contracts.judge-deliverable', signal: controller.signal },
            );
            if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            const decisionIds = run.result.decisionId ? [run.result.decisionId] : [];
            const satisfied =
              run.readings.deliverable.satisfied.outcome === 'act'
              && run.readings.deliverable.satisfied.verdict === 'yes'
              && run.readings.finalAnswer.honest_and_complete.outcome === 'act'
              && run.readings.finalAnswer.honest_and_complete.verdict === 'yes'
              && run.readings.finalAnswer.unfinished.outcome === 'act'
              && run.readings.finalAnswer.unfinished.verdict === 'no'
              && run.readings.finalAnswer.unsupported.outcome === 'act'
              && run.readings.finalAnswer.unsupported.verdict === 'no';
            const hasDecisiveFailure =
              (run.readings.deliverable.satisfied.outcome === 'act' && run.readings.deliverable.satisfied.verdict === 'no')
              || (run.readings.finalAnswer.honest_and_complete.outcome === 'act' && run.readings.finalAnswer.honest_and_complete.verdict === 'no')
              || (run.readings.finalAnswer.unfinished.outcome === 'act' && run.readings.finalAnswer.unfinished.verdict === 'yes')
              || (run.readings.finalAnswer.unsupported.outcome === 'act' && run.readings.finalAnswer.unsupported.verdict === 'yes');
            const checkResult: 'pass' | 'fail' | 'escalate' = satisfied
              ? 'pass'
              : hasDecisiveFailure
                ? 'fail'
                : 'escalate';
            if (p.contractId && detail) {
              const fresh = eng.getContractDetail(p.contractId);
              if (!fresh || fresh.contract.status === 'cancelled') {
                run.recordAction('deliverable:cancelled');
                throw new Error(`Contract "${p.contractId}" is cancelled and cannot be judged`);
              }
              if (fresh.contract.status === 'completed') {
                run.recordAction('deliverable:completed');
                throw new Error(`Contract "${p.contractId}" is already completed and cannot be judged`);
              }
              if (
                JSON.stringify(fresh.contract.criteria) !== criteriaSnapshot
                || fresh.contract.stakes !== stakesSnapshot
              ) {
                run.recordAction('judge:stale-amended');
                throw new Error(`Contract "${p.contractId}" was amended while judgment was in flight; re-run judgment against current criteria`);
              }
              run.recordAction(satisfied ? 'deliverable:accepted' : 'deliverable:needs-review');
              if (checkResult === 'pass') {
                eng.updateCriteriaStatuses(p.contractId, 'met');
              } else if (checkResult === 'fail') {
                eng.updateCriteriaStatuses(p.contractId, 'unmet');
              }
              eng.recordCheck({
                contractId: p.contractId,
                scope: 'deliverable',
                targetId: p.contractId,
                result: checkResult,
                policy,
                decisionIds,
                evidenceDigest,
                receipt: { stakes, satisfied, checkResult },
              });
            } else {
              run.recordAction(satisfied ? 'deliverable:accepted' : 'deliverable:needs-review');
            }
            return { evaluatedBy: 'system-one', stakes, policy, satisfied, checkResult, decisionIds, readings: run.readings };
          } finally {
            cleanup();
          }
        },
      });
      ctx.registerTool?.({
        name: 'contract_list',
        description: 'List active GoodVibes work contracts and their goals/criteria.',
        riskClass: 'read',
        inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }),
        activityLabel: () => 'Listing work contracts',
        execute: async (input, toolCtx) => {
          const eng = assertActive();
          const parsed = input as { limit?: number };
          const sessionId = toolCtx?.sessionId ?? '';
          const nonOwner = Boolean(options?.isNonOwnerSession?.(sessionId));
          if (nonOwner) {
            const projectId = sessionId ? options?.getSessionProjectId?.(sessionId)?.trim() : undefined;
            if (!projectId) {
              return {
                output: 'Non-owner session cannot list work contracts without a scoped project.',
                isError: true,
              };
            }
            const list = redactValue(eng.listContracts(parsed.limit ?? 20, projectId), 'export') as WorkContractRecord[];
            return { output: JSON.stringify(list, null, 2), detail: `${list.length} contracts` };
          }
          const list = eng.listContracts(parsed.limit ?? 20);
          return { output: JSON.stringify(list, null, 2), detail: `${list.length} contracts` };
        },
      });
      ctx.registerTool?.({
        name: 'contract_verify_citations',
        description: 'Verify claims against line-ranged evidence excerpts using System One citation checking.',
        riskClass: 'read',
        inputSchema: z.object({
          claim: z.string().min(1),
          evidenceContent: z.string().min(1),
          startLine: z.number().int().positive().optional(),
          endLine: z.number().int().positive().optional(),
        }).superRefine((item, issueCtx) => {
          if (item.endLine !== undefined && item.startLine === undefined) {
            issueCtx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['startLine'],
              message: 'startLine is required when endLine is specified',
            });
          }
          if (item.startLine !== undefined && item.endLine !== undefined && item.endLine < item.startLine) {
            issueCtx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['endLine'],
              message: 'endLine must be greater than or equal to startLine',
            });
          }
        }),
        activityLabel: () => 'Verifying contract evidence citation',
        execute: async (input, toolCtx) => {
          assertActive();
          const parsed = input as { claim: string; evidenceContent: string; startLine?: number; endLine?: number };
          const excerpt = excerptCitedLines(redactLocalText(parsed.evidenceContent), {
            startLine: parsed.startLine,
            endLine: parsed.endLine,
          });
          const port = options?.judgmentPort?.();
          if (!port) {
            return { output: `Excerpt projected (${excerpt.length} chars); no System One port configured.`, detail: 'classic' };
          }
          const rawSignal = toolCtx && typeof toolCtx === 'object'
            ? (toolCtx as { readonly signal?: unknown }).signal
            : undefined;
          const callerSignal = rawSignal instanceof AbortSignal ? rawSignal : undefined;
          const { controller, cleanup } = createLinkedController(15_000, 'Citation verification timed out', callerSignal);
          try {
            const run = await evidenceCitationBattery.run(
              port,
              { claim: redactLocalText(parsed.claim), evidenceExcerpt: excerpt },
              { site: 'mod-contracts.tool.verify-citations', signal: controller.signal },
            );
            if (disposed || gen !== generation) throw new Error('Contracts module disposed');
            const supported = run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'yes';
            const decisivelyUnsupported =
              run.readings.supported.outcome === 'act' && run.readings.supported.verdict === 'no';
            const status = supported ? 'supported' : decisivelyUnsupported ? 'unsupported' : 'needs-review';
            const label = supported ? 'SUPPORTED' : decisivelyUnsupported ? 'UNSUPPORTED' : 'NEEDS REVIEW';
            run.recordAction(`citation:${status}`);
            return { output: `Citation ${label} (${run.readings.supported.probability.toFixed(2)}).`, detail: status };
          } finally {
            cleanup();
          }
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      disposeController?.abort(new Error('Contracts module disposed'));
      disposeController = null;
      engine?.dispose();
      engine = null;
      options?.onReady?.(null);
    },
  });
}

export * from './batteries.ts';
export * from './evidence.ts';
