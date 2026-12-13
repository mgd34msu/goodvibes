import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';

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

function parseCeilingPath(raw: string, baseDir: string): { readonly ok: true; readonly resolved: string } | { readonly ok: false; readonly reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'Empty target path' };
  if (/^~[^/]/.test(trimmed)) {
    return { ok: false, reason: `Unsupported tilde-user path "${trimmed}"` };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    if (!/^file:\/\//i.test(trimmed)) {
      return { ok: false, reason: `Non-file URI scheme not allowed in writeScope: "${trimmed}"` };
    }
    try {
      const fromUri = fileURLToPath(trimmed);
      return { ok: true, resolved: resolvePathThroughSymlinks(fromUri) };
    } catch {
      return { ok: false, reason: `Invalid file:// URI "${trimmed}"` };
    }
  }
  let expanded = trimmed;
  if (trimmed === '~') {
    expanded = homedir();
  } else if (trimmed.startsWith('~/')) {
    expanded = join(homedir(), trimmed.slice(2));
  }
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
  try {
    return { ok: true, resolved: resolvePathThroughSymlinks(abs) };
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

/**
 * Return a deterministic refusal reason if `toolCall` violates `task`'s tool or `writeScope` ceiling,
 * or `null` when allowed by the ceiling.
 */
export function runnerCeilingRefusal(
  task: AcpRunnerCeilingTask,
  toolCall: AcpToolCallCeilingInput,
): string | null {
  const normalizedKind = (toolCall.kind ?? '').trim().toLowerCase();
  const needs = Object.hasOwn(ACP_KIND_TOOLS, normalizedKind) ? ACP_KIND_TOOLS[normalizedKind]! : ['exec'];

  // 1. Tool family ceiling
  if (task.tools && task.tools.length > 0 && needs.length > 0) {
    const allowedSet = new Set(task.tools.map((t) => t.trim().toLowerCase()));
    const permitted = needs.some((n) => allowedSet.has(n));
    if (!permitted) {
      return `ACP runner ceiling refused kind "${toolCall.kind ?? 'unknown'}" (requires one of [${needs.join(', ')}]; allowed tools: [${task.tools.join(', ')}])`;
    }
  }

  // 2. Write scope ceiling
  if (!task.writeScope || task.writeScope.length === 0) {
    return null;
  }

  const canonicalRoots: string[] = [];
  for (const scopeEntry of task.writeScope) {
    const parsedRoot = parseCeilingPath(scopeEntry, task.workingDirectory);
    if (!parsedRoot.ok) {
      return `ACP runner ceiling failed closed: invalid writeScope root (${parsedRoot.reason})`;
    }
    canonicalRoots.push(parsedRoot.resolved);
  }

  // Read-only / non-writing kinds are unaffected by writeScope
  if (normalizedKind === 'read' || normalizedKind === 'search' || normalizedKind === 'fetch' || normalizedKind === 'think') {
    return null;
  }

  // Arbitrary execution or unknown kinds can write anywhere -> unconditionally refused under writeScope
  if (normalizedKind !== 'edit' && normalizedKind !== 'delete' && normalizedKind !== 'move') {
    return `ACP runner ceiling refused "${toolCall.kind ?? 'unknown'}" under active writeScope (arbitrary execution cannot be write-scoped)`;
  }

  // For edit | delete | move: collect and verify ALL target paths across ALL declared base directories
  // (`task.workingDirectory` + EVERY `working_dir` / `cwd` / `workingDirectory` in `rawInput`)!
  const extractedPaths: Array<{ readonly raw: string; readonly baseDir: string }> = [];
  const allBaseDirs: string[] = [task.workingDirectory];
  const rawLocationEntries: string[] = [];

  const collectBaseDirs = (
    obj: Record<string, unknown>,
    parentBases: readonly string[],
  ): { readonly ok: true; readonly bases: readonly string[] } | { readonly ok: false; readonly err: string } => {
    const found: string[] = [];
    for (const dirKey of ['working_dir', 'cwd', 'workingDirectory'] as const) {
      if (!Object.hasOwn(obj, dirKey) || obj[dirKey] === undefined) continue;
      const val = obj[dirKey];
      if (typeof val !== 'string' || !val.trim()) {
        return { ok: false, err: `ACP runner ceiling failed closed: non-string ${dirKey} in toolCall.rawInput` };
      }
      for (const parentBase of parentBases) {
        const parsedBase = parseCeilingPath(val, parentBase);
        if (!parsedBase.ok) {
          return { ok: false, err: `ACP runner ceiling failed closed: ${parsedBase.reason}` };
        }
        if (!found.includes(parsedBase.resolved)) found.push(parsedBase.resolved);
        if (!allBaseDirs.includes(parsedBase.resolved)) allBaseDirs.push(parsedBase.resolved);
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
      const baseRes = collectBaseDirs(obj, parentBases);
      if (!baseRes.ok) return { err: baseRes.err, count: 0 };
      const baseDirs = baseRes.bases;
      let count = 0;
      for (const [key, value] of Object.entries(obj)) {
        if (key === 'working_dir' || key === 'cwd' || key === 'workingDirectory') continue;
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
    return `ACP runner ceiling failed closed: "${normalizedKind}" tool call named zero target paths under writeScope`;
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
