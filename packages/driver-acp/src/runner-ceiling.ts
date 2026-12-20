import { homedir } from 'node:os';
import { isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasRawInputCommandPayload, resolvePathPreservingSymlinksBeforeDotDot } from '@goodvibes/driver-core';
export { hasRawInputCommandPayload };

/**
 * Deterministic ACP Runner Ceiling lifted from `main@0793f5bee:platform/acp/runner-ceiling.ts`:
 * Enforces `(tools: string[], writeScope?: string[], workingDirectory: string)` BEFORE
 * consulting Jev or the owner:
 * - Maps ACP `toolCall.kind` -> required GoodVibes tool families (`ACP_KIND_TOOLS`)
 * - Refuses disallowed tool families when `task.tools` is non-empty
 * - When `task.writeScope` is non-empty:
 *   - Canonicalizes every `writeScope` root via `resolvePathThroughSymlinks` (fails closed on error)
 *   - Unconditionally refuses `execute` and unknown kinds (arbitrary shell commands can write anywhere)
 *   - For `edit` | `delete` | `move`: extracts ALL target paths from `locations[]` AND all 23 `rawInput`
 *     path keys (honoring nested `working_dir`/`cwd`), rejecting non-plain objects, unverifiable locations,
 *     `~otheruser/...`, non-`file://` URI schemes, missing paths, or any path escaping every `writeScope` root.
 */

export const ACP_KIND_TOOLS: Readonly<Record<string, readonly string[]>> = {
  read: ['read'],
  search: ['find', 'read'],
  fetch: ['fetch'],
  edit: ['edit', 'write'],
  delete: ['write', 'edit'],
  move: ['write', 'edit'],
  execute: ['exec'],
  think: [],
};

export const ACP_PATH_INPUT_KEYS: readonly string[] = [
  'path',
  'file',
  'target',
  'file_path',
  'filePath',
  'filepath',
  'source',
  'src',
  'destination',
  'dest',
  'from',
  'to',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'target_path',
  'targetPath',
  'notebook_path',
  'notebookPath',
  'uri',
  'fileUri',
  'file_uri',
  'directory',
  'dir',
  'folder',
  'root',
  'basePath',
  'base_path',
  'grantRoot',
  'grant_root',
];

export interface AcpRunnerCeilingTask {
  readonly tools?: readonly string[] | undefined;
  readonly writeScope?: readonly string[] | undefined;
  readonly workingDirectory: string;
}

export interface AcpToolCallCeilingInput {
  readonly kind?: string | undefined;
  readonly title?: string | undefined;
  readonly locations?: readonly unknown[] | undefined;
  readonly rawInput?: unknown;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

const ACP_WRITE_PAYLOAD_KEYS = ['edits', 'file_ops', 'notebook_operations', 'file_changes', 'fileChanges'] as const;
const ACP_PATCH_PAYLOAD_KEYS = ['patch', 'patches', 'patchText', 'patch_text', 'unifiedDiff', 'unified_diff'] as const;
const ACP_PATCH_PAYLOAD_KEY_SET: ReadonlySet<string> = new Set(ACP_PATCH_PAYLOAD_KEYS);
const ACP_FS_PERM_KEYS = ['fileSystem', 'filesystem', 'file_system'] as const;

const isTripleStarHeader = (line: string): boolean => /^\*\*\*[ \t]/.test(line);
const isTripleMinusHeader = (line: string): boolean => /^---[ \t]/.test(line);
const isTriplePlusHeader = (line: string): boolean => /^\+\+\+[ \t]/.test(line);

function hasAcpPatchPayload(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (Array.isArray(val)) return val.length > 0;
  if (isPlainObject(val)) return true;
  if (typeof val === 'string') return val.trim().length > 0;
  return true;
}

const STRICT_ISO_DIFF_TIMESTAMP_RE =
  /\s+\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}|[A-Z]{2,5}))?)?$/;
const STRICT_CTIME_DIFF_TIMESTAMP_RE =
  /\s+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec))\s+(?:\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+\d{4}|\d{4}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:\s+(?:[A-Z]{2,5}|[+-]\d{2}:?\d{2}))?$/i;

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

function stripStrictDiffTimestamp(candidate: string): string {
  return candidate
    .replace(STRICT_ISO_DIFF_TIMESTAMP_RE, '')
    .replace(STRICT_CTIME_DIFF_TIMESTAMP_RE, '')
    .trim();
}

function isSafeDiffHeaderTabMetadata(afterTab: string): boolean {
  const trimmed = afterTab.trim();
  if (!trimmed) return true;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return true;
}

/**
 * Deterministically extract all target file paths referenced by a patch string
 * (`apply_patch` headers, `diff --git`, `rename`/`copy`, and unified diff `---`/`+++` headers).
 * Fails closed whenever a non-empty patch cannot be deterministically parsed to explicit paths.
 */
