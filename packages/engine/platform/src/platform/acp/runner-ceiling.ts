import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SubagentTask } from './protocol.js';
import { canonicalProspectivePath } from '../utils/path-safety.js';
import { extractPathArgs } from '../runtime/permissions/rules/path-scope.js';

/**
 * The runner ceiling an ACP subagent is held to. The subagent runs its own
 * tools, so the one place this side decides is its permission ask: a tool call
 * outside the ceiling is answered with a refusal before the owner or Jev is
 * asked. Code decides it from the call's declared kind and paths; no model.
 */

/** The runner tool each ACP tool kind needs; `think` needs none. Any other kind is treated as a command. */
const ACP_KIND_TOOLS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['read', ['read']],
  ['search', ['find', 'read']],
  ['fetch', ['fetch']],
  ['edit', ['edit', 'write']],
  ['delete', ['write', 'edit']],
  ['move', ['write', 'edit']],
  ['execute', ['exec']],
  ['think', []],
]);

const PATH_WRITING_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);

const RAW_INPUT_PATH_KEYS: readonly string[] = [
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

/** The fields of an ACP tool call the ceiling reads. */
export interface RunnerToolCallLike {
  readonly kind?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly locations?: readonly { readonly path: string }[] | null | undefined;
  readonly rawInput?: unknown;
}

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function extractEntryPathStrings(
  entry: Record<string, unknown>,
  label: string,
  opts?: { readonly requireAtLeastOne?: boolean | undefined },
): { readonly ok: true; readonly values: string[] } | { readonly ok: false; readonly reason: string } {
  const values: string[] = [];
  for (const key of RAW_INPUT_PATH_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(entry, key)) continue;
    const value = entry[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || value.trim().length === 0) {
      return { ok: false, reason: `${label}.${key} is not a verifiable path string` };
    }
    values.push(value);
  }
  if (opts?.requireAtLeastOne && values.length === 0) {
    return { ok: false, reason: `${label} contains an entry without a verifiable path string` };
  }
  return { ok: true, values };
}

const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const FILE_URI_RE = /^file:\/\//i;

function resolveFileOpPath(rawBaseDir: string | undefined, value: string): string | null {
  const trimmed = value.trim();
  if (
    rawBaseDir === undefined
    || trimmed.startsWith('~')
    || URI_SCHEME_RE.test(trimmed)
    || isAbsolute(trimmed)
  ) {
    return value;
  }
  let dir = rawBaseDir.trim();
  if (FILE_URI_RE.test(dir)) {
    try {
      dir = fileURLToPath(dir);
    } catch {
      return null;
    }
  } else if (URI_SCHEME_RE.test(dir)) {
    return null;
  } else if (dir.startsWith('~')) {
    const expandedDir = expandTildePath(dir);
    if (expandedDir === null) return null;
    dir = expandedDir;
  }
  return isAbsolute(dir) ? resolve(dir, trimmed) : join(dir, trimmed);
}

interface ExtractedRawInputPaths {
  readonly ok: true;
  readonly paths: string[];
  readonly baseDirs: string[];
}

