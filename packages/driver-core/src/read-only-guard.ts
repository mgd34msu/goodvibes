import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RiskClass } from '@goodvibes/contracts';
import { normalizeCandidatePath } from '@goodvibes/policy';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { parsePatchTargetPaths } from './approval-router.ts';

function isPlainObj(val: unknown): val is Readonly<Record<string, unknown>> {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto: unknown = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function joinRawBindPath(baseDir: string, rawPath: string): string {
  if (!rawPath) return baseDir;
  if (isAbsolute(rawPath)) return rawPath;
  if (baseDir.endsWith('/') || (process.platform === 'win32' && baseDir.endsWith('\\'))) {
    return `${baseDir}${rawPath}`;
  }
  return `${baseDir}${sep}${rawPath}`;
}

function canonicalizeBindRootBestEffort(rawPath: string, baseDir?: string): string {
  const abs = baseDir ? resolve(baseDir, rawPath) : resolve(rawPath);
  const uncollapsed = isAbsolute(rawPath)
    ? rawPath
    : (baseDir ? joinRawBindPath(resolve(baseDir), rawPath) : abs);
  try {
    return resolvePathThroughSymlinks(uncollapsed);
  } catch {
    return abs;
  }
}

function normalizeBindCompare(p: string): string {
  const norm = p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
  const fwd = norm.replaceAll('\\', '/');
  return process.platform === 'darwin' || process.platform === 'win32' ? fwd.toLowerCase() : fwd;
}

function isBindPathAtOrInside(rootPath: string, candidatePath: string): boolean {
  const normRoot = normalizeBindCompare(rootPath);
  const normCand = normalizeBindCompare(candidatePath);
  if (normCand === normRoot) return true;
  const prefix = normRoot === '/' || normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
  return normCand.startsWith(prefix);
}

/**
 * Return `true` when `candidatePath` equals or lies inside any entry of `roots`,
 * comparing both lexical resolved paths and symlink/nearest-ancestor canonicalized paths
 * (resolving relative paths against `baseDir` when provided).
 */
export function isPathWithinAnyBindRoot(
  candidatePath: string,
  roots: readonly string[] | undefined,
  baseDir?: string,
  rootsBaseDir: string | undefined = baseDir,
): boolean {
  if (!roots || roots.length === 0) return false;
  const trimmedCandidate = candidatePath.trim();
  if (!trimmedCandidate) return false;
  const candAbs = baseDir ? resolve(baseDir, trimmedCandidate) : resolve(trimmedCandidate);
  const candCanon = canonicalizeBindRootBestEffort(trimmedCandidate, baseDir);
  for (const rawRoot of roots) {
    const trimmedRoot = typeof rawRoot === 'string' ? rawRoot.trim() : '';
    if (!trimmedRoot) continue;
    const rootAbs = rootsBaseDir ? resolve(rootsBaseDir, trimmedRoot) : resolve(trimmedRoot);
    const rootCanon = canonicalizeBindRootBestEffort(trimmedRoot, rootsBaseDir);
    if (
      isBindPathAtOrInside(rootCanon, candCanon)
      || isBindPathAtOrInside(rootAbs, candAbs)
      || isBindPathAtOrInside(rootCanon, candAbs)
      || isBindPathAtOrInside(rootAbs, candCanon)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Partition attached workspace roots into writable (`rwRoots`) vs read-only (`roRoots`)
 * sandbox binds for external CLI/ACP harnesses. Fail-closed:
 * - Rejects NUL bytes and leading-dash flag-injection paths across both lists.
 * - If `isReadOnlySession` is true (`plan` mode or non-owner turn), primary `cwd` is marked
 *   `primaryReadOnly: true` (and included in `roRoots`) and ALL attached roots go to `roRoots`.
 * - Any root equal to or nested inside any entry in `readOnlyWorkspaceRoots` goes to `roRoots` ONLY
 *   (never `rwRoots`), even if also present in `additionalWorkspaceRoots`.
 */
export function partitionWorkspaceBinds(
  cwd: string,
  additionalWorkspaceRoots?: readonly string[] | undefined,
  readOnlyWorkspaceRoots?: readonly string[] | undefined,
  isReadOnlySession = false,
): {
  readonly allAdditionalRoots: string[];
  readonly rwRoots: string[];
  readonly roRoots: string[];
  readonly primaryReadOnly: boolean;
} {
  const primary = resolve(cwd);
  const primaryCanon = canonicalizeBindRootBestEffort(cwd);
  const validateRoot = (raw: string, label: string): { readonly trimmed: string; readonly abs: string } | null => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) return null;
    if (trimmed.includes('\0')) {
      throw new Error(`Invalid ${label}: NUL byte not permitted`);
    }
    if (trimmed.startsWith('-')) {
      throw new Error(`Invalid ${label} "${trimmed}": path must not start with "-"`);
    }
    return { trimmed, abs: resolve(primary, trimmed) };
  };

  const roList: Array<{ readonly abs: string; readonly canon: string }> = [];
  const seenRoKeys = new Set<string>();
  for (const rawRo of readOnlyWorkspaceRoots ?? []) {
    const validated = validateRoot(rawRo, 'readOnlyWorkspaceRoot');
    if (!validated) continue;
    const canon = canonicalizeBindRootBestEffort(validated.trimmed, primary);
    const key = normalizeBindCompare(canon);
    if (!seenRoKeys.has(key)) {
      seenRoKeys.add(key);
      roList.push({ abs: validated.abs, canon });
    }
  }

  const isInsideRo = (abs: string, canon: string): boolean =>
    roList.some(
      (ro) =>
        isBindPathAtOrInside(ro.canon, canon)
        || isBindPathAtOrInside(ro.abs, abs)
        || isBindPathAtOrInside(ro.canon, abs)
        || isBindPathAtOrInside(ro.abs, canon),
    );

  const primaryReadOnly = isReadOnlySession || isInsideRo(primary, primaryCanon);
  const primaryKey = normalizeBindCompare(primaryCanon);
  const seenAdditional = new Set<string>([primaryKey]);
  const allAdditionalRoots: string[] = [];
  const rwRoots: string[] = [];
  const roRoots: string[] = primaryReadOnly ? [primary] : [];

  for (const rawAdd of additionalWorkspaceRoots ?? []) {
    const validated = validateRoot(rawAdd, 'additionalWorkspaceRoot');
    if (!validated) continue;
    const canon = canonicalizeBindRootBestEffort(validated.trimmed, primary);
    const key = normalizeBindCompare(canon);
    if (seenAdditional.has(key)) continue;
    seenAdditional.add(key);
    allAdditionalRoots.push(validated.abs);
    if (isReadOnlySession || isInsideRo(validated.abs, canon)) {
      roRoots.push(validated.abs);
    } else {
      rwRoots.push(validated.abs);
    }
  }

  for (const ro of roList) {
    const key = normalizeBindCompare(ro.canon);
    if (seenAdditional.has(key)) continue;
    seenAdditional.add(key);
    allAdditionalRoots.push(ro.abs);
    roRoots.push(ro.abs);
  }

  return { allAdditionalRoots, rwRoots, roRoots, primaryReadOnly };
}

/**
 * Collect normalized working directories declared anywhere in `rawInput` (`cwd`, `working_dir`,
 * `workingDirectory`) up to nesting depth 4, always including `workspaceRoot`.
 */
export function collectCandidateCwds(
  rawInput: Readonly<Record<string, unknown>> | undefined,
  workspaceRoot: string,
  homeDir: string = process.env['HOME']?.trim() || homedir(),
): Set<string> {
  const candidateCwds = new Set<string>([workspaceRoot]);
  if (!rawInput) return candidateCwds;
  const visitCwd = (node: unknown, depth: number): void => {
    if (depth > 4 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const item of node) visitCwd(item, depth + 1);
      return;
    }
    if (!isPlainObj(node)) return;
    for (const k of ['cwd', 'working_dir', 'workingDirectory'] as const) {
      const v = node[k];
      if (typeof v === 'string' && v.trim()) {
        const norm = normalizeCandidatePath(v, workspaceRoot, homeDir);
        if (norm) candidateCwds.add(norm);
      }
    }
    for (const val of Object.values(node)) {
      if (isPlainObj(val) || Array.isArray(val)) visitCwd(val, depth + 1);
    }
  };
  visitCwd(rawInput, 0);
  return candidateCwds;
}

const CWD_META_KEYS: ReadonlySet<string> = new Set(['cwd', 'working_dir', 'workingDirectory']);
const FS_PERM_KEYS = ['fileSystem', 'filesystem', 'file_system'] as const;
const PATCH_PAYLOAD_KEYS = [
  'patch',
  'patches',
  'patchText',
  'patch_text',
  'unifiedDiff',
  'unified_diff',
  'diff',
] as const;
const PATCH_PAYLOAD_KEY_SET: ReadonlySet<string> = new Set(PATCH_PAYLOAD_KEYS);
const NESTED_PATCH_TEXT_KEYS = [
  'diff',
  'content',
  'text',
  'patchText',
  'patch_text',
  'unifiedDiff',
  'unified_diff',
  'body',
  'value',
] as const;
const PATCH_OBJECT_PATH_KEYS = [
  'path',
  'file_path',
  'filePath',
  'filepath',
  'file',
  'target',
  'targetPath',
  'target_path',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'from',
  'to',
  'source',
  'src',
  'destination',
  'dest',
  'uri',
  'fileUri',
  'file_uri',
  'notebook_path',
  'notebookPath',
] as const;
const PATCH_OBJECT_PATH_ARRAY_KEYS = [
  'paths',
  'files',
  'targets',
  'targetPaths',
  'target_paths',
] as const;

function expandCandidatePathForms(rawPath: string, homeDir: string): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed) return [];
  const forms: string[] = [trimmed];
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const fsPath = fileURLToPath(trimmed);
      if (fsPath && !forms.includes(fsPath)) forms.push(fsPath);
    } catch {
      const stripped = trimmed.replace(/^file:\/\//i, '');
      if (stripped && !forms.includes(stripped)) forms.push(stripped);
    }
  } else if (trimmed === '~') {
    if (homeDir && !forms.includes(homeDir)) forms.push(homeDir);
  } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    if (homeDir) {
      const expanded = join(homeDir, trimmed.slice(2));
      if (!forms.includes(expanded)) forms.push(expanded);
    }
  }
  return forms;
}

