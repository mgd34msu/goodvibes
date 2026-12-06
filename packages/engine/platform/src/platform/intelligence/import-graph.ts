import { assertCapturedInputPathContext } from '../contract/input-authority.js';
import type { ReadAccessFilter } from '../tools/shared/read-access.js';
/**
 * Import graph for TypeScript/JavaScript files.
 *
 * Builds a reverse dependency index (dependents map) by scanning the project
 * tree for import/export/require statements. Caches the result and rebuilds
 * when a file is marked as modified.
 *
 * Usage:
 *   const graph = new ImportGraph();
 *   await graph.build(projectRoot);
 *   const affected = graph.findDependents('/abs/path/to/file.ts');
 */

import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { currentProjectFilesEpoch, noteProjectFilesChanged } from './project-files-epoch.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Absolute path → set of absolute paths that import it */
export type DependentsMap = Map<string, Set<string>>;

/** Absolute path → set of absolute paths it imports */
export type ImportsMap = Map<string, Set<string>>;

interface ImportGraphDiagnostics {
  warnings: string[];
}

const SUPPORTED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['.git', '.goodvibes', 'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.cache', '__pycache__']);

/** Whether `filePath` is a file the import graph holds (a TS/JS source file). */
export function isImportGraphSource(filePath: string): boolean {
  return SUPPORTED_EXTENSIONS.has(extname(filePath));
}
const MAX_WARNINGS = 20;

function addImportGraphWarning(diagnostics: ImportGraphDiagnostics, warning: string): void {
  if (diagnostics.warnings.includes(warning)) return;
  if (diagnostics.warnings.length < MAX_WARNINGS) {
    diagnostics.warnings.push(warning);
    return;
  }
  const cappedWarning = `Additional import graph warnings suppressed after ${MAX_WARNINGS} entries.`;
  if (!diagnostics.warnings.includes(cappedWarning)) diagnostics.warnings.push(cappedWarning);
}

// ---------------------------------------------------------------------------
// Import extraction (single-pass O(N) scanning, no quadratic backtracking)
// ---------------------------------------------------------------------------

const SIDE_EFFECT_IMPORT_RE = /^[ \t]*import\s+['"]([^'"]+)['"]/gm;
const DYNAMIC_IMPORT_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_RE = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;

function isIdentChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

/**
 * Single-pass O(N) extractor for `import ... from '...'` and `export ... from '...'`
 * statements (including multi-line wrapped specifier lists). Every character in
 * `content` is visited at most once, preventing O(N^2) backtracking on repeated
 * `import ` / `export ` tokens with no terminating `from '...'`.
 */
function scanFromImports(content: string, specs: Set<string>): void {
  const len = content.length;
  let i = 0;
  let inClause = false;
  let prevWord = '';

  while (i < len) {
    const code = content.charCodeAt(i);
    if (isIdentChar(code)) {
      const start = i;
      i += 1;
      while (i < len && isIdentChar(content.charCodeAt(i))) i += 1;
      const word = content.slice(start, i);
      if (word === 'import' || word === 'export') {
        // `export { x as import } from './y'` keeps scanning the active clause.
        if (!(inClause && prevWord === 'as')) {
          inClause = i < len && isWhitespaceCode(content.charCodeAt(i));
        }
        prevWord = word;
        continue;
      }
      if (inClause && word === 'from') {
        let j = i;
        while (j < len && isWhitespaceCode(content.charCodeAt(j))) j += 1;
        const quote = j < len ? content.charCodeAt(j) : -1;
        if (quote === 39 || quote === 34) { // ' or "
          const specStart = j + 1;
          let specEnd = specStart;
          while (specEnd < len && content.charCodeAt(specEnd) !== 39 && content.charCodeAt(specEnd) !== 34) {
            specEnd += 1;
          }
          if (specEnd < len && specEnd > specStart) {
            const spec = content.slice(specStart, specEnd);
            if (spec.startsWith('.')) specs.add(spec);
            inClause = false;
            prevWord = '';
            i = specEnd + 1;
            continue;
          }
          inClause = false;
          prevWord = '';
          i = specEnd;
          continue;
        }
      }
      prevWord = word;
      continue;
    }
    if (inClause && (code === 59 || code === 39 || code === 34 || code === 96)) { // ; ' " `
      inClause = false;
      prevWord = '';
    } else if (!isWhitespaceCode(code)) {
      prevWord = '';
    }
    i += 1;
  }
}

