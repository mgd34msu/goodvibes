import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  ALLOWED_PLUGIN_EXTENSIONS,
  assertNoPluginImportMacros,
  bundleLimitedPluginSource,
  capturePluginDirectorySnapshot,
  MAX_LIMITED_PLUGIN_FILE_BYTES,
  readRegularFileNoFollow,
  validateBundleManifest,
  validatePluginManifest,
  type CapturedPluginDirectorySnapshot,
  type PluginPanelForm,
  type PluginPanelMetric,
  type PluginPanelProgress,
  type PluginPanelSection,
  type PluginPanelTab,
  type PluginPanelTable,
} from '@goodvibes/tools-core';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export const MAX_PLUGIN_SNAPSHOT_FILE_BYTES = MAX_LIMITED_PLUGIN_FILE_BYTES; // 2 MiB
export const MAX_PLUGIN_SNAPSHOT_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MiB

const AST_CHECK_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);
const BUILD_SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.txt',
]);
const PROBE_EXTENSION_ORDER = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.css',
  '.txt',
] as const;
const CONFINED_PLUGIN_BUILD_NS = 'goodvibes-plugin-build-confined';
const VIRTUAL_PLUGIN_SDK_SPECIFIER = '@goodvibes/plugin-sdk';
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export interface PluginDirectoryDryRunResult {
  readonly snapshot: CapturedPluginDirectorySnapshot;
  readonly entry: string;
  readonly bundledFiles: readonly string[];
  readonly bundledBytes: number;
  readonly totalCapturedBytes: number;
}

export interface PluginBuildResult {
  readonly srcDir: string;
  readonly outDir: string;
  readonly entry: string;
  readonly files: readonly string[];
  readonly bundledBytes: number;
  readonly totalCapturedBytes: number;
}

function isPathInsideOrSame(parentAbs: string, candidateAbs: string): boolean {
  const rel = relative(parentAbs, candidateAbs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertNoSymlinksOrNodeModules(rootDir: string): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules') {
        throw new Error(`Build output contains forbidden "node_modules" directory at "${join(dir, entry)}".`);
      }
      const full = join(dir, entry);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new Error(`Build output contains forbidden symbolic link "${relative(rootDir, full)}".`);
      }
      if (lst.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(rootDir);
}

/**
 * Full dry-run validation for a plugin directory before `validate`, `sign`, or after `build`:
 * 1. Captures a symlink-free snapshot and enforces `<= 2 MiB`/file & `<= 8 MiB` total captured bytes.
 * 2. Runs AST import-macro checks (`assertNoPluginImportMacros`) across every JS/TS source file.
 * 3. Runs `bundleLimitedPluginSource` dry-run against the captured snapshot so broken bare imports,
 *    unresolved relative imports, syntax errors, and import macros fail fast.
 */
export async function validatePluginDirectoryBundleAndLimits(
  pluginDir: string,
  entryFile: string,
): Promise<PluginDirectoryDryRunResult> {
  const absDir = resolve(pluginDir);
  const snapshot = capturePluginDirectorySnapshot(absDir, entryFile, {
    maxFileBytes: MAX_PLUGIN_SNAPSHOT_FILE_BYTES,
    maxTotalBytes: MAX_PLUGIN_SNAPSHOT_TOTAL_BYTES,
    shouldCapture: () => true,
  });

  let totalCapturedBytes = 0;
  for (const relPosix of Object.keys(snapshot.files).sort()) {
    const captured = snapshot.fileContents[relPosix];
    if (!captured) {
      let actualSize: number | undefined;
      try {
        actualSize = lstatSync(join(snapshot.rootRealpath, ...relPosix.split('/'))).size;
      } catch {
        // ignore stat errors
      }
      if (actualSize !== undefined && actualSize > MAX_PLUGIN_SNAPSHOT_FILE_BYTES) {
        throw new Error(
          `Plugin file "${relPosix}" (${actualSize} bytes) exceeds per-file snapshot limit of ${MAX_PLUGIN_SNAPSHOT_FILE_BYTES} bytes (2 MiB).`,
        );
      }
      throw new Error(
        `Plugin directory exceeded total captured snapshot limit of ${MAX_PLUGIN_SNAPSHOT_TOTAL_BYTES} bytes (8 MiB) at "${relPosix}".`,
      );
    }
    if (captured.byteLength > MAX_PLUGIN_SNAPSHOT_FILE_BYTES) {
      throw new Error(
        `Plugin file "${relPosix}" (${captured.byteLength} bytes) exceeds per-file snapshot limit of ${MAX_PLUGIN_SNAPSHOT_FILE_BYTES} bytes (2 MiB).`,
      );
    }
    totalCapturedBytes += captured.byteLength;
    if (totalCapturedBytes > MAX_PLUGIN_SNAPSHOT_TOTAL_BYTES) {
      throw new Error(
        `Plugin directory total captured size (${totalCapturedBytes} bytes) exceeds snapshot limit of ${MAX_PLUGIN_SNAPSHOT_TOTAL_BYTES} bytes (8 MiB).`,
      );
    }

    const ext = posix.extname(relPosix).toLowerCase();
    if (AST_CHECK_EXTENSIONS.has(ext) && ALLOWED_PLUGIN_EXTENSIONS.has(ext)) {
      const sourceText = captured.toString('utf8');
      assertNoPluginImportMacros(sourceText, ext, relPosix);
      assertNoForbiddenBunScanImports(sourceText, ext, relPosix);
    }
  }

  const bundled = await bundleLimitedPluginSource(absDir, entryFile, { snapshot });
  return {
    snapshot,
    entry: entryFile,
    bundledFiles: bundled.files,
    bundledBytes: Buffer.byteLength(bundled.code, 'utf8'),
    totalCapturedBytes,
  };
}