function extractRawInputPaths(rawInput: unknown): ExtractedRawInputPaths | { readonly ok: false; readonly reason: string } {
  if (rawInput === undefined || rawInput === null) return { ok: true, paths: [], baseDirs: [] };
  if (!isPlainObject(rawInput)) {
    return { ok: false, reason: 'rawInput is not a plain object, so its target paths cannot be verified' };
  }
  const paths: string[] = [...extractPathArgs(rawInput)];
  const seen = new Set(paths);
  const add = (value: string): void => {
    if (!seen.has(value)) {
      seen.add(value);
      paths.push(value);
    }
  };
  const baseDirs: string[] = [];
  const seenBaseDirs = new Set<string>();
  let rawWorkingDir: string | undefined;
  for (const baseKey of ['working_dir', 'cwd'] as const) {
    if (!Object.prototype.hasOwnProperty.call(rawInput, baseKey)) continue;
    const value = rawInput[baseKey];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || value.trim().length === 0) {
      return { ok: false, reason: `rawInput.${baseKey} is not a verifiable path string` };
    }
    const trimmed = value.trim();
    if (baseKey === 'working_dir') rawWorkingDir = trimmed;
    if (!seenBaseDirs.has(trimmed)) {
      seenBaseDirs.add(trimmed);
      baseDirs.push(trimmed);
    }
    add(trimmed);
  }
  const addWithBaseDirs = (
    value: string,
    opts?: { readonly keepRaw?: boolean | undefined },
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
    if (opts?.keepRaw !== false) {
      add(value);
    }
    for (const baseDir of baseDirs) {
      const resolved = resolveFileOpPath(baseDir, value);
      if (resolved === null) {
        return { ok: false, reason: `could not resolve path (${value}) against base directory (${baseDir})` };
      }
      add(resolved);
    }
    return { ok: true };
  };
  for (const key of RAW_INPUT_PATH_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(rawInput, key)) continue;
    const value = rawInput[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || value.trim().length === 0) {
      return { ok: false, reason: `rawInput.${key} is not a verifiable path string` };
    }
    const added = addWithBaseDirs(value);
    if (!added.ok) return added;
  }
  const nbOps = rawInput['notebook_operations'];
  if (nbOps !== undefined && nbOps !== null) {
    if (!isPlainObject(nbOps)) {
      return { ok: false, reason: 'rawInput.notebook_operations is not a plain object' };
    }
    const extracted = extractEntryPathStrings(nbOps, 'rawInput.notebook_operations', { requireAtLeastOne: true });
    if (!extracted.ok) return extracted;
    for (const value of extracted.values) {
      const added = addWithBaseDirs(value);
      if (!added.ok) return added;
    }
  }
  for (const listKey of ['edits', 'files'] as const) {
    const entries = rawInput[listKey];
    if (entries === undefined || entries === null) continue;
    if (!Array.isArray(entries)) {
      return { ok: false, reason: `rawInput.${listKey} is not an array` };
    }
    for (const entry of entries) {
      if (!isPlainObject(entry)) {
        return { ok: false, reason: `rawInput.${listKey} contains an entry without a verifiable path string` };
      }
      const extracted = extractEntryPathStrings(entry, `rawInput.${listKey}`, { requireAtLeastOne: true });
      if (!extracted.ok) return extracted;
      for (const value of extracted.values) {
        const added = addWithBaseDirs(value);
        if (!added.ok) return added;
      }
    }
  }
  for (const listKey of ['paths', 'locations'] as const) {
    const entries = rawInput[listKey];
    if (entries === undefined || entries === null) continue;
    if (!Array.isArray(entries)) {
      return { ok: false, reason: `rawInput.${listKey} is not an array` };
    }
    for (const entry of entries) {
      if (typeof entry === 'string' && entry.trim().length > 0) {
        const added = addWithBaseDirs(entry);
        if (!added.ok) return added;
      } else if (isPlainObject(entry)) {
        const extracted = extractEntryPathStrings(entry, `rawInput.${listKey}`, { requireAtLeastOne: true });
        if (!extracted.ok) return extracted;
        for (const value of extracted.values) {
          const added = addWithBaseDirs(value);
          if (!added.ok) return added;
        }
      } else {
        return { ok: false, reason: `rawInput.${listKey} contains an entry without a verifiable path string` };
      }
    }
  }
  const fileOps = rawInput['file_ops'];
  if (fileOps !== undefined && fileOps !== null) {
    if (!Array.isArray(fileOps)) {
      return { ok: false, reason: 'rawInput.file_ops is not an array' };
    }
    for (const entry of fileOps) {
      if (!isPlainObject(entry)) {
        return { ok: false, reason: 'rawInput.file_ops contains an unverifiable entry' };
      }
      const extracted = extractEntryPathStrings(entry, 'rawInput.file_ops', { requireAtLeastOne: true });
      if (!extracted.ok) return extracted;
      for (const value of extracted.values) {
        const added = addWithBaseDirs(value, { keepRaw: rawWorkingDir === undefined });
        if (!added.ok) return added;
      }
    }
  }
  return { ok: true, paths, baseDirs };
}

function expandTildePath(rawPath: string): string | null {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/')) return join(homedir(), rawPath.slice(2));
  // Fail closed on `~otheruser/...` paths whose target home cannot be verified safely.
  if (rawPath.startsWith('~')) return null;
  return rawPath;
}