function extractPatchTargetPaths(
  patchText: string,
): { readonly ok: true; readonly paths: readonly string[] } | { readonly ok: false; readonly reason: string } {
  if (patchText.includes('\0')) {
    return { ok: false, reason: 'NUL byte in patch payload' };
  }
  const normalized = patchText.replace(/\r\n/g, '\n');
  const trimmed = normalized.trim();
  if (!trimmed) {
    return { ok: true, paths: [] };
  }
  const lines = normalized.split('\n');
  const paths: string[] = [];
  const addPath = (raw: string, allowStrictTimestamp = false): string | null => {
    const cleaned = raw.trim();
    if (!cleaned) return 'empty target path in patch header';
    if (/[\x00-\x1f\x7f]/.test(cleaned)) {
      return 'control character in patch header path';
    }
    if (cleaned.includes('"')) {
      return `quoted/ambiguous path "${cleaned.slice(0, 80)}" in patch header`;
    }
    const strippedTs = allowStrictTimestamp ? stripStrictDiffTimestamp(cleaned) : cleaned;
    if (!strippedTs) return 'empty target path in patch header';
    if (/\s/.test(strippedTs) && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(strippedTs)) {
      return `ambiguous whitespace traversal "${strippedTs.slice(0, 80)}" in patch header`;
    }
    if (!paths.includes(strippedTs)) paths.push(strippedTs);
    return null;
  };
  const parseDiffTargets = (
    rawField: string,
    opts?: {
      readonly stripPrefix?: 'a/' | 'b/' | 'ab/' | undefined;
      readonly allowDiffMeta?: boolean | undefined;
      readonly allowDevNull?: boolean | undefined;
    },
  ): readonly string[] | null | { readonly err: string } => {
    const stripPrefix = opts?.stripPrefix;
    const allowDiffMeta = opts?.allowDiffMeta === true;
    const allowDevNull = opts?.allowDevNull === true;

    let target = rawField.trim();
    if (!target) return { err: 'empty diff file header' };

    if (allowDiffMeta) {
      const tabIdx = target.indexOf('\t');
      if (tabIdx !== -1) {
        const afterTab = target.slice(tabIdx + 1);
        if (!isSafeDiffHeaderTabMetadata(afterTab)) {
          return { err: `suspicious tab-delimited suffix in diff header "${target.slice(0, 80)}"` };
        }
        target = target.slice(0, tabIdx).trim();
      }
    }

    if (!target) return { err: 'empty diff file header' };
    if (/[\x00-\x1f\x7f]/.test(target)) {
      return { err: 'control character in diff header path' };
    }
    if (target.includes('"')) {
      return { err: `quoted/ambiguous diff path "${target.slice(0, 80)}"` };
    }
    const strippedTs = allowDiffMeta ? stripStrictDiffTimestamp(target) : target;
    if (!strippedTs) return { err: 'empty diff file header' };
    if (allowDevNull && strippedTs === '/dev/null') return null;

    const matchesPrefix =
      stripPrefix === 'ab/'
        ? strippedTs.startsWith('a/') || strippedTs.startsWith('b/')
        : Boolean(stripPrefix && strippedTs.startsWith(stripPrefix));
    if (matchesPrefix) {
      const stripped = strippedTs.slice(2).trim();
      if (!stripped) return { err: `empty diff path after "${strippedTs.slice(0, 2)}" prefix` };
      // If `..` appears after `a/`/`b/`, check BOTH `-p1` stripped AND `-p0` unstripped interpretations.
      return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(strippedTs) ? [stripped, strippedTs] : [stripped];
    }
    return [strippedTs];
  };
  const addDiffTargets = (targets: readonly string[] | null): string | null => {
    if (!targets) return null;
    for (const t of targets) {
      const err = addPath(t, false);
      if (err) return err;
    }
    return null;
  };

  let sawApplyPatchHeader = false;
  let inApplyPatchHunk = false;
  const standalonePlusMinusLines: Array<{ readonly kind: 'minus' | 'plus'; readonly rest: string }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^GIT binary patch\b/.test(line) || /^Binary files[ \t]/.test(line)) {
      return { ok: false, reason: 'unverifiable binary patch payload under writeScope' };
    }
    if (/^\*\*\* (?:Begin Patch|End Patch|End of File)\s*$/.test(line)) {
      inApplyPatchHunk = false;
      continue;
    }
    const applyMatch = /^\*\*\* (?:Update File|Add File|Delete File|Move to):(.*)$/.exec(line);
    if (applyMatch) {
      sawApplyPatchHeader = true;
      inApplyPatchHunk = false;
      const err = addPath(applyMatch[1] ?? '', false);
      if (err) return { ok: false, reason: err };
      continue;
    }
    if (sawApplyPatchHeader && line.startsWith('@@')) {
      inApplyPatchHunk = true;
      continue;
    }
    if (/^\*\*\* \d+(?:,\d+)? \*{4}\s*$/.test(line)) {
      continue;
    }
    if (isTripleStarHeader(line)) {
      const oldTargets = parseDiffTargets(line.slice(4), { stripPrefix: 'a/', allowDiffMeta: true, allowDevNull: true });
      if (oldTargets && 'err' in oldTargets) return { ok: false, reason: oldTargets.err };
      const errOld = addDiffTargets(oldTargets);
      if (errOld) return { ok: false, reason: errOld };
      const nextLine = lines[i + 1];
      if (nextLine !== undefined && isTripleMinusHeader(nextLine)) {
        const newTargets = parseDiffTargets(nextLine.slice(4), { stripPrefix: 'b/', allowDiffMeta: true, allowDevNull: true });
        if (newTargets && 'err' in newTargets) return { ok: false, reason: newTargets.err };
        if (oldTargets === null && newTargets === null) {
          return { ok: false, reason: 'unverifiable context diff targeting only /dev/null' };
        }
        const errNew = addDiffTargets(newTargets);
        if (errNew) return { ok: false, reason: errNew };
        i += 1;
      }
      continue;
    }
    const indexMatch = /^Index:(.*)$/i.exec(line);
    if (indexMatch) {
      const idxTargets = parseDiffTargets(indexMatch[1] ?? '', { allowDiffMeta: false, allowDevNull: false });
      if (idxTargets && 'err' in idxTargets) return { ok: false, reason: idxTargets.err };
      if (idxTargets === null) {
        return { ok: false, reason: 'unverifiable Index: /dev/null patch header' };
      }
      const err = addDiffTargets(idxTargets);
      if (err) return { ok: false, reason: err };
      continue;
    }
    if (/^diff --git[ \t]/.test(line)) {
      const rest = line.slice('diff --git '.length);
      const gitMatch = /^a\/(\S+)[ \t]+b\/(\S+)$/.exec(rest);
      if (!gitMatch) {
        return { ok: false, reason: `unverifiable "diff --git" header "${line.slice(0, 80)}"` };
      }
      const errA = addPath(gitMatch[1]!, false);
      if (errA) return { ok: false, reason: errA };
      const errB = addPath(gitMatch[2]!, false);
      if (errB) return { ok: false, reason: errB };
      continue;
    }
    const renameMatch = /^(?:rename|copy)[ \t]+(?:from|to)[ \t]+(.+)$/.exec(line);
    if (renameMatch) {
      const err = addPath(renameMatch[1]!, false);
      if (err) return { ok: false, reason: err };
      continue;
    }
    if (isTripleMinusHeader(line)) {
      const nextLine = lines[i + 1];
      if (nextLine !== undefined && isTriplePlusHeader(nextLine)) {
        const oldTargets = parseDiffTargets(line.slice(4), { stripPrefix: 'a/', allowDiffMeta: true, allowDevNull: true });
        if (oldTargets && 'err' in oldTargets) return { ok: false, reason: oldTargets.err };
        const newTargets = parseDiffTargets(nextLine.slice(4), { stripPrefix: 'b/', allowDiffMeta: true, allowDevNull: true });
        if (newTargets && 'err' in newTargets) return { ok: false, reason: newTargets.err };
        if (oldTargets === null && newTargets === null) {
          return { ok: false, reason: 'unverifiable unified diff targeting only /dev/null' };
        }
        const errOld = addDiffTargets(oldTargets);
        if (errOld) return { ok: false, reason: errOld };
        const errNew = addDiffTargets(newTargets);
        if (errNew) return { ok: false, reason: errNew };
        i += 1;
        continue;
      }
      if (nextLine !== undefined && /^\*{15}\s*$/.test(nextLine)) {
        const ctxTargets = parseDiffTargets(line.slice(4), { stripPrefix: 'ab/', allowDiffMeta: true, allowDevNull: true });
        if (ctxTargets && 'err' in ctxTargets) return { ok: false, reason: ctxTargets.err };
        const err = addDiffTargets(ctxTargets);
        if (err) return { ok: false, reason: err };
        continue;
      }
      if (!sawApplyPatchHeader || !inApplyPatchHunk) {
        standalonePlusMinusLines.push({ kind: 'minus', rest: line.slice(4) });
      }
      continue;
    }
    if (isTriplePlusHeader(line) && (!sawApplyPatchHeader || !inApplyPatchHunk)) {
      standalonePlusMinusLines.push({ kind: 'plus', rest: line.slice(4) });
    }
  }

  for (const entry of standalonePlusMinusLines) {
    const stripPrefix = entry.kind === 'minus' ? 'a/' : 'b/';
    const targets = parseDiffTargets(entry.rest, { stripPrefix, allowDiffMeta: true, allowDevNull: true });
    if (targets && 'err' in targets) return { ok: false, reason: targets.err };
    const err = addDiffTargets(targets);
    if (err) return { ok: false, reason: err };
  }

  if (paths.length === 0) {
    return { ok: false, reason: 'unverifiable patch payload lacking recognizable target file headers' };
  }
  return { ok: true, paths };
}

