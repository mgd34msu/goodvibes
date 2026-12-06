/**
 * Permissions v2, Path scope restriction policy rule evaluator.
 *
 * PathScopeRule matches tool calls that operate on file paths, restricting
 * or allowing access based on whether the path argument matches any of the
 * specified path patterns. Supports glob-style `*`, `**` and `?` wildcards and
 * directory prefixes.
 * Independently testable.
 */

import { homedir } from 'node:os';
import { isAbsolute, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  PathScopeRule,
  EvaluationStep,
} from '../types.js';
import { globBodyToRegexSource } from '../../../utils/glob-to-regex.js';

const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const FILE_URI_RE = /^file:\/\//i;

/**
 * Decode a `file://` URI into a local filesystem path, or return `null` on a
 * malformed or remote-host `file://` URI so callers fail closed. Non-`file://`
 * inputs are returned unchanged.
 */
function decodeFileUri(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!FILE_URI_RE.test(trimmed)) return rawPath;
  try {
    return fileURLToPath(trimmed);
  } catch {
    return null;
  }
}

/** Result returned by evaluatePathScopeRule. */
export interface PathScopeRuleResult {
  matched: boolean;
  step: EvaluationStep;
}

/**
 * Expand leading `~` or `~/` to `homedir()`. Returns `null` for `~otheruser/...`
 * so callers fail closed instead of resolving it as a literal workspace-relative path.
 */
function expandTilde(rawPath: string): string | null {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/')) return join(homedir(), rawPath.slice(2));
  if (rawPath.startsWith('~')) return null;
  return rawPath;
}

/**
 * toolMatchesPathPattern, Returns true if `toolName` matches the rule's toolPattern.
 */
function toolMatchesPathPattern(
  toolName: string,
  toolPattern: string | string[],
): boolean {
  if (Array.isArray(toolPattern)) {
    return toolPattern.some((p) => p === '*' || p === toolName);
  }
  return toolPattern === '*' || toolPattern === toolName;
}

/**
 * extractPathArgs, Extracts EVERY path string from args.
 * Understands edit/write batches (`edits` and `files` entries), exec
 * `file_ops` (`source`/`destination`) and `working_dir`, as well
 * as flat `path`/`file`/`target` strings.
 */