export interface ReadOnlyWorkspaceRootDenyInput {
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly workspaceRoot: string;
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly kind?: 'command' | 'file-change' | 'permissions' | 'tool' | undefined;
  readonly acpKind?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly carriesWritePayload?: boolean | undefined;
}

/**
 * Hard approval-layer enforcement for `readOnlyWorkspaceRoots` across `driver-core` and all
 * external CLI harnesses (including `host-allowed` containment mode and nonexistent paths beneath
 * symlinked ancestors). Returns a deny reason string when a mutating request targets any path at
 * or inside `readOnlyWorkspaceRoots`, or `undefined` when permitted to proceed to normal policy.
 */
export function evaluateReadOnlyWorkspaceRootDeny(
  input: ReadOnlyWorkspaceRootDenyInput,
): string | undefined {
  if (!input.readOnlyWorkspaceRoots || input.readOnlyWorkspaceRoots.length === 0) return undefined;
  const wsAbs = resolve(input.workspaceRoot);
  const anchoredRoRoots: string[] = [];
  const addAnchoredRoRoot = (p: string): void => {
    if (p && !anchoredRoRoots.includes(p)) anchoredRoRoots.push(p);
  };
  for (const rawRoot of input.readOnlyWorkspaceRoots) {
    if (typeof rawRoot !== 'string') continue;
    if (rawRoot.includes('\0')) {
      return `Blocked ${input.toolName}: invalid readOnlyWorkspaceRoots entry contains NUL byte`;
    }
    const trimmed = rawRoot.trim();
    if (!trimmed) continue;
    addAnchoredRoRoot(resolve(wsAbs, trimmed));
    addAnchoredRoRoot(canonicalizeBindRootBestEffort(trimmed, wsAbs));
  }
  if (anchoredRoRoots.length === 0) return undefined;

  const normAcpKind = typeof input.acpKind === 'string' ? input.acpKind.trim().toLowerCase() : '';
  const isMutating =
    input.riskClass === 'write'
    || input.riskClass === 'admin'
    || input.kind === 'file-change'
    || input.kind === 'permissions'
    || input.carriesWritePayload === true
    || normAcpKind === 'edit'
    || normAcpKind === 'delete'
    || normAcpKind === 'move';
  if (!isMutating) return undefined;

  const homeDir = process.env['HOME']?.trim() || homedir();
  const baseDirs = [...collectCandidateCwds(input.rawInput, input.workspaceRoot, homeDir)];

  const cwdMetaValues = new Set<string>();
  const readPermValues = new Set<string>();
  const nonMetaStringValues = new Set<string>();
  const explicitWritePermPaths: string[] = [];
  const explicitPatchTargets: string[] = [];
  let hasReadPerm = false;
  let hasWritePerm = false;
  let hasPatchPayload = false;
  let unverifiableReason: string | undefined;

  let patchTargetsSeen = 0;
  const addExplicitPatchTarget = (p: string): void => {
    const trimmed = p.trim();
    if (!trimmed) return;
    patchTargetsSeen += 1;
    nonMetaStringValues.add(trimmed);
    if (!explicitPatchTargets.includes(trimmed)) explicitPatchTargets.push(trimmed);
  };

  if (input.rawInput) {
    const parsePatchString = (patchText: string, label: string, requireAtLeastOne: boolean): number => {
      const parsed = parsePatchTargetPaths(patchText);
      if (parsed.unverifiableReason) {
        unverifiableReason ??= parsed.unverifiableReason;
      }
      let added = 0;
      for (const p of parsed.paths) {
        addExplicitPatchTarget(p);
        added += 1;
      }
      if (requireAtLeastOne && added === 0) {
        unverifiableReason ??= `Unverifiable patch payload lacking target paths in "${label}"`;
      }
      return added;
    };

    const inspectPatchValue = (
      pVal: unknown,
      keyLabel: string,
      pDepth: number,
      inArray: boolean,
    ): number => {
      if (pVal === null || pVal === undefined) return 0;
      if (pDepth > 4) {
        if (isPlainObj(pVal) || Array.isArray(pVal)) {
          unverifiableReason ??= `Patch payload "${keyLabel}" exceeded nesting depth limit in ${input.toolName}`;
        }
        return 0;
      }
      if (typeof pVal === 'string') {
        if (!pVal.trim()) {
          if (inArray) {
            unverifiableReason ??= `Empty patch string entry in "${keyLabel}" for ${input.toolName}`;
          }
          return 0;
        }
        return parsePatchString(pVal, keyLabel, true);
      }
      if (Array.isArray(pVal)) {
        let total = 0;
        for (const item of pVal) {
          if (typeof item === 'string') {
            total += inspectPatchValue(item, keyLabel, pDepth + 1, true);
          } else if (isPlainObj(item)) {
            total += inspectPatchObject(item, keyLabel, pDepth + 1);
          } else if (Array.isArray(item)) {
            total += inspectPatchValue(item, keyLabel, pDepth + 1, true);
          } else {
            unverifiableReason ??= `Malformed entry in "${keyLabel}" patch array for ${input.toolName}`;
          }
        }
        return total;
      }
      if (isPlainObj(pVal)) {
        return inspectPatchObject(pVal, keyLabel, pDepth + 1);
      }
      unverifiableReason ??= `Malformed "${keyLabel}" patch payload (${typeof pVal}) in ${input.toolName}`;
      return 0;
    };

    const extractPatchObjectPaths = (node: unknown, depth: number): number => {
      if (depth > 4 || node === null || node === undefined) return 0;
      if (Array.isArray(node)) {
        let total = 0;
        for (const item of node) {
          if (isPlainObj(item) || Array.isArray(item)) {
            total += extractPatchObjectPaths(item, depth + 1);
          }
        }
        return total;
      }
      if (!isPlainObj(node)) return 0;
      let total = 0;
      for (const pathKey of PATCH_OBJECT_PATH_KEYS) {
        if (!Object.hasOwn(node, pathKey)) continue;
        const pv = node[pathKey];
        if (typeof pv === 'string' && pv.trim()) {
          addExplicitPatchTarget(pv);
          total += 1;
        }
      }
      for (const arrKey of PATCH_OBJECT_PATH_ARRAY_KEYS) {
        if (!Object.hasOwn(node, arrKey)) continue;
        const av = node[arrKey];
        if (!Array.isArray(av)) continue;
        for (const item of av) {
          if (typeof item === 'string' && item.trim()) {
            addExplicitPatchTarget(item);
            total += 1;
          }
        }
      }
      for (const [k, v] of Object.entries(node)) {
        if (PATCH_PAYLOAD_KEY_SET.has(k)) continue;
        if (isPlainObj(v) || Array.isArray(v)) {
          total += extractPatchObjectPaths(v, depth + 1);
        }
      }
      return total;
    };

    const inspectPatchObject = (
      pObj: Readonly<Record<string, unknown>>,
      keyLabel: string,
      pDepth: number,
    ): number => {
      if (pDepth > 4) {
        unverifiableReason ??= `Patch payload "${keyLabel}" exceeded nesting depth limit in ${input.toolName}`;
        return 0;
      }
      const beforePatchSeen = patchTargetsSeen;
      inspectNode(pObj, pDepth);
      extractPatchObjectPaths(pObj, pDepth);
      let subCount = patchTargetsSeen - beforePatchSeen;
      for (const textKey of NESTED_PATCH_TEXT_KEYS) {
        if (PATCH_PAYLOAD_KEY_SET.has(textKey)) continue;
        if (!Object.hasOwn(pObj, textKey) || pObj[textKey] === undefined || pObj[textKey] === null) continue;
        const tv = pObj[textKey];
        if (typeof tv === 'string') {
          if (tv.trim().length > 0) {
            subCount += parsePatchString(tv, `${keyLabel}.${textKey}`, true);
          }
        } else {
          subCount += inspectPatchValue(tv, `${keyLabel}.${textKey}`, pDepth + 1, false);
        }
      }
      if (subCount === 0) {
        unverifiableReason ??= `Unverifiable object entry lacking target paths in "${keyLabel}" for ${input.toolName}`;
      }
      return subCount;
    };

    const inspectNode = (node: unknown, depth: number): void => {
      if (node === null || node === undefined) return;
      if (depth > 4) {
        if (isPlainObj(node) || Array.isArray(node)) {
          unverifiableReason ??= `Payload nesting depth exceeded in ${input.toolName}`;
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) {
          if (typeof item === 'string' && item.trim()) nonMetaStringValues.add(item.trim());
          else if (isPlainObj(item) || Array.isArray(item)) inspectNode(item, depth + 1);
        }
        return;
      }
      if (!isPlainObj(node)) return;
      for (const [k, v] of Object.entries(node)) {
        if (CWD_META_KEYS.has(k)) {
          if (typeof v === 'string' && v.trim()) cwdMetaValues.add(v.trim());
          continue;
        }
        if (PATCH_PAYLOAD_KEY_SET.has(k) && v !== undefined && v !== null) {
          if (typeof v === 'string' && !v.trim()) continue;
          if (Array.isArray(v) && v.length === 0) continue;
          hasPatchPayload = true;
          inspectPatchValue(v, k, depth + 1, false);
          continue;
        }
        if (k === 'permissions' && v !== undefined && v !== null) {
          if (!isPlainObj(v)) {
            unverifiableReason ??= `Malformed permissions field in ${input.toolName} payload`;
            continue;
          }
          for (const fsKey of FS_PERM_KEYS) {
            if (!Object.hasOwn(v, fsKey) || v[fsKey] === undefined || v[fsKey] === null) continue;
            const fsPerm = v[fsKey];
            if (!isPlainObj(fsPerm)) {
              unverifiableReason ??= `Malformed permissions.${fsKey} field in ${input.toolName} payload`;
              continue;
            }
            if (Object.hasOwn(fsPerm, 'read') && fsPerm['read'] !== undefined && fsPerm['read'] !== null) {
              if (Array.isArray(fsPerm['read'])) {
                hasReadPerm = true;
                for (const item of fsPerm['read']) {
                  if (typeof item === 'string' && item.trim()) readPermValues.add(item.trim());
                }
              }
            }
            if (Object.hasOwn(fsPerm, 'write') && fsPerm['write'] !== undefined && fsPerm['write'] !== null) {
              hasWritePerm = true;
              const writeVal = fsPerm['write'];
              if (!Array.isArray(writeVal)) {
                unverifiableReason ??= `Non-array permissions.${fsKey}.write in ${input.toolName} payload`;
              } else {
                for (const item of writeVal) {
                  if (typeof item !== 'string' || !item.trim()) {
                    unverifiableReason ??= `Malformed entry in permissions.${fsKey}.write for ${input.toolName}`;
                  } else {
                    const trimmed = item.trim();
                    nonMetaStringValues.add(trimmed);
                    if (!explicitWritePermPaths.includes(trimmed)) explicitWritePermPaths.push(trimmed);
                  }
                }
              }
            }
            for (const [fsk, fsv] of Object.entries(fsPerm)) {
              if (fsk === 'read' || fsk === 'write') continue;
              if (PATCH_PAYLOAD_KEY_SET.has(fsk) && fsv !== undefined && fsv !== null) {
                if (typeof fsv === 'string' && !fsv.trim()) continue;
                if (Array.isArray(fsv) && fsv.length === 0) continue;
                hasPatchPayload = true;
                inspectPatchValue(fsv, fsk, depth + 2, false);
              } else if (typeof fsv === 'string' && fsv.trim()) {
                nonMetaStringValues.add(fsv.trim());
              } else if (isPlainObj(fsv) || Array.isArray(fsv)) {
                inspectNode(fsv, depth + 2);
              }
            }
          }
          for (const [pk, pv] of Object.entries(v)) {
            if (pk === 'fileSystem' || pk === 'filesystem' || pk === 'file_system') continue;
            if (PATCH_PAYLOAD_KEY_SET.has(pk) && pv !== undefined && pv !== null) {
              if (typeof pv === 'string' && !pv.trim()) continue;
              if (Array.isArray(pv) && pv.length === 0) continue;
              hasPatchPayload = true;
              inspectPatchValue(pv, pk, depth + 1, false);
            } else if (typeof pv === 'string' && pv.trim()) {
              nonMetaStringValues.add(pv.trim());
            } else if (isPlainObj(pv) || Array.isArray(pv)) {
              inspectNode(pv, depth + 1);
            }
          }
          continue;
        }
        if (typeof v === 'string' && v.trim()) {
          nonMetaStringValues.add(v.trim());
        } else if (isPlainObj(v) || Array.isArray(v)) {
          inspectNode(v, depth + 1);
        }
      }
    };
    inspectNode(input.rawInput, 0);
  }

  if (unverifiableReason) {
    return `Blocked write under readOnlyWorkspaceRoots: ${unverifiableReason}`;
  }

  const isPureReadOnlyPermGrant =
    input.kind === 'permissions'
    && hasReadPerm
    && !hasWritePerm
    && input.carriesWritePayload !== true
    && !hasPatchPayload;

  const explicitTargets: string[] = [...explicitWritePermPaths];
  for (const pt of explicitPatchTargets) {
    if (!explicitTargets.includes(pt)) explicitTargets.push(pt);
  }
  for (const rawTarget of input.targetPaths ?? []) {
    if (typeof rawTarget !== 'string') continue;
    if (rawTarget.includes('\0')) {
      return `Blocked ${input.toolName}: target path contains NUL byte under readOnlyWorkspaceRoots`;
    }
    const trimmed = rawTarget.trim();
    if (!trimmed) continue;
    const suppressedByCwdMeta = cwdMetaValues.has(trimmed) && !nonMetaStringValues.has(trimmed);
    const suppressedByReadPerm =
      isPureReadOnlyPermGrant && readPermValues.has(trimmed) && !nonMetaStringValues.has(trimmed);
    if (suppressedByCwdMeta || suppressedByReadPerm) {
      continue;
    }
    if (!explicitTargets.includes(trimmed)) explicitTargets.push(trimmed);
  }

  for (const target of explicitTargets) {
    if (target.includes('\0')) {
      return `Blocked ${input.toolName}: target path contains NUL byte under readOnlyWorkspaceRoots`;
    }
    const forms = expandCandidatePathForms(target, homeDir);
    for (const form of forms) {
      for (const baseDir of baseDirs) {
        if (isPathWithinAnyBindRoot(form, anchoredRoRoots, baseDir, wsAbs)) {
          return `Blocked ${input.toolName}: target "${target}" is inside readOnlyWorkspaceRoots`;
        }
      }
    }
  }

  // If no explicit write targets were named, allow pure read-only permissions grants,
  // otherwise fail closed when the working directory itself is inside readOnlyWorkspaceRoots.
  if (explicitTargets.length === 0) {
    if (!isPureReadOnlyPermGrant) {
      for (const baseDir of baseDirs) {
        if (isPathWithinAnyBindRoot(baseDir, anchoredRoRoots, wsAbs, wsAbs)) {
          return `Blocked ${input.toolName}: working directory "${baseDir}" is inside readOnlyWorkspaceRoots`;
        }
      }
    }
  }

  return undefined;
}