function canonicalizePath(workingDirectory: string, rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return null;
  let candidate = trimmed;
  if (FILE_URI_RE.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return null;
    }
  } else if (URI_SCHEME_RE.test(candidate)) {
    return null;
  }
  const expanded = expandTildePath(candidate);
  if (expanded === null) return null;
  try {
    return canonicalProspectivePath(resolve(workingDirectory, expanded));
  } catch {
    return null;
  }
}

/**
 * Why this tool call is outside the runner's ceiling, or null when it is
 * inside. An empty tool list sets no tool ceiling; an empty write scope sets no
 * path ceiling (the working directory's own permission rules still apply).
 */
export function runnerCeilingRefusal(
  task: Pick<SubagentTask, 'tools' | 'writeScope' | 'workingDirectory'>,
  toolCall: RunnerToolCallLike,
): string | null {
  const kind = typeof toolCall.kind === 'string' && toolCall.kind ? toolCall.kind : 'other';
  const what = `this ${kind} call${toolCall.title ? ` (${toolCall.title})` : ''}`;
  const known = ACP_KIND_TOOLS.get(kind);
  const needs = known ?? ['exec'];
  if (task.tools.length > 0 && needs.length > 0 && !needs.some((tool) => task.tools.includes(tool))) {
    return `the runner may use ${task.tools.join(', ')}; ${what} needs ${needs.join(' or ')}`;
  }
  const rawScope = task.writeScope ?? [];
  if (rawScope.length === 0) return null;
  const scope: string[] = [];
  for (const entry of rawScope) {
    const canonical = canonicalizePath(task.workingDirectory, entry);
    if (canonical === null) {
      return `the runner write scope (${entry}) could not be canonicalized; ${what} was refused`;
    }
    scope.push(canonical);
  }
  if (kind === 'execute' || known === undefined) {
    return `the runner may write only inside ${scope.join(', ')}, and ${what} could write anywhere`;
  }
  if (!PATH_WRITING_KINDS.has(kind)) return null;

  const candidateRawPaths: string[] = [];
  for (const location of toolCall.locations ?? []) {
    if (!location || typeof location !== 'object' || Array.isArray(location)) {
      return `the runner may write only inside ${scope.join(', ')}, and ${what} carries an unverifiable location path`;
    }
    const locRec = location as unknown as Record<string, unknown>;
    if (typeof locRec['path'] !== 'string' || locRec['path'].trim().length === 0) {
      return `the runner may write only inside ${scope.join(', ')}, and ${what} carries an unverifiable location path`;
    }
    const extractedLoc = extractEntryPathStrings(locRec, 'locations', { requireAtLeastOne: true });
    if (!extractedLoc.ok) {
      return `the runner may write only inside ${scope.join(', ')}, and ${what} was refused: ${extractedLoc.reason}`;
    }
    candidateRawPaths.push(...extractedLoc.values);
  }

  const extractedRaw = extractRawInputPaths(toolCall.rawInput);
  if (!extractedRaw.ok) {
    return `the runner may write only inside ${scope.join(', ')}, and ${what} was refused: ${extractedRaw.reason}`;
  }
  if (extractedRaw.baseDirs.length > 0 && candidateRawPaths.length > 0) {
    const locationBasePaths: string[] = [];
    for (const rawPath of candidateRawPaths) {
      for (const baseDir of extractedRaw.baseDirs) {
        const resolved = resolveFileOpPath(baseDir, rawPath);
        if (resolved === null) {
          return `the runner may write only inside ${scope.join(', ')}, and ${what} targets an unresolvable path (${rawPath})`;
        }
        locationBasePaths.push(resolved);
      }
    }
    candidateRawPaths.push(...locationBasePaths);
  }
  candidateRawPaths.push(...extractedRaw.paths);

  if (candidateRawPaths.length === 0) {
    return `the runner may write only inside ${scope.join(', ')}, and ${what} names no path`;
  }

  const outside: string[] = [];
  for (const rawPath of candidateRawPaths) {
    const canonical = canonicalizePath(task.workingDirectory, rawPath);
    if (canonical === null) {
      return `the runner may write only inside ${scope.join(', ')}, and ${what} targets an unresolvable path (${rawPath})`;
    }
    if (!scope.some((root) => within(canonical, root))) {
      outside.push(canonical);
    }
  }
  return outside.length > 0 ? `the runner may write only inside ${scope.join(', ')}; ${what} writes ${outside.join(', ')}` : null;
}