/**
 * Detect whether an ACP `toolCall.rawInput` carries write-granting or file-mutating payloads
 * (`permissions.fileSystem.write`, `permissions.filesystem.write`, `permissions.file_system.write`,
 * `edits`, `file_ops`, `notebook_operations`, `file_changes`, `fileChanges`, patch payloads,
 * deeply nested containers beyond depth 4, or malformed `permissions` containers) so read/think/
 * search/fetch/execute tool calls can NEVER smuggle filesystem writes past `tools`, `writeScope`,
 * `plan` mode, or the non-owner read-only boundary.
 */
export function hasRawInputWritePayload(rawInput: unknown): boolean {
  if (!isPlainObject(rawInput)) return false;
  const checkNode = (node: unknown, depth: number): boolean => {
    if (node === null || node === undefined) return false;
    if (depth > 4) {
      return isPlainObject(node) || Array.isArray(node);
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (checkNode(item, depth + 1)) return true;
      }
      return false;
    }
    if (!isPlainObject(node)) return false;
    if (Object.hasOwn(node, 'permissions') && node['permissions'] !== undefined && node['permissions'] !== null) {
      const perms = node['permissions'];
      if (!isPlainObject(perms)) return true;
      for (const fsKey of ACP_FS_PERM_KEYS) {
        if (!Object.hasOwn(perms, fsKey) || perms[fsKey] === undefined || perms[fsKey] === null) continue;
        const fsPerm = perms[fsKey];
        if (!isPlainObject(fsPerm)) return true;
        if (Object.hasOwn(fsPerm, 'write') && fsPerm['write'] !== undefined && fsPerm['write'] !== null) {
          const writeVal = fsPerm['write'];
          if (!Array.isArray(writeVal) || writeVal.length > 0) return true;
        }
      }
    }
    for (const wk of ACP_WRITE_PAYLOAD_KEYS) {
      if (Object.hasOwn(node, wk) && node[wk] !== undefined && node[wk] !== null) {
        const v = node[wk];
        if (!Array.isArray(v) || v.length > 0) return true;
      }
    }
    for (const pk of ACP_PATCH_PAYLOAD_KEYS) {
      if (Object.hasOwn(node, pk) && hasAcpPatchPayload(node[pk])) return true;
    }
    for (const val of Object.values(node)) {
      if ((isPlainObject(val) || Array.isArray(val)) && checkNode(val, depth + 1)) {
        return true;
      }
    }
    return false;
  };
  return checkNode(rawInput, 0);
}