export function extractPathArgs(args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const explicitTopWorkingDir = typeof args['working_dir'] === 'string' && args['working_dir'].trim().length > 0
    ? args['working_dir'].trim()
    : undefined;
  const explicitTopCwd = typeof args['cwd'] === 'string' && args['cwd'].trim().length > 0
    ? args['cwd'].trim()
    : undefined;
  const topLevelWorkingDir = explicitTopWorkingDir ?? explicitTopCwd;
  const resolveUnder = (parent: string | undefined, child: string | undefined): string | undefined => {
    if (child === undefined) return parent;
    const trimmedChild = child.trim();
    if (FILE_URI_RE.test(trimmedChild)) {
      const decodedChild = decodeFileUri(trimmedChild);
      // Leave malformed/remote `file://` URIs untouched (never join under `parent`) so callers fail closed.
      return decodedChild ?? trimmedChild;
    }
    if (URI_SCHEME_RE.test(trimmedChild)) {
      // Never join non-file URI schemes under `parent`.
      return trimmedChild;
    }
    const expandedChild = expandTilde(child);
    if (expandedChild === null) return child;
    if (parent === undefined || isAbsolute(expandedChild)) return expandedChild;
    const trimmedParent = parent.trim();
    if (FILE_URI_RE.test(trimmedParent)) {
      const decodedParent = decodeFileUri(trimmedParent);
      if (decodedParent === null) return child;
      return isAbsolute(decodedParent) ? resolve(decodedParent, expandedChild) : join(decodedParent, expandedChild);
    }
    if (URI_SCHEME_RE.test(trimmedParent)) return child;
    const expandedParent = expandTilde(parent);
    if (expandedParent === null) return child;
    return isAbsolute(expandedParent) ? resolve(expandedParent, expandedChild) : join(expandedParent, expandedChild);
  };
  const topLevelDirs: string[] = [];
  const addTopDir = (dir: string | undefined): void => {
    if (dir !== undefined && !topLevelDirs.includes(dir)) topLevelDirs.push(dir);
  };
  addTopDir(topLevelWorkingDir);
  if (explicitTopWorkingDir !== undefined && explicitTopCwd !== undefined) {
    addTopDir(explicitTopCwd);
    addTopDir(resolveUnder(explicitTopWorkingDir, explicitTopCwd));
  }
  let promotedWorkingDir: string | undefined;
  const commandWorkingDirs: string[] = [];
  if (Array.isArray(args['commands'])) {
    const singleNoTop = topLevelWorkingDir === undefined && args['commands'].length === 1;
    if (singleNoTop) {
      const first = args['commands'][0];
      if (first && typeof first === 'object') {
        const firstObj = first as Record<string, unknown>;
        const firstWorkingDir = typeof firstObj['working_dir'] === 'string' && firstObj['working_dir'].trim().length > 0
          ? firstObj['working_dir'].trim()
          : undefined;
        const firstCwd = typeof firstObj['cwd'] === 'string' && firstObj['cwd'].trim().length > 0
          ? firstObj['cwd'].trim()
          : undefined;
        promotedWorkingDir = firstWorkingDir ?? firstCwd;
      }
    }
    for (const cmd of args['commands']) {
      if (!cmd || typeof cmd !== 'object') continue;
      const cmdObj = cmd as Record<string, unknown>;
      const cmdWorkingDir = typeof cmdObj['working_dir'] === 'string' && cmdObj['working_dir'].trim().length > 0
        ? cmdObj['working_dir'].trim()
        : undefined;
      const cmdCwd = typeof cmdObj['cwd'] === 'string' && cmdObj['cwd'].trim().length > 0
        ? cmdObj['cwd'].trim()
        : undefined;
      // Mirror normalizeExecInput + resolveCwd: include both promoted/entry resolved directories
      // and any distinct working_dir/cwd so neither can be dropped from path-scope checks.
      const entryCwd = singleNoTop
        ? (cmdWorkingDir !== undefined ? resolveUnder(promotedWorkingDir, cmdCwd) : promotedWorkingDir)
        : resolveUnder(topLevelWorkingDir, cmdCwd ?? cmdWorkingDir);
      if (entryCwd !== undefined) commandWorkingDirs.push(entryCwd);
      if (cmdWorkingDir !== undefined) {
        const resolvedWd = resolveUnder(topLevelWorkingDir, cmdWorkingDir);
        if (resolvedWd !== undefined) commandWorkingDirs.push(resolvedWd);
      }
      if (cmdCwd !== undefined) {
        const anchor = singleNoTop ? promotedWorkingDir : topLevelWorkingDir;
        const resolvedCwd = singleNoTop && cmdWorkingDir === undefined ? cmdCwd : resolveUnder(anchor, cmdCwd);
        if (resolvedCwd !== undefined) commandWorkingDirs.push(resolvedCwd);
      }
      for (const altTopDir of topLevelDirs) {
        if (altTopDir === topLevelWorkingDir) continue;
        const altEntry = resolveUnder(altTopDir, cmdCwd ?? cmdWorkingDir);
        if (altEntry !== undefined) commandWorkingDirs.push(altEntry);
        if (cmdWorkingDir !== undefined) {
          const altWd = resolveUnder(altTopDir, cmdWorkingDir);
          if (altWd !== undefined) commandWorkingDirs.push(altWd);
        }
      }
    }
  }
  const rawWorkingDir = topLevelWorkingDir ?? promotedWorkingDir;
  const effectiveWorkingDirs: string[] = [];
  if (rawWorkingDir !== undefined) effectiveWorkingDirs.push(rawWorkingDir);
  for (const dir of topLevelDirs) {
    if (!effectiveWorkingDirs.includes(dir)) effectiveWorkingDirs.push(dir);
  }
  const pushResolvedAgainstWorkingDirs = (raw: string): void => {
    if (effectiveWorkingDirs.length === 0) {
      paths.push(raw);
      return;
    }
    for (const dir of effectiveWorkingDirs) {
      paths.push(resolveUnder(dir, raw) ?? raw);
    }
  };
  for (const entries of [args['edits'], args['files']]) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const entryPath = (entry as Record<string, unknown>)['path'];
      if (typeof entryPath === 'string' && entryPath.trim().length > 0) {
        pushResolvedAgainstWorkingDirs(entryPath);
      }
    }
  }
  if (Array.isArray(args['file_ops'])) {
    for (const entry of args['file_ops']) {
      if (!entry || typeof entry !== 'object') continue;
      const op = entry as Record<string, unknown>;
      if (typeof op['source'] === 'string' && op['source'].trim().length > 0) {
        pushResolvedAgainstWorkingDirs(op['source']);
      }
      if (typeof op['destination'] === 'string' && op['destination'].trim().length > 0) {
        pushResolvedAgainstWorkingDirs(op['destination']);
      }
    }
  }
  const notebookOps = args['notebook_operations'];
  if (notebookOps !== null && typeof notebookOps === 'object' && !Array.isArray(notebookOps)) {
    const proto: unknown = Object.getPrototypeOf(notebookOps);
    if (proto === Object.prototype || proto === null) {
      const notebookPath = (notebookOps as Record<string, unknown>)['path'];
      if (typeof notebookPath === 'string' && notebookPath.trim().length > 0) {
        pushResolvedAgainstWorkingDirs(notebookPath);
      }
    }
  }
  const seen = new Set<string>();
  const dedupedPaths: string[] = [];
  const pushUnique = (path: string): void => {
    if (!seen.has(path)) {
      seen.add(path);
      dedupedPaths.push(path);
    }
  };
  for (const path of paths) pushUnique(path);
  for (const key of ['path', 'file', 'target'] as const) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      if (effectiveWorkingDirs.length > 0) {
        for (const dir of effectiveWorkingDirs) {
          pushUnique(resolveUnder(dir, val) ?? val);
        }
      } else {
        pushUnique(val);
      }
    }
  }
  for (const dir of effectiveWorkingDirs) {
    pushUnique(decodeFileUri(dir) ?? dir);
  }
  for (const dir of commandWorkingDirs) {
    pushUnique(dir);
  }
  return dedupedPaths;
}

