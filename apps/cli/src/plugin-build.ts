import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  ALLOWED_PLUGIN_EXTENSIONS,
  assertNoPluginImportMacros,
  bundleLimitedPluginSource,
  capturePluginDirectorySnapshot,
  MAX_LIMITED_PLUGIN_FILE_BYTES,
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
      assertNoPluginImportMacros(captured.toString('utf8'), ext, relPosix);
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

function preScanSourceFilesForMacros(srcRoot: string, skipOutDir: string): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '.git') continue;
      const full = join(dir, entry);
      if (isPathInsideOrSame(skipOutDir, full)) continue;
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) continue;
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
      assertNoPluginImportMacros(readFileSync(full, 'utf8'), ext, relPosix);
    }
  };
  walk(srcRoot);
}

/**
 * Bundle a plugin directory with `Bun.build({ target: 'browser', external: ['@goodvibes/plugin-sdk'], bundle: true })`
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
  const absOut = resolve(input.outDir);
  if (isPathInsideOrSame(absOut, srcReal)) {
    throw new Error(`Refused --out "${absOut}": output directory must not be the same as or an ancestor of source directory "${srcReal}".`);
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
    const raw = JSON.parse(readFileSync(bundlePath, 'utf8')) as Record<string, unknown>;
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
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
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
  const entryReal = realpathSync(entryAbs);
  if (!isPathInsideOrSame(srcReal, entryReal)) {
    throw new Error(`Plugin entrypoint "${entryRel}" escapes source directory "${srcReal}".`);
  }

  // AST-check local plugin source files BEFORE Bun.build sees them (blocks compile-time macros).
  preScanSourceFilesForMacros(srcReal, absOut);

  if (existsSync(absOut)) {
    rmSync(absOut, { recursive: true, force: true });
  }
  mkdirSync(absOut, { recursive: true });

  const built = await Bun.build({
    entrypoints: [entryReal],
    outdir: absOut,
    target: 'browser',
    format: 'esm',
    packages: 'bundle',
    external: ['@goodvibes/plugin-sdk'],
    naming: 'index.js',
  });
  if (!built.success) {
    const detail = built.logs.map((l) => l.message).filter(Boolean).join('; ') || 'Bun.build failed';
    throw new Error(`Plugin build failed: ${detail}`);
  }

  const builtEntry = 'index.js';
  if (!existsSync(join(absOut, builtEntry))) {
    throw new Error(`Plugin build did not produce expected entrypoint "${builtEntry}".`);
  }

  if (parsedManifestObj) {
    const cleanedManifest: Record<string, unknown> = { ...parsedManifestObj, main: builtEntry };
    delete cleanedManifest['codeDigests'];
    delete cleanedManifest['signature'];
    writeFileSync(join(absOut, 'manifest.json'), `${JSON.stringify(cleanedManifest, null, 2)}\n`, 'utf8');
  }
  if (parsedBundleObj) {
    const cleanedBundle: Record<string, unknown> = { ...parsedBundleObj };
    if ('main' in cleanedBundle) cleanedBundle['main'] = builtEntry;
    if ('entry' in cleanedBundle) cleanedBundle['entry'] = builtEntry;
    writeFileSync(join(absOut, 'goodvibes-bundle.json'), `${JSON.stringify(cleanedBundle, null, 2)}\n`, 'utf8');
  }

  assertNoSymlinksOrNodeModules(absOut);
  const validated = await validatePluginDirectoryBundleAndLimits(absOut, builtEntry);

  return {
    srcDir: srcReal,
    outDir: absOut,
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