/**
 * Extract all module specifiers (import/export/require) from a file's text.
 * Returns only relative specifiers (starting with '.').
 */
function extractRelativeSpecifiers(content: string): string[] {
  const specs = new Set<string>();
  scanFromImports(content, specs);
  for (const pattern of [SIDE_EFFECT_IMPORT_RE, DYNAMIC_IMPORT_RE, REQUIRE_RE]) {
    for (const match of content.matchAll(pattern)) {
      const spec = match[1];
      if (spec?.startsWith('.')) specs.add(spec);
    }
  }
  return [...specs];
}

export const extractRelativeSpecifiersForTest = extractRelativeSpecifiers;

/**
 * Resolve a relative specifier from a source file to an absolute path.
 * Tries common extensions/index files if an exact match doesn't exist.
 */
function resolveSpecifierFromKnownFiles(
  fromFile: string,
  spec: string,
  fileExists: (candidate: string) => boolean,
): string | null {
  const base = resolve(dirname(fromFile), spec);

  // Already an exact file?
  if (fileExists(base)) return base;

  // TS ESM: a '.js'/'.jsx'/'.mjs'/'.cjs' import specifier commonly points at a
  // TypeScript sibling the compiler emits to that name (e.g. './core.js' ->
  // core.ts). Try the TS sibling before anything else so import edges resolve in
  // TS-ESM projects (this codebase included) instead of silently dropping.
  const JS_TO_TS: Record<string, readonly string[]> = {
    '.js': ['.ts', '.tsx'],
    '.jsx': ['.tsx'],
    '.mjs': ['.mts'],
    '.cjs': ['.cts'],
  };
  const specExt = extname(base);
  const tsSiblings = JS_TO_TS[specExt];
  if (tsSiblings) {
    const stem = base.slice(0, base.length - specExt.length);
    for (const tsExt of tsSiblings) {
      const candidate = stem + tsExt;
      if (fileExists(candidate)) return candidate;
    }
  }

  // Try extensions
  for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']) {
    const candidate = base + ext;
    if (fileExists(candidate)) return candidate;
  }

  // Try index files
  for (const index of ['index.ts', 'index.tsx', 'index.js', 'index.jsx']) {
    const candidate = join(base, index);
    if (fileExists(candidate)) return candidate;
  }

  return null;
}

function resolveSpecifier(fromFile: string, spec: string, diagnostics: ImportGraphDiagnostics): string | null {
  return resolveSpecifierFromKnownFiles(
    fromFile,
    spec,
    (candidate) => {
      try {
        return existsSync(candidate) && statSync(candidate).isFile();
      } catch (err) {
        addImportGraphWarning(
          diagnostics,
          `Could not stat import candidate '${candidate}' while resolving '${spec}' from '${fromFile}': ${summarizeError(err)}`,
        );
        return false;
      }
    },
  );
}

export function resolveSpecifierForTest(
  fromFile: string,
  spec: string,
  knownFiles: Iterable<string>,
): string | null {
  const fileSet = knownFiles instanceof Set ? knownFiles : new Set(knownFiles);
  return resolveSpecifierFromKnownFiles(fromFile, spec, (candidate) => fileSet.has(candidate));
}

// ---------------------------------------------------------------------------
// File collection
// ---------------------------------------------------------------------------

/** Yield between short batches, without adding an event-loop round trip per file. */
function scanCheckpoint(): () => Promise<void> | undefined {
  let until = performance.now() + 4;
  return () => {
    if (performance.now() < until) return;
    return new Promise<void>(resolve => setImmediate(() => { until = performance.now() + 4; resolve(); }));
  };
}