/**
 * globToRegex, Converts a simple glob pattern to a RegExp.
 *
 * Supports:
 *   - `**`, matches any sequence of characters including path separators
 *   - `*` , matches any sequence of characters within a single path component
 *   - `?` , matches any single character
 *
 * This is intentionally minimal, for full micromatch support, replace this
 * with a micromatch dependency if needed.
 */
function globToRegex(pattern: string): RegExp {
  // `**` crosses path separators (`.*`), a lone `*` stays within a segment
  // (`[^/]*`), and `?` matches a single non-separator character. Built in a
  // single forward pass (see globBodyToRegexSource) so heavy repeated use never
  // trips the lastIndex-leak a `/g` sentinel round-trip is prone to.
  return new RegExp(`^${globBodyToRegexSource(pattern, '[^/]*', '.*', '[^/]')}$`);
}

/**
 * pathMatchesPattern, Returns true if `absolutePath` matches `pattern`.
 *
 * Relative patterns are resolved against cwd before matching. A pattern with no
 * wildcard names a directory (or file) and covers everything beneath it, and
 * `dir/**` covers `dir` itself as well as its contents.
 */
export function pathMatchesPattern(absolutePath: string, pattern: string, projectRoot?: string): boolean {
  const expandedPattern = expandTilde(pattern);
  if (expandedPattern === null) return false;
  if (!expandedPattern.startsWith('/') && !projectRoot) {
    return false;
  }
  const resolvedPattern = expandedPattern.startsWith('/') ? normalize(expandedPattern) : resolve(projectRoot as string, expandedPattern);
  if (!/[*?]/.test(resolvedPattern)) {
    const base = resolvedPattern.length > 1 ? resolvedPattern.replace(/\/+$/, '') : resolvedPattern;
    return absolutePath === base || absolutePath.startsWith(base.endsWith('/') ? base : `${base}/`);
  }
  if (resolvedPattern.endsWith('/**') && absolutePath === resolvedPattern.slice(0, -3)) return true;
  return globToRegex(resolvedPattern).test(absolutePath);
}

/**
 * evaluatePathScopeRule, Evaluates a single PathScopeRule against a tool call.
 *
 * Returns `matched: true` when:
 *   1. The tool name matches the rule's `toolPattern`, AND
 *   2. A path argument is found, AND
 *   3. The normalized absolute path matches at least one of the rule's `pathPatterns`.
 *
 * @param rule    , The PathScopeRule to evaluate.
 * @param toolName, Name of the tool being called.
 * @param args    , Arguments passed to the tool.
 */
