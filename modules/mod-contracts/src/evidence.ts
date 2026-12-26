import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Candidate, JsonValue } from '@goodvibes/judgment';
import { assertSafeWorkspaceDir, assertWithinWorkspace } from '@goodvibes/sandbox';

export type ContractStakes = 'high' | 'critical';

export interface AcceptancePolicySnapshot {
  readonly schemaVersion: 2;
  readonly stakes: ContractStakes;
  readonly fulfillment: 'strict-all-criteria';
  readonly content: 'evidence-backed';
}

export function createAcceptancePolicySnapshot(stakes: ContractStakes): AcceptancePolicySnapshot {
  return {
    schemaVersion: 2,
    stakes,
    fulfillment: 'strict-all-criteria',
    content: 'evidence-backed',
  };
}

export function changedFinalAcceptancePolicy(
  previous: AcceptancePolicySnapshot | undefined,
  current: AcceptancePolicySnapshot,
): boolean {
  if (!previous) return true;
  return (
    previous.schemaVersion !== current.schemaVersion
    || previous.stakes !== current.stakes
    || previous.fulfillment !== current.fulfillment
    || previous.content !== current.content
  );
}

export function headAndTail(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (maxChars <= 0) return { text: '', truncated: text.length > 0 };
  if (text.length <= maxChars) return { text, truncated: false };
  // A character of two units stays whole: a half one makes a request that some servers refuse.
  let headEnd = Math.floor(maxChars * 0.6);
  if (/[\uD800-\uDBFF]/.test(text.charAt(headEnd - 1))) headEnd -= 1;
  let tailStart = text.length - (maxChars - Math.floor(maxChars * 0.6));
  if (/[\uDC00-\uDFFF]/.test(text.charAt(tailStart))) tailStart += 1;
  return {
    text: `${text.slice(0, headEnd)}\n... [${tailStart - headEnd} chars omitted] ...\n${text.slice(tailStart)}`,
    truncated: true,
  };
}

/**
 * Extracts a ±`contextLines` window around cited 1-based line numbers `[startLine, endLine]`,
 * falling back to `headAndTail` when no line range is provided.
 */
export function excerptCitedLines(
  content: string,
  range?: { readonly startLine?: number | undefined; readonly endLine?: number | undefined; readonly contextLines?: number | undefined; readonly maxChars?: number | undefined },
): string {
  const maxChars = range?.maxChars ?? 1_600;
  const normalized = content.replace(/\r\n/g, '\n');
  if (range?.endLine !== undefined && (!range.startLine || range.startLine < 1)) {
    throw new RangeError('Invalid citation line range: startLine must be >= 1 when endLine is specified');
  }
  if (range?.startLine !== undefined && range?.endLine !== undefined && range.endLine < range.startLine) {
    throw new RangeError(
      `Invalid citation line range: endLine (${range.endLine}) must be greater than or equal to startLine (${range.startLine})`,
    );
  }
  if (!range?.startLine || range.startLine < 1) {
    return headAndTail(normalized, maxChars).text;
  }
  const lines = normalized.split('\n');
  const ctx = Math.max(0, range.contextLines ?? 1);
  const startIdx = Math.max(0, range.startLine - 1 - ctx);
  const endIdx = Math.min(lines.length - 1, (range.endLine ?? range.startLine) - 1 + ctx);
  const numbered = lines
    .slice(startIdx, endIdx + 1)
    .map((line, offset) => `${startIdx + offset + 1}: ${line}`)
    .join('\n');
  return headAndTail(numbered, maxChars).text;
}

export interface EvidenceEntry {
  readonly kind: 'exec' | 'inspection' | 'artifact';
  readonly label: string;
  readonly output: string;
  readonly exitCode?: number | undefined;
}

export function partitionCommandEvidence(entries: readonly EvidenceEntry[]): {
  readonly commands: readonly EvidenceEntry[];
  readonly inspections: readonly EvidenceEntry[];
} {
  const commands: EvidenceEntry[] = [];
  const inspections: EvidenceEntry[] = [];
  for (const e of entries) {
    if (e.kind === 'exec') commands.push(e);
    else inspections.push(e);
  }
  return { commands, inspections };
}