function joinRawPath(base: string, tail: string): string {
  if (!tail) return base;
  if (isAbsolute(tail)) return tail;
  if (base.endsWith('/') || (process.platform === 'win32' && base.endsWith('\\'))) {
    return `${base}${tail}`;
  }
  return `${base}${sep}${tail}`;
}

function parseCeilingPath(raw: string, baseDir: string): { readonly ok: true; readonly resolved: string } | { readonly ok: false; readonly reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'Empty target path' };
  if (/^~[^/]/.test(trimmed)) {
    return { ok: false, reason: `Unsupported tilde-user path "${trimmed}"` };
  }
  if (/^file:/i.test(trimmed)) {
    if (!/^file:\//i.test(trimmed)) {
      return { ok: false, reason: `Invalid file: URI "${trimmed}"` };
    }
    try {
      const fromUri = fileURLToPath(new URL(trimmed));
      const resolvedUrlPath = resolvePathPreservingSymlinksBeforeDotDot(fromUri);
      const withoutQueryOrHash = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
      const rawAuthorityStripped = withoutQueryOrHash.replace(/^file:\/\/(?:localhost)?/i, '').replace(/^file:/i, '');
      const decodedRawPath = decodeURIComponent(rawAuthorityStripped);
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodedRawPath)) {
        const resolvedRawPath = resolvePathPreservingSymlinksBeforeDotDot(decodedRawPath);
        if (resolvedRawPath !== resolvedUrlPath) {
          return { ok: false, reason: `Ambiguous file: URI with symlink traversal "${trimmed}"` };
        }
      }
      return { ok: true, resolved: resolvedUrlPath };
    } catch {
      return { ok: false, reason: `Invalid file: URI "${trimmed}"` };
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return { ok: false, reason: `Non-file URI scheme not allowed in writeScope: "${trimmed}"` };
  }
  let expanded = trimmed;
  if (trimmed === '~') {
    expanded = homedir();
  } else if (trimmed.startsWith('~/')) {
    expanded = joinRawPath(homedir(), trimmed.slice(2));
  }
  const rawCandidate = isAbsolute(expanded) ? expanded : joinRawPath(baseDir, expanded);
  try {
    return { ok: true, resolved: resolvePathPreservingSymlinksBeforeDotDot(rawCandidate) };
  } catch (err) {
    return { ok: false, reason: `Cannot canonicalize target path "${trimmed}": ${err instanceof Error ? err.message : String(err)}` };
  }
}

