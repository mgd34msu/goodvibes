import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  ALLOWED_PLUGIN_EXTENSIONS,
  assertNoPluginImportMacros,
  bundleErrorText,
  bundleLimitedPluginSource,
  capturePluginDirectorySnapshot,
  createBundleCapabilityGuard,
  MAX_LIMITED_PLUGIN_FILE_BYTES,
  parseHookPackBundleFromDir,
  parsePolicyPackBundleFromDir,
  parseSkillBundleFromDir,
  pathInStyleSheet,
  pickStricterMinRuntimeVersion,
  planBundleActivation,
  readRegularFileNoFollow,
  validateBundleManifest,
  validatePluginManifest,
  type BundleManifestV1,
  type CapturedPluginDirectorySnapshot,
  type PluginPanelForm,
  type PluginPanelMetric,
  type PluginPanelProgress,
  type PluginPanelSection,
  type PluginPanelTab,
  type PluginPanelTable,
} from '@goodvibes/tools-core';
import { CONFINED_PLUGIN_BUILD_NS, publishPluginBuild } from './plugin-build-output.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export const MAX_PLUGIN_SNAPSHOT_FILE_BYTES = MAX_LIMITED_PLUGIN_FILE_BYTES; // 2 MiB
export const MAX_PLUGIN_SNAPSHOT_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_BUNDLED_NPM_FILES = 250;
export const MAX_BUNDLED_NPM_BYTES = 4 * 1024 * 1024; // 4 MiB

const NODE_AND_BUN_BUILTIN_MODULES: ReadonlySet<string> = new Set([
  'bun',
  ...builtinModules.flatMap((m) => (m.startsWith('node:') ? [m, m.slice(5)] : [m, `node:${m}`])),
]);

const NATIVE_ADDON_EXTENSIONS = new Set(['.node', '.wasm']);

function isDisallowedBuiltinSpecifier(specifier: string): boolean {
  if (specifier === 'bun' || specifier.startsWith('node:') || specifier.startsWith('bun:')) {
    return true;
  }
  if (NODE_AND_BUN_BUILTIN_MODULES.has(specifier)) {
    return true;
  }
  const slashIdx = specifier.indexOf('/');
  if (slashIdx > 0 && !specifier.startsWith('@')) {
    const root = specifier.slice(0, slashIdx);
    if (NODE_AND_BUN_BUILTIN_MODULES.has(root)) {
      return true;
    }
  }
  return false;
}

function assertNotNativeAddonSpecifier(specifier: string, contextLabel?: string): void {
  const lower = specifier.toLowerCase();
  for (const ext of NATIVE_ADDON_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      const suffix = contextLabel ? ` in "${contextLabel}"` : '';
      throw new Error(`Plugin build refused native/WASM addon import "${specifier}"${suffix}`);
    }
  }
}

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
/** All style sheets the plugin imports, as one file next to the built script. */
const BUILT_STYLE_SHEET = 'index.css';
/** Pictures a style sheet can use. A panel's page loads nothing else, so they are written into the sheet. */
const PICTURE_TYPES: ReadonlyMap<string, string> = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml'],
]);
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
  readonly bundleNpm: boolean;
  /** What else lies in `outDir`: not from a build, and left as it is. */
  readonly otherFiles: readonly string[];
}