export function evaluatePathScopeRule(
  rule: PathScopeRule,
  toolName: string,
  args: Record<string, unknown>,
  projectRoot?: string,
  /** The paths the tool declares this call names; read in place of probing argument names. */
  declaredPaths?: readonly string[],
): PathScopeRuleResult {
  const toolMatches = toolMatchesPathPattern(toolName, rule.toolPattern);

  if (!toolMatches) {
    return {
      matched: false,
      step: {
        layer: 'policy',
        check: `path-scope-rule:${rule.id}`,
        matched: false,
        detail: `tool "${toolName}" does not match pattern "${rule.toolPattern}"`,
      },
    };
  }

  const rawPaths = declaredPaths ? [...declaredPaths] : extractPathArgs(args);
  if (rawPaths.length === 0) {
    return {
      matched: false,
      step: {
        layer: 'policy',
        check: `path-scope-rule:${rule.id}`,
        matched: false,
        detail: 'no path argument found in args',
      },
    };
  }

  const expandedPaths: string[] = [];
  for (const rawPath of rawPaths) {
    const decoded = decodeFileUri(rawPath);
    if (decoded === null) {
      // Malformed or remote `file://` URI: fail closed (deny/ask matches, allow never matches).
      const matched = rule.effect !== 'allow';
      return {
        matched,
        step: {
          layer: 'policy',
          check: `path-scope-rule:${rule.id}`,
          matched,
          detail: `unresolvable file URI "${rawPath}" failed closed for rule "${rule.id}" (${rule.effect})`,
        },
      };
    }
    if (URI_SCHEME_RE.test(decoded.trim())) {
      // Non-file URI scheme: fail closed rather than joining under projectRoot.
      const matched = rule.effect !== 'allow';
      return {
        matched,
        step: {
          layer: 'policy',
          check: `path-scope-rule:${rule.id}`,
          matched,
          detail: `unsupported URI scheme "${rawPath}" failed closed for rule "${rule.id}" (${rule.effect})`,
        },
      };
    }
    const expanded = expandTilde(decoded);
    if (expanded === null) {
      // Unresolvable `~otheruser/...`: fail closed (deny/ask matches, allow never matches).
      const matched = rule.effect !== 'allow';
      return {
        matched,
        step: {
          layer: 'policy',
          check: `path-scope-rule:${rule.id}`,
          matched,
          detail: `unresolvable tilde path "${rawPath}" failed closed for rule "${rule.id}" (${rule.effect})`,
        },
      };
    }
    expandedPaths.push(expanded);
  }

  if (expandedPaths.some((expanded) => !expanded.startsWith('/')) && !projectRoot) {
    if (rule.effect === 'allow') {
      return {
        matched: false,
        step: {
          layer: 'policy',
          check: `path-scope-rule:${rule.id}`,
          matched: false,
          detail: 'relative path-scope evaluation requires an explicit project root',
        },
      };
    }
    const absoluteOnly = expandedPaths.filter((expanded) => expanded.startsWith('/')).map((expanded) => resolve(expanded));
    const matchedAbsolute = absoluteOnly.some((absolutePath) =>
      rule.pathPatterns.some((p) => pathMatchesPattern(absolutePath, p, projectRoot)));
    return {
      matched: true,
      step: {
        layer: 'policy',
        check: `path-scope-rule:${rule.id}`,
        matched: true,
        detail: matchedAbsolute
          ? `path(s) matched rule "${rule.id}" (${rule.effect})`
          : `unresolvable relative path failed closed for rule "${rule.id}" (${rule.effect}) without an explicit project root`,
      },
    };
  }

  const absolutePaths = expandedPaths.map((expanded) =>
    expanded.startsWith('/') ? resolve(expanded) : resolve(projectRoot as string, expanded));
  const pathMatches = (absolutePath: string): boolean =>
    rule.pathPatterns.some((p) => pathMatchesPattern(absolutePath, p, projectRoot));

  // Effect-aware batch semantics: an allow rule only matches when EVERY path
  // in the call is inside scope (one out-of-scope edit must not ride in on a
  // partial grant); a deny rule matches when ANY path does.
  const matched = rule.effect !== 'allow'
    ? absolutePaths.some(pathMatches)
    : absolutePaths.every(pathMatches);

  return {
    matched,
    step: {
      layer: 'policy',
      check: `path-scope-rule:${rule.id}`,
      matched,
      detail: matched
        ? `path(s) matched rule "${rule.id}" (${rule.effect})`
        : `path(s) [${absolutePaths.join(', ')}] did not all match [${rule.pathPatterns.join(', ')}]`,
    },
  };
}