export interface PackableAttempt {
  readonly id: string;
  readonly label: string;
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly summary: string;
  readonly answer?: string | undefined;
  readonly diffStat?: string | undefined;
  readonly unifiedDiff?: string | undefined;
  readonly verificationStatus: 'pending' | 'passed' | 'failed';
}

/**
 * Equalizes token/char budget across Best-of-N candidate attempts so no single large diff
 * crowds out sibling candidates in `bestOfNSelector`.
 */
export function packSelectionCandidates(
  attempts: readonly PackableAttempt[],
  totalBudgetChars = 24_000,
): {
  readonly candidates: readonly Candidate[];
  readonly omittedByAttempt: Readonly<Record<string, readonly string[]>>;
  /** What all of them together may have at most. */
  readonly chars: number;
} {
  const count = Math.max(1, attempts.length);
  const perAttemptBudget = Math.max(1_200, Math.floor(totalBudgetChars / count));
  const answerCap = Math.floor(perAttemptBudget * 0.45);
  const diffCap = Math.max(400, perAttemptBudget - answerCap);

  const candidates: Candidate[] = [];
  const omittedByAttempt: Record<string, string[]> = {};

  for (const att of attempts) {
    const answerPacked = headAndTail(att.answer || att.summary, answerCap);
    const omittedFiles: string[] = [];

    let diffPacked = '';
    if (att.unifiedDiff) {
      const fileBlocks = att.unifiedDiff.split(/(?=^diff --git )/m).filter(Boolean);
      let used = 0;
      const kept: string[] = [];
      for (const block of fileBlocks) {
        const fileMatch = /^diff --git a\/(.+?) b\/(.+)$/m.exec(block);
        const fileName = fileMatch?.[2] ?? 'file';
        if (used + block.length <= diffCap) {
          kept.push(block);
          used += block.length;
        } else if (used < diffCap - 120) {
          kept.push(headAndTail(block, diffCap - used).text);
          used = diffCap;
        } else {
          omittedFiles.push(fileName);
        }
      }
      diffPacked = kept.join('\n');
    }
    if (omittedFiles.length > 0) omittedByAttempt[att.id] = omittedFiles;

    const payload: Record<string, JsonValue> = {
      label: att.label,
      driverId: att.driverId,
      verificationStatus: att.verificationStatus,
      summary: answerPacked.text,
      ...(att.model ? { model: att.model } : {}),
      ...(att.diffStat ? { diffStat: headAndTail(att.diffStat, 400).text } : {}),
      ...(diffPacked ? { diff: diffPacked } : {}),
      ...(omittedFiles.length > 0 ? { omittedDiffFiles: omittedFiles } : {}),
    };
    candidates.push({ id: att.id, content: payload });
  }

  return { candidates, omittedByAttempt, chars: perAttemptBudget * count };
}