function isPathInsideOrSame(parentAbs: string, candidateAbs: string): boolean {
  const rel = relative(parentAbs, candidateAbs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isStrictlyInside(parentAbs: string, candidateAbs: string): boolean {
  const rel = relative(parentAbs, candidateAbs);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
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
    if (spec === 'bun' || URL_SCHEME_RE.test(spec) || isDisallowedBuiltinSpecifier(spec)) {
      throw new Error(`Plugin build refused disallowed import scheme or builtin "${spec}" in "${relLabel}"`);
    }
    assertNotNativeAddonSpecifier(spec, relLabel);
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

function buildLoaderForExt(ext: string): 'ts' | 'tsx' | 'js' | 'jsx' | 'json' | 'css' | 'text' | 'file' {
  if (PICTURE_TYPES.has(ext)) return 'file';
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
  allowedExtensions: { has(ext: string): boolean } = BUILD_SOURCE_EXTENSIONS,
): string | null {
  const absBase = resolve(basePath);
  assertPrefixHasNoForbiddenSegmentsOrSymlinks(srcReal, absBase, allowSymlinksInsideNodeModules);
  const baseExt = extname(absBase).toLowerCase();
  const candidates: string[] = [];
  if (allowedExtensions.has(baseExt)) {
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
      if (!allowedExtensions.has(ext)) {
        throw new Error(`Plugin build refused unsupported extension "${ext}"`);
      }
      return resolved;
    }
    if (lst.isDirectory()) {
      continue;
    }
    if (lst.isFile()) {
      const ext = extname(cand).toLowerCase();
      if (!allowedExtensions.has(ext)) {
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
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = resolveExportConditions(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof node !== 'object') return null;
  const rec = node as Record<string, unknown>;
  for (const cond of ['browser', 'import', 'module', 'default', 'require']) {
    if (Object.hasOwn(rec, cond)) {
      const hit = resolveExportConditions(rec[cond], depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

type BuildPackageExportResolution =
  | { readonly matched: false }
  | { readonly matched: true; readonly target: string | null };

function resolvePackageJsonExport(exportsField: unknown, subpathKey: string): BuildPackageExportResolution {
  if (exportsField === undefined) return { matched: false };
  if (exportsField === null) return { matched: true, target: null };
  if (typeof exportsField === 'string') {
    return subpathKey === '.' ? { matched: true, target: exportsField } : { matched: true, target: null };
  }
  if (Array.isArray(exportsField)) {
    return subpathKey === '.'
      ? { matched: true, target: resolveExportConditions(exportsField, 1) }
      : { matched: true, target: null };
  }
  if (typeof exportsField !== 'object') return { matched: false };
  const rec = exportsField as Record<string, unknown>;
  const keys = Object.keys(rec);
  const hasSubpathKeys = keys.some((k) => k === '.' || k.startsWith('./'));
  if (!hasSubpathKeys) {
    return subpathKey === '.'
      ? { matched: true, target: resolveExportConditions(rec, 1) }
      : { matched: true, target: null };
  }
  if (Object.hasOwn(rec, subpathKey)) {
    const val = rec[subpathKey];
    if (val === null) return { matched: true, target: null };
    return { matched: true, target: resolveExportConditions(val, 1) };
  }
  let bestPattern: { readonly key: string; readonly prefixLen: number; readonly matchedPart: string } | null = null;
  for (const key of keys) {
    const starIdx = key.indexOf('*');
    if (starIdx === -1 || key.indexOf('*', starIdx + 1) !== -1) continue;
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (
      subpathKey.startsWith(prefix)
      && subpathKey.endsWith(suffix)
      && subpathKey.length >= prefix.length + suffix.length
    ) {
      const matchedPart = subpathKey.slice(prefix.length, subpathKey.length - suffix.length);
      if (!bestPattern || prefix.length > bestPattern.prefixLen) {
        bestPattern = { key, prefixLen: prefix.length, matchedPart };
      }
    }
  }
  if (bestPattern) {
    const val = rec[bestPattern.key];
    if (val === null) return { matched: true, target: null };
    const template = resolveExportConditions(val, 1);
    if (!template || bestPattern.matchedPart.includes('..') || bestPattern.matchedPart.includes('\0') || bestPattern.matchedPart.includes('\\')) {
      return { matched: true, target: null };
    }
    return { matched: true, target: template.replaceAll('*', bestPattern.matchedPart) };
  }
  return { matched: true, target: null };
}

function resolvePluginNodeModulesReal(srcReal: string, specifier: string): string {
  const nmPath = join(srcReal, 'node_modules');
  let lst;
  try {
    lst = lstatSync(nmPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `Plugin build could not resolve bare import "${specifier}": "${nmPath}" does not exist (upward node_modules lookup is forbidden).`,
      );
    }
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new Error('Plugin build refused symbolic link at "node_modules".');
  }
  if (!lst.isDirectory()) {
    throw new Error('Plugin build refused non-directory "node_modules".');
  }
  const nmReal = realpathSync(nmPath);
  if (!isStrictlyInside(srcReal, nmReal)) {
    throw new Error('Plugin build refused "node_modules" escaping source directory.');
  }
  return nmReal;
}

function resolveConfinedBareImport(
  srcReal: string,
  nodeModulesReal: string,
  importerReal: string,
  specifier: string,
): string {
  if (specifier.includes('\\') || specifier.includes('\0')) {
    throw new Error(`Plugin build refused malformed bare import "${specifier}"`);
  }
  if (URL_SCHEME_RE.test(specifier) || isDisallowedBuiltinSpecifier(specifier)) {
    throw new Error(`Plugin build refused disallowed import scheme or builtin: "${specifier}"`);
  }
  assertNotNativeAddonSpecifier(specifier);
  const parts = specifier.split('/');
  if (parts.length === 0 || parts.some((p) => !p || p === '.' || p === '..' || isForbiddenSegment(p))) {
    throw new Error(`Plugin build refused unsafe bare import "${specifier}"`);
  }
  let pkgName: string;
  let subpath: string;
  if (specifier.startsWith('@')) {
    if (parts.length < 2 || parts[0]!.length < 2) {
      throw new Error(`Plugin build refused incomplete scoped import "${specifier}"`);
    }
    pkgName = `${parts[0]!}/${parts[1]!}`;
    subpath = parts.slice(2).join('/');
  } else {
    pkgName = parts[0]!;
    subpath = parts.slice(1).join('/');
  }

  // Strictly confined to `<srcReal>/node_modules/` (plus nested node_modules inside it) — NEVER walk above `srcReal`.
  const candidateNmDirs: string[] = [];
  if (isStrictlyInside(nodeModulesReal, importerReal)) {
    let curDir = dirname(importerReal);
    while (isStrictlyInside(nodeModulesReal, curDir)) {
      candidateNmDirs.push(join(curDir, 'node_modules'));
      const parent = dirname(curDir);
      if (parent === curDir) break;
      curDir = parent;
    }
  }
  candidateNmDirs.push(nodeModulesReal);

  for (const nmDir of candidateNmDirs) {
    let nmStat;
    try {
      nmStat = lstatSync(nmDir);
    } catch {
      continue;
    }
    if (nmStat.isSymbolicLink()) {
      throw new Error(`Plugin build refused symbolic link at "${relative(srcReal, nmDir).split(sep).join('/')}"`);
    }
    if (!nmStat.isDirectory()) continue;
    const nmDirReal = realpathSync(nmDir);
    if (!isPathInsideOrSame(nodeModulesReal, nmDirReal)) {
      throw new Error(`Plugin build refused node_modules escaping "${nodeModulesReal}"`);
    }

    if (specifier.startsWith('@')) {
      const scopeDir = join(nmDirReal, parts[0]!);
      try {
        const scopeStat = lstatSync(scopeDir);
        const scopeReal = scopeStat.isSymbolicLink() ? realpathSync(scopeDir) : scopeDir;
        if (!isStrictlyInside(nodeModulesReal, scopeReal)) {
          throw new Error(`Plugin build refused scoped package "${pkgName}" escaping node_modules`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
    }

    const pkgDir = join(nmDirReal, ...pkgName.split('/'));
    if (!existsSync(pkgDir)) continue;
    const pkgDirReal = realpathSync(pkgDir);
    if (!isStrictlyInside(nodeModulesReal, pkgDirReal)) {
      throw new Error(`Plugin build refused package "${pkgName}" escaping node_modules directory`);
    }
    const pkgRelParts = relative(srcReal, pkgDirReal).split(sep).filter(Boolean);
    if (pkgRelParts.some((p) => isForbiddenSegment(p))) {
      throw new Error(`Plugin build refused forbidden package target for "${pkgName}"`);
    }

    const verifyInsidePkg = (candidate: string | null): string | null => {
      if (!candidate) return null;
      if (!isStrictlyInside(pkgDirReal, candidate) || !isStrictlyInside(nodeModulesReal, candidate)) {
        throw new Error(`Plugin build refused package "${pkgName}" entry escaping package or node_modules directory`);
      }
      assertNotNativeAddonSpecifier(candidate);
      return candidate;
    };

    const pkgJsonPath = join(pkgDirReal, 'package.json');
    if (existsSync(pkgJsonPath)) {
      const pkgJsonReal = assertConfinedPluginBuildPath(srcReal, pkgJsonPath, true);
      if (!isStrictlyInside(pkgDirReal, pkgJsonReal) || !isStrictlyInside(nodeModulesReal, pkgJsonReal)) {
        throw new Error(`Plugin build refused package.json escaping package "${pkgName}"`);
      }
      const rawPkg = JSON.parse(
        readRegularFileNoFollow(pkgJsonReal, MAX_PLUGIN_SNAPSHOT_FILE_BYTES).toString('utf8'),
      ) as Record<string, unknown>;
      const subpathKey = subpath ? `./${subpath}` : '.';
      const exportRes = resolvePackageJsonExport(rawPkg['exports'], subpathKey);
      if (exportRes.matched) {
        if (!exportRes.target) {
          throw new Error(`Plugin build refused unexported subpath "${subpathKey}" in package "${pkgName}"`);
        }
        assertNotNativeAddonSpecifier(exportRes.target);
        const found = verifyInsidePkg(probeConfinedCandidate(srcReal, resolve(pkgDirReal, exportRes.target), true));
        if (found) return found;
        throw new Error(`Plugin build could not resolve package.json export "${exportRes.target}" for "${specifier}"`);
      }
      if (!subpath) {
        const directFields = [rawPkg['browser'], rawPkg['module'], rawPkg['main']];
        for (const field of directFields) {
          if (typeof field === 'string' && field.trim()) {
            const trimmed = field.trim();
            assertNotNativeAddonSpecifier(trimmed);
            const found = verifyInsidePkg(probeConfinedCandidate(srcReal, resolve(pkgDirReal, trimmed), true));
            if (found) return found;
          }
        }
      }
    }

    const fallbackBase = subpath ? resolve(pkgDirReal, subpath) : pkgDirReal;
    const fallbackFound = verifyInsidePkg(probeConfinedCandidate(srcReal, fallbackBase, true));
    if (fallbackFound) return fallbackFound;
  }

  throw new Error(`Plugin build could not resolve bare import "${specifier}" inside "${nodeModulesReal}"`);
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

interface PluginBuildInput {
  readonly srcDir: string;
  readonly outDir: string;
  readonly bundleNpm?: boolean | undefined;
  readonly maxBundledFiles?: number | undefined;
  readonly maxBundledBytes?: number | undefined;
  /** Where the files of each build are written down, so that the next one replaces only those. */
  readonly recordFile?: string | undefined;
}

/**
 * Bundle a plugin directory with confined `Bun.build({ target: 'browser', env: 'disable', external: ['@goodvibes/plugin-sdk'] })`
 * into a self-contained output directory with `manifest.json` / `goodvibes-bundle.json`,
 * ZERO `node_modules/`, and ZERO symlinks.
 *
 * The build is made and checked in a folder of its own and then moved to `outDir`, where only files of an
 * earlier build are replaced.
 *
 * Bare npm package imports from `<srcDir>/node_modules/` are OFF by default and require explicit
 * `bundleNpm: true` (`goodvibes plugin build --bundle-npm`).
 */
export async function buildPluginPackage(input: PluginBuildInput): Promise<PluginBuildResult> {
  const stagedDir = realpathSync(mkdtempSync(join(tmpdir(), 'goodvibes-plugin-build-')));
  try {
    const built = await buildPluginInto(stagedDir, input);
    const { otherFiles } = publishPluginBuild({
      stagedDir,
      outDir: built.outDir,
      srcDir: built.srcDir,
      recordFile: input.recordFile,
    });
    return { ...built, otherFiles };
  } finally {
    rmSync(stagedDir, { recursive: true, force: true });
  }
}

async function buildPluginInto(
  stagedDir: string,
  input: PluginBuildInput,
): Promise<Omit<PluginBuildResult, 'otherFiles'>> {
  const bundleNpm = input.bundleNpm === true;
  const maxBundledFiles = Math.max(
    1,
    Math.min(Math.floor(input.maxBundledFiles ?? MAX_BUNDLED_NPM_FILES), MAX_BUNDLED_NPM_FILES),
  );
  const maxBundledBytes = Math.max(
    1,
    Math.min(Math.floor(input.maxBundledBytes ?? MAX_BUNDLED_NPM_BYTES), MAX_BUNDLED_NPM_BYTES),
  );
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
  let validatedBundleManifest: BundleManifestV1 | undefined;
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
    validatedBundleManifest = bRes.manifest;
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

  const effectiveMinRuntimeVersion = pickStricterMinRuntimeVersion(
    typeof parsedBundleObj?.['minRuntimeVersion'] === 'string' ? parsedBundleObj['minRuntimeVersion'] : undefined,
    typeof parsedManifestObj?.['minRuntimeVersion'] === 'string' ? parsedManifestObj['minRuntimeVersion'] : undefined,
  );

  // Non-code capability bundles (`skill`, `hook-pack`, `policy-pack`) pack directly without demanding a JS/TS entrypoint.
  if (validatedBundleManifest && validatedBundleManifest.kind !== 'plugin') {
    let totalCopiedBytes = 0;
    const copyNonCodeDir = (dirAbs: string): void => {
      const entries = readdirSync(dirAbs).sort((a, b) => a.localeCompare(b));
      for (const entry of entries) {
        const full = join(dirAbs, entry);
        if (isPathInsideOrSame(outCanonical, full)) continue;
        if (entry === 'node_modules' || entry.toLowerCase() === '.git' || entry === '.bundle-grant.json') {
          continue;
        }
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) {
          throw new Error(`Refused symlink inside bundle source directory: "${relative(srcReal, full)}"`);
        }
        const rel = relative(srcReal, full);
        const destAbs = join(stagedDir, rel);
        if (lst.isDirectory()) {
          mkdirSync(destAbs, { recursive: true });
          copyNonCodeDir(full);
          continue;
        }
        if (!lst.isFile()) {
          throw new Error(`Refused non-regular file inside bundle source directory: "${rel}"`);
        }
        if (rel === 'goodvibes-bundle.json' || rel === 'manifest.json') {
          continue;
        }
        const buf = readRegularFileNoFollow(full, MAX_PLUGIN_SNAPSHOT_FILE_BYTES);
        totalCopiedBytes += buf.byteLength;
        if (totalCopiedBytes > MAX_PLUGIN_SNAPSHOT_TOTAL_BYTES) {
          throw new Error(`Non-code bundle exceeded ${MAX_PLUGIN_SNAPSHOT_TOTAL_BYTES} byte total limit.`);
        }
        mkdirSync(dirname(destAbs), { recursive: true });
        writeFileSync(destAbs, buf);
      }
    };
    copyNonCodeDir(srcReal);

    const cleanedBundle: Record<string, unknown> = { ...(parsedBundleObj ?? {}) };
    if (effectiveMinRuntimeVersion !== undefined) {
      cleanedBundle['minRuntimeVersion'] = effectiveMinRuntimeVersion;
    }
    writeFileSync(join(stagedDir, 'goodvibes-bundle.json'), `${JSON.stringify(cleanedBundle, null, 2)}\n`, 'utf8');
    if (parsedManifestObj) {
      const cleanedManifest: Record<string, unknown> = { ...parsedManifestObj };
      delete cleanedManifest['codeDigests'];
      delete cleanedManifest['signature'];
      writeFileSync(join(stagedDir, 'manifest.json'), `${JSON.stringify(cleanedManifest, null, 2)}\n`, 'utf8');
    }

    assertNoSymlinksOrNodeModules(stagedDir);
    const effectiveManifest: BundleManifestV1 = effectiveMinRuntimeVersion !== undefined
      ? { ...validatedBundleManifest, minRuntimeVersion: effectiveMinRuntimeVersion }
      : validatedBundleManifest;
    let primaryEntry = 'goodvibes-bundle.json';
    if (effectiveManifest.kind === 'skill') {
      const skills = parseSkillBundleFromDir(stagedDir, effectiveManifest, cleanedBundle);
      primaryEntry = skills[0]?.path ?? 'SKILL.md';
    } else if (effectiveManifest.kind === 'hook-pack') {
      const plan = planBundleActivation(effectiveManifest, { trustTier: 'trusted' });
      const guard = createBundleCapabilityGuard(effectiveManifest.id, plan.activeCapabilities);
      parseHookPackBundleFromDir(stagedDir, effectiveManifest, cleanedBundle, guard, 'trusted');
      primaryEntry = existsSync(join(stagedDir, 'hooks.json')) ? 'hooks.json' : 'goodvibes-bundle.json';
    } else if (effectiveManifest.kind === 'policy-pack') {
      parsePolicyPackBundleFromDir(stagedDir, effectiveManifest, cleanedBundle);
      primaryEntry = existsSync(join(stagedDir, 'policy.json'))
        ? 'policy.json'
        : existsSync(join(stagedDir, 'rules.json'))
          ? 'rules.json'
          : 'goodvibes-bundle.json';
    }
    const snapshot = capturePluginDirectorySnapshot(stagedDir, primaryEntry, {
      maxFileBytes: MAX_PLUGIN_SNAPSHOT_FILE_BYTES,
      maxTotalBytes: MAX_PLUGIN_SNAPSHOT_TOTAL_BYTES,
    });
    const totalCapturedBytes = Object.values(snapshot.fileContents).reduce((acc, b) => acc + b.byteLength, 0);
    return {
      srcDir: srcReal,
      outDir: outCanonical,
      entry: primaryEntry,
      files: Object.keys(snapshot.files).sort(),
      bundledBytes: totalCopiedBytes,
      totalCapturedBytes,
      bundleNpm: false,
    };
  }

  const entryAbs = resolve(srcReal, entryRel);
  if (!isPathInsideOrSame(srcReal, entryAbs) || !existsSync(entryAbs)) {
    throw new Error(`Plugin entrypoint "${entryRel}" not found inside "${srcReal}".`);
  }
  const entryReal = assertConfinedPluginBuildPath(srcReal, entryAbs, false);

  // AST-check local plugin source files BEFORE Bun.build sees them (blocks compile-time macros & symlinks).
  preScanSourceFilesForMacros(srcReal, outCanonical);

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

  const loadedVirtualPaths = new Set<string>();
  /** The files of the pictures the style sheets use, by the name Bun gets for them. */
  const pictures = new Map<string, string>();
  let cachedNodeModulesReal: string | undefined;
  const getNodeModulesReal = (specifier: string): string => {
    if (!cachedNodeModulesReal) {
      cachedNodeModulesReal = resolvePluginNodeModulesReal(srcReal, specifier);
    }
    return cachedNodeModulesReal;
  };

  let built: Awaited<ReturnType<typeof Bun.build>>;
  try {
    built = await Bun.build({
      entrypoints: [entryReal],
      target: 'browser',
      format: 'esm',
      packages: 'bundle',
      external: [VIRTUAL_PLUGIN_SDK_SPECIFIER],
      env: 'disable',
      naming: 'index.[ext]',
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
                const fromStyleSheet = /\.css$/i.test(args.importer ?? '');
                const isStyleImport = args.kind === 'import-rule';
                const wanted = fromStyleSheet ? pathInStyleSheet(args.path, isStyleImport) : args.path;
                if (wanted === undefined) return { path: args.path, external: true };
                if (args.path.includes('\0') || args.path.includes('?') || args.path.includes('#')) {
                  rejectBuild(`Plugin build refused import with illegal characters: "${args.path}"`);
                }
                assertNotNativeAddonSpecifier(args.path);
                if (wanted === 'bun' || URL_SCHEME_RE.test(wanted) || isDisallowedBuiltinSpecifier(wanted)) {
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
                const isPicture = fromStyleSheet && !isStyleImport;
                if (isPicture && !PICTURE_TYPES.has(extname(wanted).toLowerCase())) {
                  rejectBuild(
                    `Plugin build refused "${args.path}" in the style sheet "${relative(srcReal, importer).split(sep).join('/')}": a panel can use pictures there (${[...PICTURE_TYPES.keys()].join(', ')}), but no fonts or other files.`,
                  );
                }
                const isRelative =
                  wanted.startsWith('./')
                  || wanted.startsWith('../')
                  || wanted === '.'
                  || wanted === '..';
                if (isRelative) {
                  const importerInNodeModules =
                    cachedNodeModulesReal !== undefined && isStrictlyInside(cachedNodeModulesReal, importer);
                  const base = resolve(dirname(importer), wanted);
                  if (!importerInNodeModules && relative(srcReal, base).split(sep).includes('node_modules')) {
                    rejectBuild(
                      `Plugin build refused direct relative import into node_modules "${args.path}". Use bare package specifiers with --bundle-npm.`,
                    );
                  }
                  if (importerInNodeModules && !isStrictlyInside(cachedNodeModulesReal!, base)) {
                    rejectBuild(
                      `Plugin build refused relative import "${args.path}" escaping node_modules confinement.`,
                    );
                  }
                  const found = probeConfinedCandidate(srcReal, base, importerInNodeModules, isPicture ? PICTURE_TYPES : undefined);
                  // `@import "package/sheet.css"` is a file next to the sheet first, then one of a package.
                  const mayBePackage = isStyleImport && wanted !== args.path && bundleNpm;
                  if (!found && !mayBePackage) {
                    return rejectBuild(`Plugin build could not resolve relative import "${args.path}" inside "${srcReal}"`);
                  }
                  if (found) {
                    if (importerInNodeModules && !isStrictlyInside(cachedNodeModulesReal!, found)) {
                      rejectBuild(
                        `Plugin build refused resolved relative import "${args.path}" escaping node_modules confinement.`,
                      );
                    }
                    assertNotNativeAddonSpecifier(found);
                    const ext = extname(found);
                    // Bun reads the type of a picture from its name, and only in small letters.
                    const path = isPicture && ext !== ext.toLowerCase() ? `${toVirtualPath(found)}${ext.toLowerCase()}` : toVirtualPath(found);
                    if (isPicture) pictures.set(path, found);
                    return { path, namespace: CONFINED_PLUGIN_BUILD_NS };
                  }
                }
                if (!bundleNpm) {
                  return rejectBuild(
                    `Plugin build refused bare npm import "${args.path}": bundling node_modules is disabled by default. Re-run with --bundle-npm to opt in (strictly confined to <pluginDir>/node_modules/).`,
                  );
                }
                const nmReal = getNodeModulesReal(args.path);
                const resolvedBare = resolveConfinedBareImport(srcReal, nmReal, importer, args.path);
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
                if (bundleNpm && !loadedVirtualPaths.has(args.path) && loadedVirtualPaths.size >= maxBundledFiles) {
                  rejectBuild(
                    `Plugin build refused: exceeded maximum bundled file count (${maxBundledFiles} files).`,
                  );
                }
                loadedVirtualPaths.add(args.path);
                const candidateAbs = pictures.get(args.path) ?? fromVirtualPath(args.path);
                const relFromRoot = relative(srcReal, candidateAbs);
                const inNodeModules = relFromRoot.split(sep).includes('node_modules');
                if (inNodeModules && !bundleNpm) {
                  rejectBuild(`Plugin build refused loading from node_modules without --bundle-npm: "${relFromRoot}"`);
                }
                const safeReal = assertConfinedPluginBuildPath(srcReal, candidateAbs, inNodeModules);
                if (inNodeModules) {
                  const nmReal = getNodeModulesReal(args.path);
                  if (!isStrictlyInside(nmReal, safeReal)) {
                    rejectBuild(`Plugin build refused file escaping node_modules confinement: "${relFromRoot}"`);
                  }
                }
                assertNotNativeAddonSpecifier(safeReal);
                const ext = extname(safeReal).toLowerCase();
                const loader = buildLoaderForExt(ext);
                const bytes = readRegularFileNoFollow(safeReal, MAX_PLUGIN_SNAPSHOT_FILE_BYTES);
                if (loader === 'file') return { contents: bytes, loader };
                const source = bytes.toString('utf8');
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
    throw new Error(bundleErrorText(err));
  }
  if (!built.success) {
    if (pluginRejection) {
      throw pluginRejection;
    }
    const detail = built.logs.map((l) => l.message).filter(Boolean).join('; ') || 'Bun.build failed';
    throw new Error(`Plugin build failed: ${detail}`);
  }

  const builtEntry = 'index.js';
  const script = built.outputs.find((output) => output.kind === 'entry-point');
  if (!script) {
    throw new Error(`Plugin build did not produce expected entrypoint "${builtEntry}".`);
  }
  let code = await script.text();
  let css = await built.outputs.find((output) => output.path.endsWith('.css'))?.text();
  if (css !== undefined) {
    for (const output of built.outputs) {
      const type = PICTURE_TYPES.get(extname(output.path).toLowerCase());
      if (type === undefined) continue;
      const picture = Buffer.from(await output.arrayBuffer()).toString('base64');
      css = css.replaceAll(`"${output.path}"`, `"data:${type};base64,${picture}"`);
    }
    // The service takes the sheet along with the script, for the pages of the plugin's panels.
    code = `${code}import "./${BUILT_STYLE_SHEET}";\n`;
    writeFileSync(join(stagedDir, BUILT_STYLE_SHEET), css, 'utf8');
  }
  writeFileSync(join(stagedDir, builtEntry), code, 'utf8');
  const builtEntrySize = Buffer.byteLength(code, 'utf8') + Buffer.byteLength(css ?? '', 'utf8');
  if (bundleNpm && builtEntrySize > maxBundledBytes) {
    throw new Error(
      `Plugin build refused: bundled output (${builtEntrySize} bytes) exceeds maximum size (${maxBundledBytes} bytes).`,
    );
  }

  if (parsedManifestObj) {
    const cleanedManifest: Record<string, unknown> = { ...parsedManifestObj, main: builtEntry };
    delete cleanedManifest['codeDigests'];
    delete cleanedManifest['signature'];
    writeFileSync(join(stagedDir, 'manifest.json'), `${JSON.stringify(cleanedManifest, null, 2)}\n`, 'utf8');
  }
  if (parsedBundleObj) {
    const cleanedBundle: Record<string, unknown> = { ...parsedBundleObj };
    if ('main' in cleanedBundle) cleanedBundle['main'] = builtEntry;
    if ('entry' in cleanedBundle) cleanedBundle['entry'] = builtEntry;
    if (effectiveMinRuntimeVersion !== undefined) {
      cleanedBundle['minRuntimeVersion'] = effectiveMinRuntimeVersion;
    }
    writeFileSync(join(stagedDir, 'goodvibes-bundle.json'), `${JSON.stringify(cleanedBundle, null, 2)}\n`, 'utf8');
  }

  assertNoSymlinksOrNodeModules(stagedDir);
  const validated = await validatePluginDirectoryBundleAndLimits(stagedDir, builtEntry);

  return {
    srcDir: srcReal,
    outDir: outCanonical,
    entry: builtEntry,
    files: Object.keys(validated.snapshot.files).sort(),
    bundledBytes: validated.bundledBytes,
    totalCapturedBytes: validated.totalCapturedBytes,
    bundleNpm,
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
