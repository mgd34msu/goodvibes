import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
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
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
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
  const needs = normalizedKind in ACP_KIND_TOOLS ? ACP_KIND_TOOLS[normalizedKind]! : ['exec'];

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

  // For edit | delete | move: collect and verify ALL target paths
  const extractedPaths: Array<{ readonly raw: string; readonly baseDir: string }> = [];

  if (toolCall.locations !== undefined) {
    if (!Array.isArray(toolCall.locations)) {
      return 'ACP runner ceiling failed closed: locations must be an array';
    }
    for (const loc of toolCall.locations) {
      if (typeof loc === 'string' && loc.trim()) {
        extractedPaths.push({ raw: loc, baseDir: task.workingDirectory });
      } else if (isPlainObject(loc)) {
        const hasPath = loc['path'] !== undefined;
        const hasUri = loc['uri'] !== undefined;
        let foundAny = false;
        if (hasPath) {
          if (typeof loc['path'] !== 'string' || !loc['path'].trim()) {
            return 'ACP runner ceiling failed closed: invalid location.path';
          }
          extractedPaths.push({ raw: loc['path'], baseDir: task.workingDirectory });
          foundAny = true;
        }
        if (hasUri) {
          if (typeof loc['uri'] !== 'string' || !loc['uri'].trim()) {
            return 'ACP runner ceiling failed closed: invalid location.uri';
          }
          extractedPaths.push({ raw: loc['uri'], baseDir: task.workingDirectory });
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

  if (toolCall.rawInput !== undefined) {
    if (!isPlainObject(toolCall.rawInput)) {
      return 'ACP runner ceiling failed closed: toolCall.rawInput must be a plain object';
    }

    const resolveEffectiveBase = (obj: Record<string, unknown>, parentBase: string): { readonly ok: true; readonly base: string } | { readonly ok: false; readonly err: string } => {
      const rawCwd = obj['cwd'] ?? obj['working_dir'] ?? obj['workingDirectory'];
      if (rawCwd === undefined) return { ok: true, base: parentBase };
      if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
        return { ok: false, err: 'ACP runner ceiling failed closed: non-string working_dir/cwd in toolCall.rawInput' };
      }
      const parsedBase = parseCeilingPath(rawCwd, parentBase);
      if (!parsedBase.ok) {
        return { ok: false, err: `ACP runner ceiling failed closed: ${parsedBase.reason}` };
      }
      return { ok: true, base: parsedBase.resolved };
    };

    const inspectArray = (arr: readonly unknown[], baseDir: string, depth: number): string | null => {
      if (depth > 4) {
        return 'ACP runner ceiling failed closed: toolCall.rawInput nesting depth exceeded';
      }
      for (const item of arr) {
        if (isPlainObject(item)) {
          const subErr = inspectObject(item, baseDir, depth + 1);
          if (subErr) return subErr;
        } else if (Array.isArray(item)) {
          const subErr = inspectArray(item, baseDir, depth + 1);
          if (subErr) return subErr;
        }
      }
      return null;
    };

    const inspectObject = (obj: Record<string, unknown>, parentBase: string, depth: number): string | null => {
      if (depth > 4) {
        return 'ACP runner ceiling failed closed: toolCall.rawInput nesting depth exceeded';
      }
      const baseRes = resolveEffectiveBase(obj, parentBase);
      if (!baseRes.ok) return baseRes.err;
      const baseDir = baseRes.base;
      for (const [key, value] of Object.entries(obj)) {
        if (ACP_PATH_INPUT_KEYS.includes(key)) {
          if (typeof value === 'string' && value.trim()) {
            extractedPaths.push({ raw: value, baseDir });
          } else if (value !== undefined && value !== null) {
            return `ACP runner ceiling failed closed: non-string path field "${key}"`;
          }
        } else if (Array.isArray(value)) {
          if (key === 'paths' || key === 'files' || key === 'targets') {
            for (const item of value) {
              if (typeof item === 'string' && item.trim()) {
                extractedPaths.push({ raw: item, baseDir });
              } else {
                return `ACP runner ceiling failed closed: non-string entry in "${key}"`;
              }
            }
          } else {
            const subErr = inspectArray(value, baseDir, depth + 1);
            if (subErr) return subErr;
          }
        } else if (isPlainObject(value)) {
          const subErr = inspectObject(value, baseDir, depth + 1);
          if (subErr) return subErr;
        }
      }
      return null;
    };

    const rawErr = inspectObject(toolCall.rawInput, task.workingDirectory, 0);
    if (rawErr) return rawErr;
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