function astExtForMacroCheck(ext: string): string {
  if (ext === '.mts' || ext === '.cts') return '.ts';
  return ext;
}

function bunScanLoaderForExt(ext: string): 'ts' | 'tsx' | 'js' | 'jsx' {
  switch (ext) {
    case '.ts':
    case '.mts':
    case '.cts':
      return 'ts';
    case '.tsx':
      return 'tsx';
    case '.jsx':
      return 'jsx';
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'js';
    default:
      throw new Error(`Plugin build refused unsupported script extension "${ext}"`);
  }
}

/**
 * Defense-in-depth scan using Bun's native non-executing `Transpiler.scanImports` lexer/parser
 * so any specifier visible to Bun's bundler (including parser-differential tricks) that targets
 * `bun`, URL schemes (`node:*`, `bun:*`, `file:*`, `http:*`, ...), absolute paths, illegal chars,
 * or forbidden `.git`/`.bundle-grant.json` segments is refused BEFORE `Bun.build` parses the file.
 */
function assertNoForbiddenBunScanImports(source: string, ext: string, relLabel: string): void {
  const loader = bunScanLoaderForExt(ext);
  let scanned: ReturnType<Bun.Transpiler['scanImports']>;
  try {
    const transpiler = new Bun.Transpiler({ loader, target: 'browser', macro: {} });
    scanned = transpiler.scanImports(source);
  } catch (err) {
    throw new Error(
      `Plugin build refused unparseable script "${relLabel}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  for (const imp of scanned) {
    const spec = imp.path;
    if (String(imp.kind) === 'macro') {
      throw new Error(`Plugin build refused import macro "${spec}" in "${relLabel}"`);
    }
    if (spec.includes('\0') || spec.includes('?') || spec.includes('#')) {
      throw new Error(`Plugin build refused import with illegal characters "${spec}" in "${relLabel}"`);
    }
    if (spec === 'bun' || URL_SCHEME_RE.test(spec)) {
      throw new Error(`Plugin build refused disallowed import scheme or builtin "${spec}" in "${relLabel}"`);
    }
    if (isAbsolute(spec) || spec.startsWith('/') || spec.startsWith('\\')) {
      throw new Error(`Plugin build refused absolute import path "${spec}" in "${relLabel}"`);
    }
    for (const seg of spec.split(/[\\/]/)) {
      if (isForbiddenSegment(seg)) {
        throw new Error(`Plugin build refused forbidden import segment "${seg}" in "${spec}" ("${relLabel}")`);
      }
    }
  }
}

/**
 * Canonicalize `--out` so ancestor/self checks against `srcReal` and `preScanSourceFilesForMacros`
 * exclusion work accurately even through symlinked parent directories (e.g., macOS `/tmp -> /private/tmp`
 * or symlinked workspaces), while always refusing a symlink at `--out` itself.
 */
function resolveCanonicalOutputDir(outDir: string): string {
  const absOut = resolve(outDir);
  try {
    const outStat = lstatSync(absOut);
    if (outStat.isSymbolicLink()) {
      throw new Error(`Refused --out "${absOut}": output path must not be a symbolic link.`);
    }
    if (!outStat.isDirectory()) {
      throw new Error(`Refused --out "${absOut}": output path exists and is not a directory.`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw err;
    }
  }

  const tailSegments: string[] = [];
  let cur = absOut;
  while (true) {
    try {
      const st = lstatSync(cur);
      if (!st.isDirectory() && !st.isSymbolicLink()) {
        throw new Error(`Refused --out "${absOut}": ancestor "${cur}" is not a directory.`);
      }
      const canonicalAncestor = realpathSync(cur);
      return tailSegments.length > 0
        ? join(canonicalAncestor, ...tailSegments.reverse())
        : canonicalAncestor;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
      const parent = dirname(cur);
      if (parent === cur) {
        return absOut;
      }
      tailSegments.push(basename(cur));
      cur = parent;
    }
  }
}

function buildLoaderForExt(ext: string): 'ts' | 'tsx' | 'js' | 'jsx' | 'json' | 'css' | 'text' {
  switch (ext) {
    case '.ts':
    case '.mts':
    case '.cts':
      return 'ts';
    case '.tsx':
      return 'tsx';
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'js';
    case '.jsx':
      return 'jsx';
    case '.json':
      return 'json';
    case '.css':
      return 'css';
    case '.txt':
      return 'text';
    default:
      throw new Error(`Plugin build refused unsupported source extension "${ext}"`);
  }
}

function isForbiddenSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return lower === '.git' || lower === '.bundle-grant.json';
}

function assertConfinedPluginBuildPath(
  srcReal: string,
  targetPath: string,
  allowSymlinksInsideNodeModules: boolean,
): string {
  const absTarget = resolve(targetPath);
  if (!isPathInsideOrSame(srcReal, absTarget)) {
    throw new Error(`Plugin build refused path outside source directory: "${targetPath}"`);
  }
  const rel = relative(srcReal, absTarget);
  const parts = rel.split(sep).filter(Boolean);
  let cur = srcReal;
  let insideNodeModules = false;
  for (const part of parts) {
    if (isForbiddenSegment(part)) {
      throw new Error(`Plugin build refused forbidden path segment "${part}" in "${rel.split(sep).join('/')}"`);
    }
    cur = join(cur, part);
    const lst = lstatSync(cur);
    if (part === 'node_modules') {
      if (lst.isSymbolicLink()) {
        throw new Error(`Plugin build refused symbolic link at "node_modules" in "${rel.split(sep).join('/')}"`);
      }
      insideNodeModules = true;
    } else if (lst.isSymbolicLink() && (!allowSymlinksInsideNodeModules || !insideNodeModules)) {
      throw new Error(`Plugin build refused symbolic link "${rel.split(sep).join('/')}" inside source directory`);
    }
  }
  const resolved = realpathSync(absTarget);
  if (!isPathInsideOrSame(srcReal, resolved)) {
    throw new Error(`Plugin build refused path escaping source directory after realpath: "${rel.split(sep).join('/')}"`);
  }
  const resolvedRel = relative(srcReal, resolved);
  const resolvedParts = resolvedRel.split(sep).filter(Boolean);
  for (const part of resolvedParts) {
    if (isForbiddenSegment(part)) {
      throw new Error(`Plugin build refused forbidden resolved path "${resolvedRel.split(sep).join('/')}"`);
    }
  }
  const finalStat = lstatSync(resolved);
  if (!finalStat.isFile()) {
    throw new Error(`Plugin build refused non-regular file "${resolvedRel.split(sep).join('/')}"`);
  }
  return resolved;
}

function assertPrefixHasNoForbiddenSegmentsOrSymlinks(
  srcReal: string,
  basePath: string,
  allowSymlinksInsideNodeModules: boolean,
): void {
  if (!isPathInsideOrSame(srcReal, basePath)) {
    throw new Error(`Plugin build refused path outside source directory: "${basePath}"`);
  }
  const rel = relative(srcReal, basePath);
  const parts = rel.split(sep).filter(Boolean);
  let cur = srcReal;
  let insideNodeModules = false;
  for (const part of parts) {
    if (isForbiddenSegment(part)) {
      throw new Error(`Plugin build refused forbidden path segment "${part}" in "${rel.split(sep).join('/')}"`);
    }
    cur = join(cur, part);
    let lst;
    try {
      lst = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') {
        break;
      }
      throw err;
    }
    if (part === 'node_modules') {
      if (lst.isSymbolicLink()) {
        throw new Error(`Plugin build refused symbolic link at "node_modules" in "${rel.split(sep).join('/')}"`);
      }
      insideNodeModules = true;
    } else if (lst.isSymbolicLink() && (!allowSymlinksInsideNodeModules || !insideNodeModules)) {
      throw new Error(`Plugin build refused symbolic link "${rel.split(sep).join('/')}" inside source directory`);
    }
  }
}

function probeConfinedCandidate(
  srcReal: string,
  basePath: string,
  allowSymlinksInsideNodeModules: boolean,
): string | null {
  const absBase = resolve(basePath);
  assertPrefixHasNoForbiddenSegmentsOrSymlinks(srcReal, absBase, allowSymlinksInsideNodeModules);
  const baseExt = extname(absBase).toLowerCase();
  const candidates: string[] = [];
  if (BUILD_SOURCE_EXTENSIONS.has(baseExt)) {
    candidates.push(absBase);
  } else {
    candidates.push(absBase);
    for (const ext of PROBE_EXTENSION_ORDER) {
      candidates.push(`${absBase}${ext}`);
    }
    for (const ext of PROBE_EXTENSION_ORDER) {
      candidates.push(join(absBase, `index${ext}`));
    }
  }

  for (const cand of candidates) {
    let lst;
    try {
      lst = lstatSync(cand);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      const resolved = assertConfinedPluginBuildPath(srcReal, cand, allowSymlinksInsideNodeModules);
      const ext = extname(resolved).toLowerCase();
      if (!BUILD_SOURCE_EXTENSIONS.has(ext)) {
        throw new Error(`Plugin build refused unsupported extension "${ext}"`);
      }
      return resolved;
    }
    if (lst.isDirectory()) {
      continue;
    }
    if (lst.isFile()) {
      const ext = extname(cand).toLowerCase();
      if (!BUILD_SOURCE_EXTENSIONS.has(ext)) {
        throw new Error(`Plugin build refused unsupported extension "${ext}"`);
      }
      return assertConfinedPluginBuildPath(srcReal, cand, allowSymlinksInsideNodeModules);
    }
    throw new Error(`Plugin build refused non-regular file "${relative(srcReal, cand).split(sep).join('/')}"`);
  }
  return null;
}

function resolveExportConditions(node: unknown, depth: number): string | null {
  if (depth > 8 || node === null || node === undefined) return null;
  if (typeof node === 'string') return node;
  if (typeof node !== 'object' || Array.isArray(node)) return null;
  const rec = node as Record<string, unknown>;
  for (const cond of ['browser', 'import', 'module', 'default', 'require']) {
    if (Object.hasOwn(rec, cond)) {
      const hit = resolveExportConditions(rec[cond], depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function resolvePackageJsonExport(exportsField: unknown, subpathKey: string): string | null {
  if (exportsField === null || exportsField === undefined) return null;
  if (typeof exportsField === 'string') {
    return subpathKey === '.' ? exportsField : null;
  }
  if (typeof exportsField !== 'object' || Array.isArray(exportsField)) return null;
  const rec = exportsField as Record<string, unknown>;
  if (Object.hasOwn(rec, subpathKey)) {
    return resolveExportConditions(rec[subpathKey], 1);
  }
  if (subpathKey === '.') {
    return resolveExportConditions(rec, 1);
  }
  return null;
}

function resolveConfinedBareImport(srcReal: string, importerReal: string, specifier: string): string {
  if (specifier.includes('\\') || specifier.includes('\0')) {
    throw new Error(`Plugin build refused malformed bare import "${specifier}"`);
  }
  const parts = specifier.split('/');
  if (parts.length === 0 || parts.some((p) => !p || p === '.' || p === '..' || isForbiddenSegment(p))) {
    throw new Error(`Plugin build refused unsafe bare import "${specifier}"`);
  }
  let pkgName: string;
  let subpath: string;
  if (specifier.startsWith('@')) {
    if (parts.length < 2) {
      throw new Error(`Plugin build refused incomplete scoped import "${specifier}"`);
    }
    pkgName = `${parts[0]!}/${parts[1]!}`;
    subpath = parts.slice(2).join('/');
  } else {
    pkgName = parts[0]!;
    subpath = parts.slice(1).join('/');
  }

  let curDir = dirname(importerReal);
  while (isPathInsideOrSame(srcReal, curDir)) {
    const nmDir = join(curDir, 'node_modules');
    let nmStat;
    try {
      nmStat = lstatSync(nmDir);
    } catch {
      nmStat = null;
    }
    if (nmStat) {
      if (nmStat.isSymbolicLink()) {
        throw new Error(`Plugin build refused symbolic link at "${relative(srcReal, nmDir).split(sep).join('/')}"`);
      }
      if (nmStat.isDirectory()) {
        const pkgDir = join(nmDir, ...pkgName.split('/'));
        if (existsSync(pkgDir)) {
          const pkgDirReal = realpathSync(pkgDir);
          if (!isPathInsideOrSame(srcReal, pkgDirReal)) {
            throw new Error(`Plugin build refused package "${pkgName}" escaping source directory`);
          }
          const pkgRelParts = relative(srcReal, pkgDirReal).split(sep).filter(Boolean);
          if (pkgRelParts.some((p) => isForbiddenSegment(p))) {
            throw new Error(`Plugin build refused forbidden package target for "${pkgName}"`);
          }

          const pkgJsonPath = join(pkgDirReal, 'package.json');
          if (existsSync(pkgJsonPath)) {
            const pkgJsonReal = assertConfinedPluginBuildPath(srcReal, pkgJsonPath, true);
            const rawPkg = JSON.parse(
              readRegularFileNoFollow(pkgJsonReal, MAX_PLUGIN_SNAPSHOT_FILE_BYTES).toString('utf8'),
            ) as Record<string, unknown>;
            const subpathKey = subpath ? `./${subpath}` : '.';
            const exportTarget = resolvePackageJsonExport(rawPkg['exports'], subpathKey);
            if (exportTarget) {
              const found = probeConfinedCandidate(srcReal, resolve(pkgDirReal, exportTarget), true);
              if (found) return found;
            }
            if (!subpath) {
              const directFields = [rawPkg['browser'], rawPkg['module'], rawPkg['main']];
              for (const field of directFields) {
                if (typeof field === 'string' && field.trim()) {
                  const found = probeConfinedCandidate(srcReal, resolve(pkgDirReal, field.trim()), true);
                  if (found) return found;
                }
              }
            }
          }

          const fallbackBase = subpath ? resolve(pkgDirReal, subpath) : pkgDirReal;
          const fallbackFound = probeConfinedCandidate(srcReal, fallbackBase, true);
          if (fallbackFound) return fallbackFound;
        }
      }
    }
    if (curDir === srcReal) break;
    const parent = dirname(curDir);
    if (parent === curDir) break;
    curDir = parent;
  }

  throw new Error(`Plugin build could not resolve bare import "${specifier}" inside "${srcReal}"`);
}

function preScanSourceFilesForMacros(srcRoot: string, skipOutDir: string): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '.git') continue;
      const full = join(dir, entry);
      if (isPathInsideOrSame(skipOutDir, full)) continue;
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new Error(
          `Plugin source directory contains forbidden symbolic link "${relative(srcRoot, full).split(sep).join('/')}".`,
        );
      }
      if (lst.isDirectory()) {
        walk(full);
        continue;
      }
      if (!lst.isFile()) continue;
      const ext = extname(entry).toLowerCase();
      if (!AST_CHECK_EXTENSIONS.has(ext)) continue;
      if (lst.size > MAX_PLUGIN_SNAPSHOT_FILE_BYTES) {
        throw new Error(
          `Source file "${relative(srcRoot, full)}" (${lst.size} bytes) exceeds ${MAX_PLUGIN_SNAPSHOT_FILE_BYTES} byte limit.`,
        );
      }
      const relPosix = relative(srcRoot, full).split(sep).join('/');
      const source = readRegularFileNoFollow(full, MAX_PLUGIN_SNAPSHOT_FILE_BYTES).toString('utf8');
      assertNoPluginImportMacros(source, astExtForMacroCheck(ext), relPosix);
      assertNoForbiddenBunScanImports(source, ext, relPosix);
    }
  };
  walk(srcRoot);
}

/**
 * Bundle a plugin directory with confined `Bun.build({ target: 'browser', env: 'disable', external: ['@goodvibes/plugin-sdk'] })`
 * into a clean, self-contained output directory with `manifest.json` / `goodvibes-bundle.json`,
 * ZERO `node_modules/`, and ZERO symlinks.
 */
export async function buildPluginPackage(input: {
  readonly srcDir: string;
  readonly outDir: string;
}): Promise<PluginBuildResult> {
  const absSrc = resolve(input.srcDir);
  if (!existsSync(absSrc) || !statSync(absSrc).isDirectory()) {
    throw new Error(`Plugin source directory does not exist: ${absSrc}`);
  }
  const srcReal = realpathSync(absSrc);
  const outCanonical = resolveCanonicalOutputDir(input.outDir);
  if (isPathInsideOrSame(outCanonical, srcReal)) {
    throw new Error(`Refused --out "${outCanonical}": output directory must not be the same as or an ancestor of source directory "${srcReal}".`);
  }

  const manifestPath = join(srcReal, 'manifest.json');
  const bundlePath = join(srcReal, 'goodvibes-bundle.json');
  const hasManifest = existsSync(manifestPath);
  const hasBundle = existsSync(bundlePath);
  if (!hasManifest && !hasBundle) {
    throw new Error(`Directory "${srcReal}" contains neither manifest.json nor goodvibes-bundle.json.`);
  }

  let parsedManifestObj: Record<string, unknown> | undefined;
  let parsedBundleObj: Record<string, unknown> | undefined;
  let entryRel = 'index.js';

  if (hasBundle) {
    const bundleReal = assertConfinedPluginBuildPath(srcReal, bundlePath, false);
    const raw = JSON.parse(
      readRegularFileNoFollow(bundleReal, MAX_PLUGIN_SNAPSHOT_FILE_BYTES).toString('utf8'),
    ) as Record<string, unknown>;
    const bRes = validateBundleManifest(raw);
    if (!bRes.ok) {
      throw new Error(`Invalid goodvibes-bundle.json: ${bRes.errors.join('; ')}`);
    }
    parsedBundleObj = { ...raw };
    if (typeof bRes.manifest.main === 'string' && bRes.manifest.main.trim()) {
      entryRel = bRes.manifest.main.trim();
    } else if (typeof bRes.manifest.entry === 'string' && bRes.manifest.entry.trim()) {
      entryRel = bRes.manifest.entry.trim();
    }
  }
  if (hasManifest) {
    const manifestReal = assertConfinedPluginBuildPath(srcReal, manifestPath, false);
    const raw = JSON.parse(
      readRegularFileNoFollow(manifestReal, MAX_PLUGIN_SNAPSHOT_FILE_BYTES).toString('utf8'),
    ) as Record<string, unknown>;
    const pRes = validatePluginManifest(raw);
    if (!pRes.ok) {
      throw new Error(`Invalid manifest.json: ${pRes.errors.join('; ')}`);
    }
    parsedManifestObj = { ...raw };
    if (typeof pRes.manifest.main === 'string' && pRes.manifest.main.trim()) {
      entryRel = pRes.manifest.main.trim();
    }
  }

  const entryAbs = resolve(srcReal, entryRel);
  if (!isPathInsideOrSame(srcReal, entryAbs) || !existsSync(entryAbs)) {
    throw new Error(`Plugin entrypoint "${entryRel}" not found inside "${srcReal}".`);
  }
  const entryReal = assertConfinedPluginBuildPath(srcReal, entryAbs, false);

  // AST-check local plugin source files BEFORE Bun.build sees them (blocks compile-time macros & symlinks).
  preScanSourceFilesForMacros(srcReal, outCanonical);

  if (existsSync(outCanonical)) {
    const preRmStat = lstatSync(outCanonical);
    if (preRmStat.isSymbolicLink() || !preRmStat.isDirectory()) {
      throw new Error(`Refused --out "${outCanonical}": output path must be a real directory.`);
    }
    rmSync(outCanonical, { recursive: true, force: true });
  }
  mkdirSync(outCanonical, { recursive: true });

  let pluginRejection: Error | undefined;
  const rejectBuild = (message: string): never => {
    const err = new Error(message);
    if (!pluginRejection) pluginRejection = err;
    throw err;
  };

  const virtualRoot = '/plugin';
  const toVirtualPath = (absReal: string): string => {
    const relPosix = relative(srcReal, absReal).split(sep).join('/');
    return `${virtualRoot}/${relPosix}`;
  };
  const fromVirtualPath = (vPath: string): string => {
    if (!vPath.startsWith(`${virtualRoot}/`)) {
      rejectBuild(`Plugin build refused unexpected virtual path: "${vPath}"`);
    }
    const relPosix = vPath.slice(virtualRoot.length + 1);
    return resolve(srcReal, ...relPosix.split('/'));
  };

  let built: Awaited<ReturnType<typeof Bun.build>>;
  try {
    built = await Bun.build({
      entrypoints: [entryReal],
      outdir: outCanonical,
      target: 'browser',
      format: 'esm',
      packages: 'bundle',
      external: [VIRTUAL_PLUGIN_SDK_SPECIFIER],
      env: 'disable',
      naming: 'index.js',
      plugins: [
        {
          name: 'goodvibes-confined-plugin-build',
          setup(build) {
            build.onResolve({ filter: /.*/ }, (args) => {
              try {
                if ((args.kind as string) === 'macro') {
                  rejectBuild(`Plugin build refused import macro: "${args.path}"`);
                }
                if (args.path === VIRTUAL_PLUGIN_SDK_SPECIFIER) {
                  return { path: VIRTUAL_PLUGIN_SDK_SPECIFIER, external: true };
                }
                if (
                  args.path === entryReal
                  || (isAbsolute(args.path) && !args.importer && resolve(args.path) === entryReal)
                ) {
                  const safeEntry = assertConfinedPluginBuildPath(srcReal, args.path, false);
                  return { path: toVirtualPath(safeEntry), namespace: CONFINED_PLUGIN_BUILD_NS };
                }
                if (args.path.includes('\0') || args.path.includes('?') || args.path.includes('#')) {
                  rejectBuild(`Plugin build refused import with illegal characters: "${args.path}"`);
                }
                if (args.path === 'bun' || URL_SCHEME_RE.test(args.path)) {
                  rejectBuild(`Plugin build refused disallowed import scheme or builtin: "${args.path}"`);
                }
                if (isAbsolute(args.path) || args.path.startsWith('/') || args.path.startsWith('\\')) {
                  rejectBuild(`Plugin build refused absolute import path: "${args.path}"`);
                }
                const importer = args.importer?.startsWith(`${virtualRoot}/`)
                  ? fromVirtualPath(args.importer)
                  : args.importer && isPathInsideOrSame(srcReal, args.importer)
                    ? args.importer
                    : entryReal;
                const isRelative =
                  args.path.startsWith('./')
                  || args.path.startsWith('../')
                  || args.path === '.'
                  || args.path === '..';
                if (isRelative) {
                  const importerInNodeModules = relative(srcReal, importer).split(sep).includes('node_modules');
                  const base = resolve(dirname(importer), args.path);
                  const found = probeConfinedCandidate(srcReal, base, importerInNodeModules);
                  if (!found) {
                    return rejectBuild(`Plugin build could not resolve relative import "${args.path}" inside "${srcReal}"`);
                  }
                  return { path: toVirtualPath(found), namespace: CONFINED_PLUGIN_BUILD_NS };
                }
                const resolvedBare = resolveConfinedBareImport(srcReal, importer, args.path);
                return { path: toVirtualPath(resolvedBare), namespace: CONFINED_PLUGIN_BUILD_NS };
              } catch (err) {
                if (!pluginRejection) {
                  pluginRejection = err instanceof Error ? err : new Error(String(err));
                }
                throw err;
              }
            });

            build.onLoad({ filter: /.*/, namespace: CONFINED_PLUGIN_BUILD_NS }, (args) => {
              try {
                const candidateAbs = fromVirtualPath(args.path);
                const relFromRoot = relative(srcReal, candidateAbs);
                const inNodeModules = relFromRoot.split(sep).includes('node_modules');
                const safeReal = assertConfinedPluginBuildPath(srcReal, candidateAbs, inNodeModules);
                const ext = extname(safeReal).toLowerCase();
                const loader = buildLoaderForExt(ext);
                const source = readRegularFileNoFollow(safeReal, MAX_PLUGIN_SNAPSHOT_FILE_BYTES).toString('utf8');
                if (AST_CHECK_EXTENSIONS.has(ext)) {
                  const relPosix = relative(srcReal, safeReal).split(sep).join('/');
                  assertNoPluginImportMacros(source, astExtForMacroCheck(ext), relPosix);
                  assertNoForbiddenBunScanImports(source, ext, relPosix);
                }
                return { contents: source, loader };
              } catch (err) {
                if (!pluginRejection) {
                  pluginRejection = err instanceof Error ? err : new Error(String(err));
                }
                throw err;
              }
            });

            build.onLoad({ filter: /.*/ }, (args) => {
              rejectBuild(`Plugin build refused unconfined module load: "${args.path}"`);
            });
          },
        },
      ],
    });
  } catch (err) {
    if (pluginRejection) {
      throw pluginRejection;
    }
    throw err;
  }
  if (!built.success) {
    if (pluginRejection) {
      throw pluginRejection;
    }
    const detail = built.logs.map((l) => l.message).filter(Boolean).join('; ') || 'Bun.build failed';
    throw new Error(`Plugin build failed: ${detail}`);
  }

  const builtEntry = 'index.js';
  if (!existsSync(join(outCanonical, builtEntry))) {
    throw new Error(`Plugin build did not produce expected entrypoint "${builtEntry}".`);
  }

  if (parsedManifestObj) {
    const cleanedManifest: Record<string, unknown> = { ...parsedManifestObj, main: builtEntry };
    delete cleanedManifest['codeDigests'];
    delete cleanedManifest['signature'];
    writeFileSync(join(outCanonical, 'manifest.json'), `${JSON.stringify(cleanedManifest, null, 2)}\n`, 'utf8');
  }
  if (parsedBundleObj) {
    const cleanedBundle: Record<string, unknown> = { ...parsedBundleObj };
    if ('main' in cleanedBundle) cleanedBundle['main'] = builtEntry;
    if ('entry' in cleanedBundle) cleanedBundle['entry'] = builtEntry;
    writeFileSync(join(outCanonical, 'goodvibes-bundle.json'), `${JSON.stringify(cleanedBundle, null, 2)}\n`, 'utf8');
  }

  assertNoSymlinksOrNodeModules(outCanonical);
  const validated = await validatePluginDirectoryBundleAndLimits(outCanonical, builtEntry);

  return {
    srcDir: srcReal,
    outDir: outCanonical,
    entry: builtEntry,
    files: Object.keys(validated.snapshot.files).sort(),
    bundledBytes: validated.bundledBytes,
    totalCapturedBytes: validated.totalCapturedBytes,
  };
}

export interface StructuredPanelWidgetFields {
  readonly text?: string | undefined;
  readonly sections?: readonly PluginPanelSection[] | undefined;
  readonly metrics?: readonly PluginPanelMetric[] | undefined;
  readonly table?: PluginPanelTable | undefined;
  readonly markdown?: string | undefined;
  readonly progress?: readonly PluginPanelProgress[] | undefined;
  readonly form?: PluginPanelForm | undefined;
  readonly tabs?: readonly PluginPanelTab[] | undefined;
}

/** Render all declarative structured panel widgets into sanitized CLI text blocks. */
export function formatStructuredPanelWidgetsText(structured: StructuredPanelWidgetFields): string[] {
  const parts: string[] = [];
  if (Array.isArray(structured.tabs) && structured.tabs.length > 0) {
    const tabStrip = structured.tabs
      .map((t) => (t.active ? `[${sanitizeDisplayText(t.label)}]` : sanitizeDisplayText(t.label)))
      .join(' | ');
    parts.push(`Tabs: ${tabStrip}`);
  }
  if (typeof structured.text === 'string' && structured.text.length > 0) {
    parts.push(sanitizeDisplayText(structured.text));
  }
  if (Array.isArray(structured.metrics) && structured.metrics.length > 0) {
    const metricLines = structured.metrics.map((m) => {
      const toneTag = m.tone && m.tone !== 'default' ? ` [${sanitizeDisplayText(m.tone)}]` : '';
      return `  ${sanitizeDisplayText(m.label)}: ${sanitizeDisplayText(m.value)}${toneTag}`;
    });
    parts.push(`Metrics:\n${metricLines.join('\n')}`);
  }
  if (Array.isArray(structured.progress) && structured.progress.length > 0) {
    const progLines = structured.progress.map((p) => {
      const safeMax = Number.isFinite(p.max) && p.max > 0 ? p.max : 100;
      const safeVal = Number.isFinite(p.value) ? Math.max(0, Math.min(safeMax, p.value)) : 0;
      const pct = Math.round((safeVal / safeMax) * 100);
      const filled = Math.round((safeVal / safeMax) * 12);
      const bar = `${'#'.repeat(filled)}${'-'.repeat(Math.max(0, 12 - filled))}`;
      return `  ${sanitizeDisplayText(p.label)}: [${bar}] ${pct}% (${safeVal}/${safeMax})`;
    });
    parts.push(`Progress:\n${progLines.join('\n')}`);
  }
  if (structured.table && structured.table.columns.length > 0) {
    const cols = structured.table.columns.map((c) => sanitizeDisplayText(c));
    const rowLines = [
      `  ${cols.join(' | ')}`,
      `  ${cols.map((c) => '-'.repeat(Math.max(3, c.length))).join('-+-')}`,
      ...structured.table.rows.map((r) => `  ${r.map((cell) => sanitizeDisplayText(cell)).join(' | ')}`),
    ];
    parts.push(rowLines.join('\n'));
  }
  if (typeof structured.markdown === 'string' && structured.markdown.trim().length > 0) {
    parts.push(
      structured.markdown
        .split(/\r?\n/)
        .map((line) => sanitizeDisplayText(line))
        .join('\n'),
    );
  }
  if (Array.isArray(structured.sections)) {
    for (const sec of structured.sections) {
      if (sec.heading && sec.heading.trim()) {
        parts.push(`## ${sanitizeDisplayText(sec.heading.trim())}\n${sanitizeDisplayText(sec.body)}`);
      } else {
        parts.push(sanitizeDisplayText(sec.body));
      }
    }
  }
  if (structured.form && structured.form.fields.length > 0) {
    const fieldLines = structured.form.fields.map((f) => {
      const val = f.defaultValue !== undefined ? `=${sanitizeDisplayText(String(f.defaultValue))}` : '';
      return `  - ${sanitizeDisplayText(f.label)} (${sanitizeDisplayText(f.name)}: ${sanitizeDisplayText(f.kind)}${val})`;
    });
    const submit = sanitizeDisplayText(structured.form.submitLabel || 'Submit');
    parts.push(`Form [${sanitizeDisplayText(structured.form.actionId)} — ${submit}]:\n${fieldLines.join('\n')}`);
  }
  return parts;
}