export interface AttestedArtifact {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface WorkspaceArtifactProof {
  readonly verified: boolean;
  readonly artifacts: readonly AttestedArtifact[];
  readonly failureCode?: string | undefined;
  readonly reason?: string | undefined;
}

export const MAX_PROOF_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_PROOF_PATHS = 200;
const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const O_NONBLOCK_FLAG = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;

function toCanonicalWorkspaceRelPath(canonicalRoot: string, absPath: string): string {
  const rel = relative(canonicalRoot, absPath);
  return sep === '\\' ? rel.replace(/\\/g, '/') : rel;
}

/**
 * Host-side execution proof artifact verifier:
 * - Confines every claimed file strictly inside `workspaceRoot` (`assertSafeWorkspaceDir` + `assertWithinWorkspace`).
 * - Opens with `O_NOFOLLOW | O_NONBLOCK` to block symlink races and FIFO hangs, re-verifies containment
 *   after `openSync` and after hashing, and verifies regular file identity via `bigint` `fstatSync` + `lstatSync`.
 * - Canonicalizes all artifact paths and `expectedDigests` keys to workspace-relative POSIX paths and fails
 *   closed if any required key in `expectedDigests` was unreferenced or mismatched.
 */
export function verifyWorkspaceArtifacts(
  workspaceRoot: string,
  relPaths: readonly string[],
  expectedDigests?: Readonly<Record<string, string>>,
): WorkspaceArtifactProof {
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
  const lexicalWsRoot = resolve(workspaceRoot);
  let root: string;
  try {
    root = assertSafeWorkspaceDir(lexicalWsRoot, 'Contract proof workspace');
  } catch (err) {
    return {
      verified: false,
      artifacts: [],
      failureCode: 'unsafe-workspace',
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const toRootRelativeLexical = (raw: string): string => {
    if (isAbsolute(raw)) {
      const absRaw = resolve(raw);
      const relFromLex = relative(lexicalWsRoot, absRaw);
      if (
        relFromLex
        && relFromLex !== '..'
        && !relFromLex.startsWith(`..${sep}`)
        && !relFromLex.startsWith('../')
        && !isAbsolute(relFromLex)
      ) {
        return resolve(root, relFromLex);
      }
      return absRaw;
    }
    return resolve(root, raw);
  };

  const canonicalExpectedDigests = new Map<string, { readonly rawKey: string; readonly digest: string }>();
  if (expectedDigests !== undefined) {
    for (const [rawKey, expectedValue] of Object.entries(expectedDigests)) {
      let expectedAbsPath: string;
      try {
        expectedAbsPath = assertWithinWorkspace(root, rawKey);
      } catch (err) {
        return {
          verified: false,
          artifacts: [],
          failureCode: 'path-escape',
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      const expectedLexicalPath = toRootRelativeLexical(rawKey);
      if (expectedLexicalPath !== expectedAbsPath) {
        return {
          verified: false,
          artifacts: [],
          failureCode: 'non-regular-file',
          reason: `Expected digest path must not traverse symlinks: ${rawKey}`,
        };
      }
      const canonicalRelKey = toCanonicalWorkspaceRelPath(root, expectedAbsPath);
      if (!canonicalRelKey || canonicalRelKey === '.' || canonicalRelKey === '..' || canonicalRelKey.startsWith('../')) {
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
  const maxProofBytesBigInt = BigInt(MAX_PROOF_FILE_BYTES);
  for (const rawPath of relPaths) {
    const lexicalPath = toRootRelativeLexical(rawPath);
    let absPath: string;
    try {
      absPath = assertWithinWorkspace(root, rawPath);
    } catch (err) {
      return {
        verified: false,
        artifacts,
        failureCode: 'path-escape',
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    let preStat;
    try {
      preStat = lstatSync(lexicalPath, { bigint: true });
    } catch {
      return {
        verified: false,
        artifacts,
        failureCode: 'missing-artifact',
        reason: `The file "${rawPath}" is expected, but there is no such file.`,
      };
    }
    if (preStat.isSymbolicLink() || !preStat.isFile() || lexicalPath !== absPath) {
      return {
        verified: false,
        artifacts,
        failureCode: 'non-regular-file',
        reason: `Artifact must be a regular non-symlink file: ${rawPath}`,
      };
    }
    const preCanonicalRelPath = toCanonicalWorkspaceRelPath(root, absPath);
    if (verifiedCanonicalPaths.has(preCanonicalRelPath)) {
      continue;
    }
    if (preStat.size > maxProofBytesBigInt) {
      return {
        verified: false,
        artifacts,
        failureCode: 'artifact-too-large',
        reason: `Artifact exceeds ${MAX_PROOF_FILE_BYTES} bytes: ${rawPath}`,
      };
    }

    let fd = -1;
    try {
      fd = openSync(lexicalPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
      const fdStat = fstatSync(fd, { bigint: true });
      if (!fdStat.isFile() || fdStat.ino !== preStat.ino || fdStat.dev !== preStat.dev) {
        return {
          verified: false,
          artifacts,
          failureCode: 'toctou-inode-mismatch',
          reason: `File identity changed during open: ${rawPath}`,
        };
      }
      if (fdStat.size > maxProofBytesBigInt) {
        return {
          verified: false,
          artifacts,
          failureCode: 'artifact-too-large',
          reason: `Artifact exceeds ${MAX_PROOF_FILE_BYTES} bytes: ${rawPath}`,
        };
      }
      let postOpenAbsPath: string;
      try {
        postOpenAbsPath = assertWithinWorkspace(root, rawPath);
      } catch (err) {
        return {
          verified: false,
          artifacts,
          failureCode: 'path-escape',
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      if (postOpenAbsPath !== lexicalPath) {
        return {
          verified: false,
          artifacts,
          failureCode: 'toctou-inode-mismatch',
          reason: `Artifact path resolution changed during open: ${rawPath}`,
        };
      }
      const hasher = createHash('sha256');
      const buf = Buffer.alloc(64 * 1024);
      let totalRead = 0;
      while (true) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        totalRead += n;
        if (totalRead > MAX_PROOF_FILE_BYTES) {
          return {
            verified: false,
            artifacts,
            failureCode: 'artifact-too-large',
            reason: `Artifact grew beyond max proof size while hashing: ${rawPath}`,
          };
        }
        hasher.update(buf.subarray(0, n));
      }
      let postReadAbsPath: string;
      try {
        postReadAbsPath = assertWithinWorkspace(root, rawPath);
      } catch (err) {
        return {
          verified: false,
          artifacts,
          failureCode: 'path-escape',
          reason: err instanceof Error ? err.message : String(err),
        };
      }
      if (postReadAbsPath !== lexicalPath) {
        return {
          verified: false,
          artifacts,
          failureCode: 'toctou-modified-during-proof',
          reason: `Artifact path resolution changed during proof verification: ${rawPath}`,
        };
      }
      const afterFdStat = fstatSync(fd, { bigint: true });
      const postStat = lstatSync(lexicalPath, { bigint: true });
      const totalReadBigInt = BigInt(totalRead);
      if (
        !postStat.isFile()
        || postStat.isSymbolicLink()
        || postStat.dev !== fdStat.dev
        || postStat.ino !== fdStat.ino
        || afterFdStat.dev !== fdStat.dev
        || afterFdStat.ino !== fdStat.ino
        || afterFdStat.size !== totalReadBigInt
        || postStat.size !== totalReadBigInt
        || afterFdStat.mtimeNs !== fdStat.mtimeNs
        || afterFdStat.ctimeNs !== fdStat.ctimeNs
        || postStat.mtimeNs !== fdStat.mtimeNs
        || postStat.ctimeNs !== fdStat.ctimeNs
      ) {
        return {
          verified: false,
          artifacts,
          failureCode: 'toctou-modified-during-proof',
          reason: `Artifact changed during proof verification: ${rawPath}`,
        };
      }
      const sha256 = hasher.digest('hex');
      const canonicalRelPath = toCanonicalWorkspaceRelPath(root, absPath);
      const expectedEntry = canonicalExpectedDigests.get(canonicalRelPath);
      if (expectedEntry !== undefined) {
        if (expectedEntry.digest.toLowerCase() !== sha256.toLowerCase()) {
          return {
            verified: false,
            artifacts,
            failureCode: 'digest-mismatch',
            reason: `Digest mismatch for ${canonicalRelPath}: expected ${expectedEntry.digest}, got ${sha256}`,
          };
        }
      }
      verifiedCanonicalPaths.add(canonicalRelPath);
      artifacts.push({ path: canonicalRelPath, sha256, sizeBytes: totalRead, mtimeMs: Number(fdStat.mtimeMs) });
    } catch (err) {
      return {
        verified: false,
        artifacts,
        failureCode: 'read-error',
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (fd >= 0) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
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
