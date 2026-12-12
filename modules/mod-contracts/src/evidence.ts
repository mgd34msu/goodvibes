import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Candidate, JsonValue } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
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
  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = Math.max(0, maxChars - headLen);
  const omitted = text.length - headLen - tailLen;
  return {
    text: `${text.slice(0, headLen)}\n... [${omitted} chars omitted] ...\n${text.slice(text.length - tailLen)}`,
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
): { readonly candidates: readonly Candidate[]; readonly omittedByAttempt: Readonly<Record<string, readonly string[]>> } {
  const count = Math.max(1, attempts.length);
  const perAttemptBudget = Math.max(1_200, Math.floor(totalBudgetChars / count));
  const answerCap = Math.floor(perAttemptBudget * 0.45);
  const diffCap = Math.max(400, perAttemptBudget - answerCap);

  const candidates: Candidate[] = [];
  const omittedByAttempt: Record<string, string[]> = {};

  for (const att of attempts) {
    const answerRaw = redactLocalText(att.answer || att.summary);
    const answerPacked = headAndTail(answerRaw, answerCap);
    const omittedFiles: string[] = [];

    let diffPacked = '';
    if (att.unifiedDiff) {
      const fileBlocks = redactLocalText(att.unifiedDiff).split(/(?=^diff --git )/m).filter(Boolean);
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
      ...(att.diffStat ? { diffStat: headAndTail(redactLocalText(att.diffStat), 400).text } : {}),
      ...(diffPacked ? { diff: diffPacked } : {}),
      ...(omittedFiles.length > 0 ? { omittedDiffFiles: omittedFiles } : {}),
    };
    candidates.push({ id: att.id, content: payload });
  }

  return { candidates, omittedByAttempt };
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

const MAX_PROOF_FILE_BYTES = 10 * 1024 * 1024;

/**
 * Host-side execution proof artifact verifier:
 * - Confines every claimed file strictly inside `workspaceRoot` (`assertSafeWorkspaceDir` + `assertWithinWorkspace`).
 * - Opens with `O_NOFOLLOW` to block symlink races, verifies regular file via `fstatSync` + `lstatSync` inode match.
 * - Computes SHA-256 and checks post-read `lstatSync` to detect TOCTOU modifications during hashing.
 */
export function verifyWorkspaceArtifacts(
  workspaceRoot: string,
  relPaths: readonly string[],
  expectedDigests?: Readonly<Record<string, string>>,
): WorkspaceArtifactProof {
  let root: string;
  try {
    root = assertSafeWorkspaceDir(resolve(workspaceRoot), 'Contract proof workspace');
  } catch (err) {
    return {
      verified: false,
      artifacts: [],
      failureCode: 'unsafe-workspace',
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const artifacts: AttestedArtifact[] = [];
  for (const rawPath of relPaths) {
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
      preStat = lstatSync(absPath);
    } catch {
      return {
        verified: false,
        artifacts,
        failureCode: 'missing-artifact',
        reason: `Expected artifact does not exist: ${rawPath}`,
      };
    }
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
      return {
        verified: false,
        artifacts,
        failureCode: 'non-regular-file',
        reason: `Artifact must be a regular non-symlink file: ${rawPath}`,
      };
    }
    if (preStat.size > MAX_PROOF_FILE_BYTES) {
      return {
        verified: false,
        artifacts,
        failureCode: 'artifact-too-large',
        reason: `Artifact exceeds ${MAX_PROOF_FILE_BYTES} bytes: ${rawPath}`,
      };
    }

    const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
    let fd = -1;
    try {
      fd = openSync(absPath, fsConstants.O_RDONLY | noFollowFlag);
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile() || fdStat.ino !== preStat.ino || fdStat.dev !== preStat.dev) {
        return {
          verified: false,
          artifacts,
          failureCode: 'toctou-inode-mismatch',
          reason: `File identity changed during open: ${rawPath}`,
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
      const postStat = lstatSync(absPath);
      if (postStat.ino !== fdStat.ino || postStat.mtimeMs !== fdStat.mtimeMs || postStat.size !== totalRead) {
        return {
          verified: false,
          artifacts,
          failureCode: 'toctou-modified-during-proof',
          reason: `Artifact changed during proof verification: ${rawPath}`,
        };
      }
      const sha256 = hasher.digest('hex');
      const expected = expectedDigests?.[rawPath];
      if (expected && expected.toLowerCase() !== sha256.toLowerCase()) {
        return {
          verified: false,
          artifacts,
          failureCode: 'digest-mismatch',
          reason: `Digest mismatch for ${rawPath}: expected ${expected}, got ${sha256}`,
        };
      }
      artifacts.push({ path: rawPath, sha256, sizeBytes: totalRead, mtimeMs: fdStat.mtimeMs });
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

  return { verified: true, artifacts };
}
