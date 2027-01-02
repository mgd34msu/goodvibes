import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, read } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { firstChars, lastChars } from '@goodvibes/contracts';
import { assertSafeWorkspaceDir, assertWithinWorkspace, openInPlace } from '@goodvibes/sandbox';
import { fileChanged, NO_FILES, noPlainFile, tooManyFiles } from './contract-messages.ts';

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

export function headAndTail(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (maxChars <= 0) return { text: '', truncated: text.length > 0 };
  if (text.length <= maxChars) return { text, truncated: false };
  // A character of two units stays whole: a half one makes a request that some servers refuse.
  const headChars = Math.floor(maxChars * 0.6);
  const head = firstChars(text, headChars);
  const tail = lastChars(text, maxChars - headChars);
  return {
    text: `${head}\n... [${text.length - head.length - tail.length} chars omitted] ...\n${tail}`,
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

export const MAX_PROOF_PATHS = 200;
const PIECE = 1024 * 1024;
const readPiece = promisify(read);

function toCanonicalWorkspaceRelPath(canonicalRoot: string, absPath: string): string {
  const rel = relative(canonicalRoot, absPath);
  return sep === '\\' ? rel.replace(/\\/g, '/') : rel;
}

/**
 * Host-side execution proof artifact verifier:
 * - Confines every claimed file strictly inside `workspaceRoot` (`assertSafeWorkspaceDir` + `assertWithinWorkspace`).
 * - Opens with `openInPlace` to block symlink races and FIFO hangs, re-verifies containment after opening
 *   and after hashing, and verifies regular file identity via `bigint` `fstatSync` + `lstatSync`.
 * - Names all artifacts by workspace-relative POSIX paths, each once.
 * - Reads the files in pieces, so that others go on meanwhile and a file can have any size.
 */
export async function verifyWorkspaceArtifacts(
  workspaceRoot: string,
  relPaths: readonly string[],
): Promise<WorkspaceArtifactProof> {
  if (relPaths.length === 0) {
    return {
      verified: false,
      artifacts: [],
      failureCode: 'empty-touched-paths',
      reason: NO_FILES,
    };
  }
  if (relPaths.length > MAX_PROOF_PATHS) {
    return {
      verified: false,
      artifacts: [],
      failureCode: 'too-many-paths',
      reason: tooManyFiles(MAX_PROOF_PATHS),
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

  const artifacts: AttestedArtifact[] = [];
  const verifiedCanonicalPaths = new Set<string>();
  const piece = Buffer.allocUnsafe(PIECE);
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
        reason: noPlainFile(rawPath),
      };
    }
    const preCanonicalRelPath = toCanonicalWorkspaceRelPath(root, absPath);
    if (verifiedCanonicalPaths.has(preCanonicalRelPath)) {
      continue;
    }

    let fd = -1;
    try {
      fd = openInPlace(lexicalPath);
      const fdStat = fstatSync(fd, { bigint: true });
      if (!fdStat.isFile() || fdStat.ino !== preStat.ino || fdStat.dev !== preStat.dev) {
        return {
          verified: false,
          artifacts,
          failureCode: 'toctou-inode-mismatch',
          reason: fileChanged(rawPath),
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
          reason: fileChanged(rawPath),
        };
      }
      const hasher = createHash('sha256');
      let totalRead = 0;
      // One that grows meanwhile has changed, which shows below. It isn't followed to its end, which may never come.
      while (totalRead <= fdStat.size) {
        const { bytesRead } = await readPiece(fd, piece, 0, PIECE, totalRead);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
        hasher.update(piece.subarray(0, bytesRead));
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
          reason: fileChanged(rawPath),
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
          reason: fileChanged(rawPath),
        };
      }
      const sha256 = hasher.digest('hex');
      verifiedCanonicalPaths.add(preCanonicalRelPath);
      artifacts.push({ path: preCanonicalRelPath, sha256, sizeBytes: totalRead, mtimeMs: Number(fdStat.mtimeMs) });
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