async function collectSourceFiles(dir: string, diagnostics: ImportGraphDiagnostics, checkpoint: () => Promise<void> | undefined, results: string[] = []): Promise<string[]> {
  try { assertCapturedInputPathContext(dir); } catch { return results; }

  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    logger.warn('[import-graph] Skipping unreadable directory', { dir, error: summarizeError(err) });
    addImportGraphWarning(diagnostics, `Skipped unreadable directory '${dir}' while building import graph: ${summarizeError(err)}`);
    return results;
  }

  for (const entry of entries) {
    const pending = checkpoint();
    if (pending) { await pending; assertCapturedInputPathContext(dir); }
    if (SKIP_DIRS.has(entry.name)) continue;

    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectSourceFiles(full, diagnostics, checkpoint, results);
    } else if (entry.isFile() && SUPPORTED_EXTENSIONS.has(extname(entry.name))) {
      results.push(full);
    }
  }

  return results;
}

/** Discover the graph's source paths without reading source bodies or imports. */
export async function discoverProjectSourceFiles(projectRoot: string): Promise<{ readonly files: readonly string[]; readonly warnings: readonly string[] }> {
  const diagnostics: ImportGraphDiagnostics = { warnings: [] };
  const files = await collectSourceFiles(projectRoot, diagnostics, scanCheckpoint());
  return { files, warnings: diagnostics.warnings };
}

// ---------------------------------------------------------------------------
// ImportGraph class
// ---------------------------------------------------------------------------

export class ImportGraph {
  /** Forward map: file → files it imports */
  private imports: ImportsMap = new Map();

  /** Reverse map: file → files that import it */
  private dependents: DependentsMap = new Map();

  /** Root that was last scanned */
  private scannedRoot: string | null = null;

  /** Whether graph is stale and needs a rebuild */
  private dirty = true;

  /** Bumped by markDirty(), so a build that was running during an edit does not mark its stale result clean. */
  private generation = 0;

  /** Builds run one at a time: a second caller waits for the first and then sees its result. */
  private buildQueue: Promise<void> = Promise.resolve();

  /** Warnings from the most recent graph build. */
  private warnings: string[] = [];

  constructor() {}

  /**
   * Mark the graph as stale. Call this whenever a file has been modified
   * so the next findDependents() call triggers a rebuild.
   */
  markDirty(): void {
    this.dirty = true;
    this.generation += 1;
  }

  /**
   * Build (or rebuild) the import graph by scanning all source files under
   * `projectRoot`. Idempotent when not dirty and root hasn't changed.
   */
  build(projectRoot: string, readAccessFilter?: ReadAccessFilter): Promise<void> {
    // Read at the call, not when the build gets its turn: an edit announced
    // after this call may or may not be in what the scan reads, so the result
    // stays marked stale.
    const generation = this.generation;
    const run = this.buildQueue.then(() => this.buildNow(projectRoot, generation, readAccessFilter));
    this.buildQueue = run.catch(() => undefined);
    return run;
  }

  private async buildNow(projectRoot: string, generation: number, readAccessFilter?: ReadAccessFilter): Promise<void> {
    if (!readAccessFilter && !this.dirty && this.scannedRoot === projectRoot) return;

    const checkpoint = scanCheckpoint();
    const discovered = await discoverProjectSourceFiles(projectRoot);
    const files = discovered.files;
    const diagnostics: ImportGraphDiagnostics = { warnings: [...discovered.warnings] };
    const imports: ImportsMap = new Map();
    const dependents: DependentsMap = new Map();

    // Ensure every file has an entry, even with no imports
    for (const f of files) {
      if (!imports.has(f)) imports.set(f, new Set());
      if (!dependents.has(f)) dependents.set(f, new Set());
    }

    for (const filePath of files) {
      const pending = checkpoint();
      if (pending) await pending;
      let content: string;
      try {
        if (readAccessFilter && !await readAccessFilter(filePath)) continue;
        assertCapturedInputPathContext(filePath);
        content = readFileSync(filePath, 'utf-8');
      } catch (err) {
        logger.warn('[import-graph] Skipping unreadable file', { file: filePath, error: summarizeError(err) });
        addImportGraphWarning(diagnostics, `Skipped unreadable file '${filePath}' while building import graph: ${summarizeError(err)}`);
        continue;
      }

      const specs = extractRelativeSpecifiers(content);
      for (const spec of specs) {
        const resolved = resolveSpecifier(filePath, spec, diagnostics);
        if (!resolved) continue;

        // Forward
        let fwd = imports.get(filePath);
        if (!fwd) {
          fwd = new Set();
          imports.set(filePath, fwd);
        }
        fwd.add(resolved);

        // Reverse
        let rev = dependents.get(resolved);
        if (!rev) {
          rev = new Set();
          dependents.set(resolved, rev);
        }
        rev.add(filePath);
      }
    }

    this.imports = imports;
    this.dependents = dependents;
    this.scannedRoot = projectRoot;
    this.dirty = readAccessFilter !== undefined || this.generation !== generation;
    this.warnings = diagnostics.warnings;
  }