function withinAnyRoot(target: string, canonicalRoots: readonly string[]): boolean {
  for (const root of canonicalRoots) {
    const rel = relative(root, target);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function exceedsRawInputNestingDepth(rawInput: unknown, maxDepth = 4): boolean {
  if (!isPlainObject(rawInput)) return false;
  const check = (node: unknown, depth: number): boolean => {
    if (node === null || node === undefined) return false;
    if (depth > maxDepth) {
      return isPlainObject(node) || Array.isArray(node);
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        if (check(item, depth + 1)) return true;
      }
      return false;
    }
    if (!isPlainObject(node)) return false;
    for (const val of Object.values(node)) {
      if ((isPlainObject(val) || Array.isArray(val)) && check(val, depth + 1)) return true;
    }
    return false;
  };
  return check(rawInput, 0);
}

/**
 * Return a deterministic refusal reason if `toolCall` violates `task`'s tool or `writeScope` ceiling,
 * or `null` when allowed by the ceiling.
 */
export function runnerCeilingRefusal(
  task: AcpRunnerCeilingTask,
  toolCall: AcpToolCallCeilingInput,
): string | null {
  const hasToolsCeiling = Boolean(task.tools && task.tools.length > 0);
  const hasWriteScopeCeiling = Boolean(task.writeScope && task.writeScope.length > 0);
  if ((hasToolsCeiling || hasWriteScopeCeiling) && toolCall.rawInput !== undefined && !isPlainObject(toolCall.rawInput)) {
    return 'ACP runner ceiling failed closed: toolCall.rawInput must be a plain object';
  }
  if ((hasToolsCeiling || hasWriteScopeCeiling) && exceedsRawInputNestingDepth(toolCall.rawInput)) {
    return 'ACP runner ceiling failed closed: toolCall.rawInput nesting depth exceeded';
  }
  const rawKind = (toolCall.kind ?? '').trim().toLowerCase();
  const carriesCommandPayload = hasRawInputCommandPayload(toolCall.rawInput);
  const carriesWritePayload = hasRawInputWritePayload(toolCall.rawInput);

  // 1. Tool family ceiling: evaluate the UNION of required capability groups (declared `rawKind`
  //    PLUS any smuggled shell-command or write-mutation payload) so a smuggled payload can NEVER
  //    replace or downgrade the declared kind's ceiling (e.g., `fetch` + `edits` under `tools: ['edit']`).
  if (hasToolsCeiling) {
    const allowedSet = new Set(task.tools!.map((t) => t.trim().toLowerCase()));
    const rawNeeds = Object.hasOwn(ACP_KIND_TOOLS, rawKind) ? ACP_KIND_TOOLS[rawKind]! : ['exec'];
    const capabilityChecks: Array<{ readonly desc: string; readonly needs: readonly string[] }> = [];
    if (rawNeeds.length > 0) {
      capabilityChecks.push({ desc: toolCall.kind ?? 'unknown', needs: rawNeeds });
    }
    if (carriesCommandPayload) {
      capabilityChecks.push({
        desc: `${toolCall.kind ?? 'unknown'} (contains shell command)`,
        needs: ACP_KIND_TOOLS['execute']!,
      });
    }
    if (carriesWritePayload) {
      capabilityChecks.push({
        desc: `${toolCall.kind ?? 'unknown'} (contains write payload)`,
        needs: ACP_KIND_TOOLS['edit']!,
      });
    }
    for (const check of capabilityChecks) {
      if (!check.needs.some((n) => allowedSet.has(n))) {
        return `ACP runner ceiling refused kind "${check.desc}" (requires one of [${check.needs.join(', ')}]; allowed tools: [${task.tools!.join(', ')}])`;
      }
    }
  }

  // 2. Write scope ceiling
  if (!hasWriteScopeCeiling) {
    return null;
  }

  const canonicalRoots: string[] = [];
  for (const scopeEntry of task.writeScope!) {
    const parsedRoot = parseCeilingPath(scopeEntry, task.workingDirectory);
    if (!parsedRoot.ok) {
      return `ACP runner ceiling failed closed: invalid writeScope root (${parsedRoot.reason})`;
    }
    canonicalRoots.push(parsedRoot.resolved);
  }

  // Arbitrary execution (declared or smuggled command) or unknown kinds can write anywhere -> unconditionally refused under writeScope
  if (
    carriesCommandPayload
    || rawKind === 'execute'
    || !Object.hasOwn(ACP_KIND_TOOLS, rawKind)
  ) {
    return `ACP runner ceiling refused "${carriesCommandPayload ? `${toolCall.kind ?? 'unknown'} (contains shell command)` : (toolCall.kind ?? 'unknown')}" under active writeScope (arbitrary execution cannot be write-scoped)`;
  }

  // Read-only / non-writing kinds (without shell command or write payloads) are unaffected by writeScope
  if (
    !carriesWritePayload
    && (rawKind === 'read' || rawKind === 'search' || rawKind === 'fetch' || rawKind === 'think')
  ) {
    return null;
  }

  // For edit | delete | move: collect and verify ALL target paths across ALL declared base directories
  // (`task.workingDirectory` + EVERY `working_dir` / `cwd` / `workingDirectory` in `rawInput`)!
  const extractedPaths: Array<{ readonly raw: string; readonly baseDir: string }> = [];
  const allBaseDirs: string[] = [task.workingDirectory];
  const rawLocationEntries: string[] = [];

  const collectBaseDirs = (
    obj: Record<string, unknown>,
    parentBases: readonly string[],
    depth = 0,
  ): { readonly ok: true; readonly bases: readonly string[] } | { readonly ok: false; readonly err: string } => {
    const found: string[] = [];
    const inspectDirKeysOn = (targetObj: Record<string, unknown>, basesToResolve: readonly string[]): string | null => {
      for (const dirKey of ['working_dir', 'cwd', 'workingDirectory'] as const) {
        if (!Object.hasOwn(targetObj, dirKey) || targetObj[dirKey] === undefined) continue;
        const val = targetObj[dirKey];
        if (typeof val !== 'string' || !val.trim()) {
          return `ACP runner ceiling failed closed: non-string ${dirKey} in toolCall.rawInput`;
        }
        for (const parentBase of basesToResolve) {
          const parsedBase = parseCeilingPath(val, parentBase);
          if (!parsedBase.ok) {
            return `ACP runner ceiling failed closed: ${parsedBase.reason}`;
          }
          if (!found.includes(parsedBase.resolved)) found.push(parsedBase.resolved);
          if (!allBaseDirs.includes(parsedBase.resolved)) allBaseDirs.push(parsedBase.resolved);
        }
      }
      return null;
    };
    const visitNestedDirs = (node: unknown, basesToResolve: readonly string[], curDepth: number): string | null => {
      if (node === null || node === undefined) return null;
      if (curDepth > 4) {
        return (isPlainObject(node) || Array.isArray(node))
          ? 'ACP runner ceiling failed closed: toolCall.rawInput nesting depth exceeded'
          : null;
      }
      if (Array.isArray(node)) {
        for (const item of node) {
          const itemErr = visitNestedDirs(item, basesToResolve, curDepth + 1);
          if (itemErr) return itemErr;
        }
        return null;
      }
      if (!isPlainObject(node)) return null;
      const err = inspectDirKeysOn(node, basesToResolve);
      if (err) return err;
      const nextBases = found.length > 0 ? [...new Set([...basesToResolve, ...found])] : basesToResolve;
      for (const val of Object.values(node)) {
        if (isPlainObject(val) || Array.isArray(val)) {
          const subErr = visitNestedDirs(val, nextBases, curDepth + 1);
          if (subErr) return subErr;
        }
      }
      return null;
    };
    const ownErr = inspectDirKeysOn(obj, parentBases);
    if (ownErr) return { ok: false, err: ownErr };
    const ownPlusParent = found.length > 0 ? [...new Set([...parentBases, ...found])] : parentBases;
    // Also back-resolve sibling relative paths against ANY nested container's `working_dir`/`cwd`/`workingDirectory`
    for (const val of Object.values(obj)) {
      if (isPlainObject(val) || Array.isArray(val)) {
        const nestedErr = visitNestedDirs(val, ownPlusParent, depth + 1);
        if (nestedErr) return { ok: false, err: nestedErr };
      }
    }
    return { ok: true, bases: found.length > 0 ? [...new Set([...parentBases, ...found])] : parentBases };
  };

  if (toolCall.locations !== undefined) {
    if (!Array.isArray(toolCall.locations)) {
      return 'ACP runner ceiling failed closed: locations must be an array';
    }
    for (const loc of toolCall.locations) {
      if (typeof loc === 'string' && loc.trim()) {
        rawLocationEntries.push(loc);
      } else if (isPlainObject(loc)) {
        const hasPath = Object.hasOwn(loc, 'path') && loc['path'] !== undefined;
        const hasUri = Object.hasOwn(loc, 'uri') && loc['uri'] !== undefined;
        let foundAny = false;
        if (hasPath) {
          if (typeof loc['path'] !== 'string' || !loc['path'].trim()) {
            return 'ACP runner ceiling failed closed: invalid location.path';
          }
          rawLocationEntries.push(loc['path']);
          foundAny = true;
        }
        if (hasUri) {
          if (typeof loc['uri'] !== 'string' || !loc['uri'].trim()) {
            return 'ACP runner ceiling failed closed: invalid location.uri';
          }
          rawLocationEntries.push(loc['uri']);
          foundAny = true;
        }
        if (!foundAny) {
          return 'ACP runner ceiling failed closed: unverifiable entry in toolCall.locations';
        }
      } else {
        return 'ACP runner ceiling failed closed: unverifiable entry in toolCall.locations';
      }
    }
  }

  const STRUCTURED_PATH_LIST_KEYS = new Set([
    'edits',
    'file_ops',
    'notebook_operations',
    'file_changes',
    'fileChanges',
    'locations',
    'files',
    'paths',
    'targets',
    'targetPaths',
    'target_paths',
    'directories',
    'dirs',
  ]);

  if (toolCall.rawInput !== undefined) {
    if (!isPlainObject(toolCall.rawInput)) {
      return 'ACP runner ceiling failed closed: toolCall.rawInput must be a plain object';
    }

    const inspectArray = (
      arr: readonly unknown[],
      baseDirs: readonly string[],
      depth: number,
      requireAtLeastOne: boolean,
      listKey: string,
    ): { readonly err: string | null; readonly count: number } => {
      if (depth > 4) {
        return { err: 'ACP runner ceiling failed closed: toolCall.rawInput nesting depth exceeded', count: 0 };
      }
      let total = 0;
      for (const item of arr) {
        if (typeof item === 'string') {
          if (requireAtLeastOne) {
            if (!item.trim()) {
              return { err: `ACP runner ceiling failed closed: empty path entry in "${listKey}"`, count: total };
            }
            for (const b of baseDirs) extractedPaths.push({ raw: item, baseDir: b });
            total += 1;
          }
        } else if (isPlainObject(item)) {
          const sub = inspectObject(item, baseDirs, depth + 1);
          if (sub.err) return sub;
          if (requireAtLeastOne && sub.count === 0) {
            return { err: `ACP runner ceiling failed closed: unverifiable entry lacking path in "${listKey}"`, count: total };
          }
          total += sub.count;
        } else if (Array.isArray(item)) {
          const sub = inspectArray(item, baseDirs, depth + 1, requireAtLeastOne, listKey);
          if (sub.err) return sub;
          total += sub.count;
        } else if (requireAtLeastOne) {
          return { err: `ACP runner ceiling failed closed: unverifiable non-object entry in "${listKey}"`, count: total };
        }
      }
      return { err: null, count: total };
    };

    const inspectObject = (
      obj: Record<string, unknown>,
      parentBases: readonly string[],
      depth: number,
    ): { readonly err: string | null; readonly count: number } => {
      if (depth > 4) {
        return { err: 'ACP runner ceiling failed closed: toolCall.rawInput nesting depth exceeded', count: 0 };
      }
      const baseRes = collectBaseDirs(obj, parentBases, depth);
      if (!baseRes.ok) return { err: baseRes.err, count: 0 };
      const baseDirs = baseRes.bases;
      let count = 0;
      for (const [key, value] of Object.entries(obj)) {
        if (key === 'working_dir' || key === 'cwd' || key === 'workingDirectory') continue;
        if (ACP_PATCH_PAYLOAD_KEY_SET.has(key)) {
          if (value === undefined || value === null) continue;
          const inspectPatchValue = (
            pVal: unknown,
            pDepth: number,
          ): { readonly err: string | null; readonly count: number } => {
            if (pDepth > 4) {
              return { err: 'ACP runner ceiling failed closed: toolCall.rawInput nesting depth exceeded', count: 0 };
            }
            if (typeof pVal === 'string') {
              if (!pVal.trim()) return { err: null, count: 0 };
              const parsedPatch = extractPatchTargetPaths(pVal);
              if (!parsedPatch.ok) {
                return { err: `ACP runner ceiling failed closed: ${parsedPatch.reason} in "${key}"`, count: 0 };
              }
              let added = 0;
              for (const rawPath of parsedPatch.paths) {
                for (const b of baseDirs) extractedPaths.push({ raw: rawPath, baseDir: b });
                added += 1;
              }
              return { err: null, count: added };
            }
            const inspectPatchObject = (
              pObj: Record<string, unknown>,
              pDepth: number,
            ): { readonly err: string | null; readonly count: number } => {
              const sub = inspectObject(pObj, baseDirs, pDepth + 1);
              if (sub.err) return sub;
              let total = sub.count;
              const objBaseRes = collectBaseDirs(pObj, baseDirs, pDepth + 1);
              if (!objBaseRes.ok) return { err: objBaseRes.err, count: 0 };
              for (const textKey of NESTED_PATCH_TEXT_KEYS) {
                if (ACP_PATCH_PAYLOAD_KEY_SET.has(textKey)) continue;
                const tv = pObj[textKey];
                if (typeof tv === 'string' && tv.trim().length > 0) {
                  const parsedPatch = extractPatchTargetPaths(tv);
                  if (!parsedPatch.ok) {
                    return { err: `ACP runner ceiling failed closed: ${parsedPatch.reason} in "${key}.${textKey}"`, count: 0 };
                  }
                  for (const rawPath of parsedPatch.paths) {
                    for (const b of objBaseRes.bases) extractedPaths.push({ raw: rawPath, baseDir: b });
                    total += 1;
                  }
                }
              }
              if (total === 0) {
                return { err: `ACP runner ceiling failed closed: unverifiable object lacking path in "${key}"`, count: 0 };
              }
              return { err: null, count: total };
            };
            if (Array.isArray(pVal)) {
              let total = 0;
              for (const item of pVal) {
                if (typeof item === 'string') {
                  if (!item.trim()) {
                    return { err: `ACP runner ceiling failed closed: empty patch entry in "${key}"`, count: total };
                  }
                  const sub = inspectPatchValue(item, pDepth + 1);
                  if (sub.err) return sub;
                  if (sub.count === 0) {
                    return { err: `ACP runner ceiling failed closed: unverifiable patch entry in "${key}"`, count: total };
                  }
                  total += sub.count;
                } else if (isPlainObject(item)) {
                  const sub = inspectPatchObject(item, pDepth);
                  if (sub.err) return sub;
                  total += sub.count;
                } else if (Array.isArray(item)) {
                  const sub = inspectPatchValue(item, pDepth + 1);
                  if (sub.err) return sub;
                  total += sub.count;
                } else {
                  return { err: `ACP runner ceiling failed closed: unverifiable entry in "${key}"`, count: total };
                }
              }
              return { err: null, count: total };
            }
            if (isPlainObject(pVal)) {
              return inspectPatchObject(pVal, pDepth);
            }
            return { err: `ACP runner ceiling failed closed: unverifiable "${key}" field (${typeof pVal})`, count: 0 };
          };
          const patchRes = inspectPatchValue(value, depth + 1);
          if (patchRes.err) return patchRes;
          count += patchRes.count;
          continue;
        }
        if (ACP_PATH_INPUT_KEYS.includes(key)) {
          if (typeof value === 'string' && value.trim()) {
            for (const b of baseDirs) extractedPaths.push({ raw: value, baseDir: b });
            count += 1;
          } else if (value !== undefined && value !== null) {
            return { err: `ACP runner ceiling failed closed: non-string path field "${key}"`, count };
          }
        } else if (Array.isArray(value)) {
          if (
            key === 'paths'
            || key === 'files'
            || key === 'targets'
            || key === 'targetPaths'
            || key === 'target_paths'
            || key === 'directories'
            || key === 'dirs'
          ) {
            for (const item of value) {
              if (typeof item === 'string' && item.trim()) {
                for (const b of baseDirs) extractedPaths.push({ raw: item, baseDir: b });
                count += 1;
              } else if (isPlainObject(item)) {
                const sub = inspectObject(item, baseDirs, depth + 1);
                if (sub.err) return sub;
                if (sub.count === 0) {
                  return { err: `ACP runner ceiling failed closed: unverifiable entry lacking path in "${key}"`, count };
                }
                count += sub.count;
              } else {
                return { err: `ACP runner ceiling failed closed: unverifiable entry in "${key}"`, count };
              }
            }
          } else {
            const sub = inspectArray(value, baseDirs, depth + 1, STRUCTURED_PATH_LIST_KEYS.has(key), key);
            if (sub.err) return sub;
            count += sub.count;
          }
        } else if (isPlainObject(value)) {
          if (key === 'permissions') {
            for (const fsKey of ACP_FS_PERM_KEYS) {
              if (!Object.hasOwn(value, fsKey) || value[fsKey] === undefined || value[fsKey] === null) continue;
              const fsPerm = value[fsKey];
              if (!isPlainObject(fsPerm)) {
                return { err: `ACP runner ceiling failed closed: malformed permissions.${fsKey}`, count };
              }
              if (Object.hasOwn(fsPerm, 'write') && fsPerm['write'] !== undefined && fsPerm['write'] !== null) {
                const writeVal = fsPerm['write'];
                if (!Array.isArray(writeVal)) {
                  return { err: `ACP runner ceiling failed closed: non-array permissions.${fsKey}.write`, count };
                }
                const subWrite = inspectArray(writeVal, baseDirs, depth + 1, true, `permissions.${fsKey}.write`);
                if (subWrite.err) return subWrite;
                count += subWrite.count;
              }
            }
            const sub = inspectObject(value, baseDirs, depth + 1);
            if (sub.err) return sub;
            count += sub.count;
            continue;
          }
          if (key === 'notebook_operations') {
            const sub = inspectObject(value, baseDirs, depth + 1);
            if (sub.err) return sub;
            if (sub.count === 0) {
              return { err: 'ACP runner ceiling failed closed: unverifiable entry lacking path in "notebook_operations"', count };
            }
            count += sub.count;
            continue;
          }
          if (STRUCTURED_PATH_LIST_KEYS.has(key)) {
            return { err: `ACP runner ceiling failed closed: non-array structured path field "${key}"`, count };
          }
          const sub = inspectObject(value, baseDirs, depth + 1);
          if (sub.err) return sub;
          count += sub.count;
        } else if (key === 'permissions' && value !== undefined && value !== null) {
          return { err: 'ACP runner ceiling failed closed: malformed permissions field', count };
        } else if (STRUCTURED_PATH_LIST_KEYS.has(key) && value !== undefined && value !== null) {
          return { err: `ACP runner ceiling failed closed: non-array structured path field "${key}"`, count };
        }
      }
      return { err: null, count };
    };

    const rawRes = inspectObject(toolCall.rawInput, [task.workingDirectory], 0);
    if (rawRes.err) return rawRes.err;
  }

  // Resolve EVERY `toolCall.locations` entry against EVERY collected baseDir (task.workingDirectory + all rawInput working_dir/cwd)!
  for (const locRaw of rawLocationEntries) {
    for (const baseDir of allBaseDirs) {
      extractedPaths.push({ raw: locRaw, baseDir });
    }
  }

  if (extractedPaths.length === 0) {
    const writeKindLabel =
      rawKind === 'edit' || rawKind === 'delete' || rawKind === 'move'
        ? rawKind
        : `${rawKind || 'unknown'} (contains write payload)`;
    return `ACP runner ceiling failed closed: "${writeKindLabel}" tool call named zero target paths under writeScope`;
  }

  for (const entry of extractedPaths) {
    const parsed = parseCeilingPath(entry.raw, entry.baseDir);
    if (!parsed.ok) {
      return `ACP runner ceiling failed closed: ${parsed.reason}`;
    }
    if (!withinAnyRoot(parsed.resolved, canonicalRoots)) {
      return `ACP runner ceiling refused "${entry.raw}" (resolved "${parsed.resolved}"): outside writeScope [${canonicalRoots.join(', ')}]`;
    }
  }

  return null;
}