  /**
   * Build the graph from an in-memory file map for deterministic tests.
   * Keys must be absolute file paths.
   */
  buildFromFilesForTest(files: Record<string, string>): void {
    const knownFiles = new Set(Object.keys(files));
    const imports: ImportsMap = new Map();
    const dependents: DependentsMap = new Map();

    for (const filePath of knownFiles) {
      imports.set(filePath, new Set());
      dependents.set(filePath, new Set());
    }

    for (const [filePath, content] of Object.entries(files)) {
      const specs = extractRelativeSpecifiers(content);
      for (const spec of specs) {
        const resolved = resolveSpecifierFromKnownFiles(filePath, spec, (candidate) => knownFiles.has(candidate));
        if (!resolved) continue;

        imports.get(filePath)?.add(resolved);
        dependents.get(resolved)?.add(filePath);
      }
    }

    this.imports = imports;
    this.dependents = dependents;
    this.scannedRoot = null;
    this.dirty = false;
    this.warnings = [];
  }

  /**
   * Patch the graph for one file this process just wrote: its old forward
   * edges go, the imports in `content` are resolved against the files the
   * graph already knows (no file system access) and added. A non-source path
   * is ignored. Files that import a newly created file are found by the next
   * full build.
   */
  updateFile(filePath: string, content: string | null): void {
    if (!isImportGraphSource(filePath)) return;
    for (const target of this.imports.get(filePath) ?? []) this.dependents.get(target)?.delete(filePath);
    if (content === null) {
      this.imports.delete(filePath);
      return;
    }
    const forward = new Set<string>();
    this.imports.set(filePath, forward);
    if (!this.dependents.has(filePath)) this.dependents.set(filePath, new Set());
    for (const spec of extractRelativeSpecifiers(content)) {
      const resolved = resolveSpecifierFromKnownFiles(filePath, spec, (candidate) => this.imports.has(candidate));
      if (!resolved) continue;
      forward.add(resolved);
      let reverse = this.dependents.get(resolved);
      if (!reverse) {
        reverse = new Set();
        this.dependents.set(resolved, reverse);
      }
      reverse.add(filePath);
    }
  }

  /**
   * Return all files that directly import `filePath`.
   * Returns an empty array if the graph hasn't been built or the file isn't known.
   */
  findDependents(filePath: string): string[] {
    return Array.from(this.dependents.get(filePath) ?? []);
  }

  /**
   * Return all files that transitively depend on `filePath`.
   * BFS from the direct dependents.
   */
  findTransitiveDependents(filePath: string): string[] {
    const visited = new Set<string>();
    const queue = [filePath];

    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const dep of this.dependents.get(current) ?? []) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }

    return Array.from(visited);
  }

  /**
   * Return the set of files `filePath` directly imports.
   */
  findImports(filePath: string): string[] {
    return Array.from(this.imports.get(filePath) ?? []);
  }

  /**
   * Return graph statistics.
   */
  stats(): { files: number; edges: number; scannedRoot: string | null; dirty: boolean } {
    let edges = 0;
    for (const deps of this.imports.values()) {
      edges += deps.size;
    }
    return { files: this.imports.size, edges, scannedRoot: this.scannedRoot, dirty: this.dirty };
  }

  /**
   * Return warnings from the most recent graph build.
   */
  getWarnings(): string[] {
    return [...this.warnings];
  }

  /**
   * Export as a plain object keyed by relative paths (relative to `projectRoot`).
   * Useful for serialization and the analyze tool's `dependencies` mode.
   */
  toRelativeGraph(projectRoot: string): Record<string, string[]> {
    const result: Record<string, string[]> = {};
    for (const [file, deps] of this.imports) {
      const key = relative(projectRoot, file);
      result[key] = Array.from(deps).map((d) => relative(projectRoot, d));
    }
    return result;
  }
}

// ---------------------------------------------------------------------------
// One graph per project root, shared by edit, find and repo-map
// ---------------------------------------------------------------------------

/** How long a graph serves relationship queries before files changed outside this process are picked up. */
const SHARED_GRAPH_MAX_AGE_MS = 30_000;
/** Roots kept at once; the oldest is dropped first. */
const SHARED_GRAPH_ROOTS_MAX = 8;

interface SharedGraph {
  readonly graph: ImportGraph;
  /** The project-files epoch the graph reflects (built at it, or patched up to it). */
  epoch: number;
  readonly builtAt: number;
}

const sharedGraphs = new Map<string, SharedGraph>();
const sharedBuilds = new Map<string, { readonly build: Promise<ImportGraph>; readonly epoch: number }>();

function startSharedBuild(projectRoot: string): Promise<ImportGraph> {
  const epoch = currentProjectFilesEpoch();
  const inFlight = sharedBuilds.get(projectRoot);
  if (inFlight && inFlight.epoch === epoch) return inFlight.build;
  const graph = new ImportGraph();
  const build = graph.build(projectRoot).then(() => {
    const held = sharedGraphs.get(projectRoot);
    // A graph patched past this build's epoch while it ran is newer; keep it.
    if (!held || held.epoch <= epoch) {
      sharedGraphs.delete(projectRoot);
      if (sharedGraphs.size >= SHARED_GRAPH_ROOTS_MAX) {
        const oldest = sharedGraphs.keys().next().value;
        if (oldest !== undefined) sharedGraphs.delete(oldest);
      }
      sharedGraphs.set(projectRoot, { graph, epoch, builtAt: Date.now() });
    }
    return graph;
  }).finally(() => {
    if (sharedBuilds.get(projectRoot)?.build === build) sharedBuilds.delete(projectRoot);
  });
  sharedBuilds.set(projectRoot, { build, epoch });
  return build;
}

/**
 * The import graph of `projectRoot`, current with every write this process
 * made and at most {@link SHARED_GRAPH_MAX_AGE_MS} old. Built once for
 * concurrent callers; after a command or move that may have changed files
 * (the project-files epoch moved without a patch) it is built again.
 */
export function projectImportGraph(projectRoot: string): Promise<ImportGraph> {
  const held = sharedGraphs.get(projectRoot);
  if (held && held.epoch === currentProjectFilesEpoch() && Date.now() - held.builtAt <= SHARED_GRAPH_MAX_AGE_MS) {
    return Promise.resolve(held.graph);
  }
  return startSharedBuild(projectRoot);
}

/**
 * The newest graph of `projectRoot` without waiting for a rebuild: a graph a
 * command may have made stale is returned as it is (it is patched for this
 * process's own writes) and a rebuild starts behind it. Only when the root
 * has no graph yet does the caller wait for the first build.
 */
export function latestProjectImportGraph(projectRoot: string): Promise<ImportGraph> {
  const held = sharedGraphs.get(projectRoot);
  if (!held) return startSharedBuild(projectRoot);
  if (held.epoch !== currentProjectFilesEpoch() || Date.now() - held.builtAt > SHARED_GRAPH_MAX_AGE_MS) {
    startSharedBuild(projectRoot).catch((error: unknown) => {
      logger.warn('[import-graph] Background rebuild failed', { projectRoot, error: summarizeError(error) });
    });
  }
  return Promise.resolve(held.graph);
}

/**
 * Announce files this process just wrote, with the content written (null for
 * a removed file). Bumps the project-files epoch as
 * {@link noteProjectFilesChanged} does, and patches every held graph whose
 * root contains a written file, so the graph stays current without a rescan.
 * A graph that was already stale is patched but stays stale.
 */
export function noteSourceFilesWritten(written: ReadonlyMap<string, string | null>): void {
  const before = currentProjectFilesEpoch();
  noteProjectFilesChanged();
  const after = currentProjectFilesEpoch();
  for (const [root, held] of sharedGraphs) {
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    for (const [path, content] of written) {
      if (path.startsWith(prefix)) held.graph.updateFile(path, content);
    }
    if (held.epoch === before) held.epoch = after;
  }
}

