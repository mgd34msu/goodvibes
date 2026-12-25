import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { Lang, parse as parseAstGrep, type SgNode } from '@ast-grep/napi';
import ts from 'typescript';
import {
  ALL_PLUGIN_CAPABILITIES,
  HIGH_RISK_PLUGIN_CAPABILITIES,
  LIMITED_PLUGIN_CAPABILITIES,
  PLUGIN_HOOK_STAGES,
  PLUGIN_PANEL_SLOTS,
  SAFE_PLUGIN_CAPABILITIES,
} from '@goodvibes/plugin-sdk';
import {
  addressInStyleSheet,
  isStyleSheetImport,
  STYLE_SHEET_FILE_TYPES,
  StyleSheetAddresses,
  type LeftOutAddress,
} from './style-sheets.ts';
import {
  type CapturedPluginDirectorySnapshot,
  readRegularFileNoFollow,
} from './trust.ts';
import {
  ALLOWED_PLUGIN_EXTENSIONS,
  MAX_LIMITED_PLUGIN_FILE_BYTES,
} from './validators.ts';

const VIRTUAL_PLUGIN_ROOT = '/plugin';
export const VIRTUAL_PLUGIN_SDK_SPECIFIER = '@goodvibes/plugin-sdk';
const VIRTUAL_PLUGIN_SDK_NAMESPACE = 'goodvibes-plugin-sdk';
export const MAX_BUNDLED_NPM_FILES = 250;
export const MAX_BUNDLED_NPM_BYTES = 4 * 1024 * 1024;

export interface BundleLimitedPluginOptions {
  readonly snapshot?: CapturedPluginDirectorySnapshot | undefined;
  /**
   * Opt-in (default `false`): resolve bare npm package specifiers strictly inside
   * canonical `<pluginDir>/node_modules/` with zero upward directory walking,
   * symlink-escape rejection, Node/Bun built-in & native addon blocking, triple-parser
   * macro validation on every transitive file, and fail-closed file/byte caps.
   */
  readonly bundleNpm?: boolean | undefined;
  /** Optional lower cap on bundled file count (clamped to `MAX_BUNDLED_NPM_FILES`). */
  readonly maxBundledFiles?: number | undefined;
  /** Optional lower cap on bundled output bytes (clamped to `MAX_BUNDLED_NPM_BYTES`). */
  readonly maxBundledBytes?: number | undefined;
}

const NODE_AND_BUN_BUILTIN_MODULES: ReadonlySet<string> = new Set([
  'bun',
  ...builtinModules.flatMap((m) => (m.startsWith('node:') ? [m, m.slice(5)] : [m, `node:${m}`])),
]);

const NATIVE_ADDON_EXTENSIONS = new Set(['.node', '.wasm']);

const NPM_PROBE_EXTENSION_ORDER = [
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.ts',
  '.mts',
  '.cts',
  '.jsx',
  '.tsx',
] as const;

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

function assertNotNativeAddonPath(specifierOrPath: string): void {
  const lower = specifierOrPath.toLowerCase();
  for (const ext of NATIVE_ADDON_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      throw new Error(
        `Sandboxed plugin import refused: native/WASM addon "${specifierOrPath}" is not allowed.`,
      );
    }
  }
}

/**
 * Frozen, immutable, host-supplied virtual module injected into QuickJS-WASM plugin bundles
 * exclusively for the exact bare specifier `'@goodvibes/plugin-sdk'`.
 * Built directly from the `@goodvibes/plugin-sdk` runtime constants so zero drift is possible.
 */
const VIRTUAL_PLUGIN_SDK_SOURCE = [
  `export const SAFE_PLUGIN_CAPABILITIES = Object.freeze(${JSON.stringify(SAFE_PLUGIN_CAPABILITIES)});`,
  `export const LIMITED_PLUGIN_CAPABILITIES = Object.freeze(${JSON.stringify(LIMITED_PLUGIN_CAPABILITIES)});`,
  `export const HIGH_RISK_PLUGIN_CAPABILITIES = Object.freeze(${JSON.stringify(HIGH_RISK_PLUGIN_CAPABILITIES)});`,
  `export const ALL_PLUGIN_CAPABILITIES = Object.freeze(${JSON.stringify(ALL_PLUGIN_CAPABILITIES)});`,
  `export const PLUGIN_HOOK_STAGES = Object.freeze(${JSON.stringify(PLUGIN_HOOK_STAGES)});`,
  `export const PLUGIN_PANEL_SLOTS = Object.freeze(${JSON.stringify(PLUGIN_PANEL_SLOTS)});`,
  `export function definePlugin(plugin) {`,
  `  if (!plugin || typeof plugin.activate !== 'function') {`,
  `    throw new Error('definePlugin requires an object with an activate(api) function.');`,
  `  }`,
  `  return plugin;`,
  `}`,
  `Object.freeze(definePlugin);`,
  `export default Object.freeze({`,
  `  SAFE_PLUGIN_CAPABILITIES,`,
  `  LIMITED_PLUGIN_CAPABILITIES,`,
  `  HIGH_RISK_PLUGIN_CAPABILITIES,`,
  `  ALL_PLUGIN_CAPABILITIES,`,
  `  PLUGIN_HOOK_STAGES,`,
  `  PLUGIN_PANEL_SLOTS,`,
  `  definePlugin,`,
  `});`,
].join('\n');

function escapesRelativePath(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

function isConfinedWithin(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === '' || !escapesRelativePath(rel);
}

function isStrictlyInside(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel.length > 0 && !escapesRelativePath(rel);
}

function hasForbiddenSegment(relPath: string): boolean {
  return relPath
    .split(sep)
    .some((seg) => seg.toLowerCase() === '.git' || seg.toLowerCase() === '.bundle-grant.json');
}

function assertNoSymlinksAlongPath(rootReal: string, targetPath: string): string {
  const rel = relative(rootReal, targetPath);
  if (escapesRelativePath(rel)) {
    throw new Error(`Plugin file escapes plugin directory: "${targetPath}"`);
  }
  let cur = rootReal;
  for (const part of rel.split(sep).filter(Boolean)) {
    if (part.toLowerCase() === '.git') {
      throw new Error(`Refused ".git" path segment inside sandboxed plugin directory: "${rel}"`);
    }
    cur = join(cur, part);
    const lst = lstatSync(cur);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refused symlink inside sandboxed plugin directory: "${rel}"`);
    }
  }
  const resolved = realpathSync(targetPath);
  if (!isConfinedWithin(rootReal, resolved)) {
    throw new Error(`Plugin file escapes plugin directory after realpath: "${rel}"`);
  }
  return resolved;
}

function resolveRelativeImport(rootReal: string, importerReal: string, specifier: string): string {
  assertNotNativeAddonPath(specifier);
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw new Error(`Sandboxed plugin import refused: non-relative specifier "${specifier}" is not allowed.`);
  }
  if (specifier.includes('\0') || specifier.includes('?') || specifier.includes('#')) {
    throw new Error(`Sandboxed plugin import refused: illegal characters in specifier "${specifier}".`);
  }
  const base = resolve(dirname(importerReal), specifier);
  const relFromRoot = relative(rootReal, base).split(sep);
  if (
    relFromRoot.some(
      (seg) =>
        seg === 'node_modules'
        || seg.toLowerCase() === '.git'
        || seg.toLowerCase() === '.bundle-grant.json',
    )
  ) {
    throw new Error(`Sandboxed plugin import refused: forbidden path traversal or reserved file in "${specifier}".`);
  }
  const candidates: string[] = [];
  if (ALLOWED_PLUGIN_EXTENSIONS.has(extname(base).toLowerCase())) {
    candidates.push(base);
  } else {
    candidates.push(base);
    for (const ext of ALLOWED_PLUGIN_EXTENSIONS) {
      candidates.push(`${base}${ext}`);
    }
    for (const ext of ALLOWED_PLUGIN_EXTENSIONS) {
      candidates.push(join(base, `index${ext}`));
    }
  }
  for (const cand of candidates) {
    try {
      const st = statSync(cand);
      if (st.isFile()) {
        const ext = extname(cand).toLowerCase();
        if (!ALLOWED_PLUGIN_EXTENSIONS.has(ext)) {
          throw new Error(`Sandboxed plugin import refused: unsupported extension "${ext}"`);
        }
        const safeResolved = assertNoSymlinksAlongPath(rootReal, cand);
        const relPosixLower = relative(rootReal, safeResolved).split(sep).join('/').toLowerCase();
        if (relPosixLower === '.bundle-grant.json' || relPosixLower.endsWith('/.bundle-grant.json')) {
          throw new Error('Sandboxed plugin import refused: ".bundle-grant.json" is reserved and cannot be imported.');
        }
        return safeResolved;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
  }
  throw new Error(`Sandboxed plugin import "${specifier}" could not be resolved inside plugin directory.`);
}

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

type SupportedMacroCheckExt = '.js' | '.mjs' | '.cjs' | '.jsx' | '.ts' | '.mts' | '.cts' | '.tsx';

function normalizeMacroCheckExt(ext: string, displayPath: string): SupportedMacroCheckExt {
  const lower = ext.trim().toLowerCase();
  const withDot = lower.startsWith('.') ? lower : `.${lower}`;
  switch (withDot) {
    case '.js':
    case '.mjs':
    case '.cjs':
    case '.jsx':
    case '.ts':
    case '.mts':
    case '.cts':
    case '.tsx':
      return withDot;
    default:
      throw new Error(
        `Sandboxed source "${displayPath}" refused: unsupported extension "${ext}" for import macro validation.`,
      );
  }
}

function loaderForExt(ext: string): 'js' | 'jsx' | 'ts' | 'tsx' {
  switch (ext.toLowerCase()) {
    case '.tsx':
      return 'tsx';
    case '.ts':
    case '.mts':
    case '.cts':
      return 'ts';
    case '.jsx':
      return 'jsx';
    default:
      return 'js';
  }
}

function tsScriptKindForExt(ext: SupportedMacroCheckExt): ts.ScriptKind {
  switch (ext) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.jsx':
      return ts.ScriptKind.JSX;
    case '.ts':
    case '.mts':
    case '.cts':
      return ts.ScriptKind.TS;
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS;
  }
}

function astGrepLangForExt(ext: SupportedMacroCheckExt): Lang {
  switch (ext) {
    case '.tsx':
    case '.jsx':
      return Lang.Tsx;
    case '.ts':
    case '.mts':
    case '.cts':
      return Lang.TypeScript;
    case '.js':
    case '.mjs':
    case '.cjs':
      return Lang.JavaScript;
  }
}

function incrementSpecifierCount(counts: Map<string, number>, specifier: string): void {
  counts.set(specifier, (counts.get(specifier) ?? 0) + 1);
}

function assertMultisetCovered(
  bunCounts: ReadonlyMap<string, number>,
  tsCounts: ReadonlyMap<string, number>,
  kindLabel: string,
  displayPath: string,
): void {
  for (const [specifier, bunCount] of bunCounts.entries()) {
    const tsCount = tsCounts.get(specifier) ?? 0;
    if (bunCount > tsCount) {
      throw new Error(
        `Sandboxed source "${displayPath}" refused: parser differential detected for ${kindLabel} "${specifier}" (Bun saw ${bunCount}, TypeScript AST saw ${tsCount}).`,
      );
    }
  }
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  return modifiers !== undefined && modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function isStaticStringLike(expr: ts.Expression): expr is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
  return ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr);
}

/**
 * Inspect untrusted JS/TS/JSX/TSX source with triple-parser agreement BEFORE passing it to
 * `Bun.Transpiler.transformSync` or `Bun.build` so Bun compile-time import macros
 * (`with { type: "macro" }` / `assert { type: "macro" }`) can NEVER execute inside the host Bun
 * process — even when a lexer/grammar differential exists between parsers:
 *
 * 1. TypeScript ECMA-262 AST (`ts.createSourceFile`) + syntactic diagnostics (`ts.transpileModule`):
 *    forbids all import attributes/assertions, non-literal or multi-arg dynamic `import()`, and
 *    collects the exact multiset of clean static/dynamic/require specifiers.
 * 2. Bun's native non-executing lexer (`new Bun.Transpiler({ loader, target: 'browser', macro: {} }).scanImports`):
 *    fails closed on any Bun syntax error and verifies every specifier Bun sees is accounted for
 *    by the TypeScript AST (eradicating parser-differential smuggling).
 * 3. Tree-sitter (`@ast-grep/napi`) defense-in-depth scan.
 */
export function assertNoPluginImportMacros(
  source: string,
  ext: string,
  displayPath: string,
  options?: { readonly forbidAllImportsAndExports?: boolean | undefined },
): void {
  const normalizedExt = normalizeMacroCheckExt(ext, displayPath);
  const loader = loaderForExt(normalizedExt);
  const forbidAll = options?.forbidAllImportsAndExports === true;
  const isJsx = normalizedExt === '.jsx' || normalizedExt === '.tsx';

  // Layer 1: TypeScript ECMA-262 AST walk + syntactic diagnostics check
  const virtualTsFileName = `source${normalizedExt}`;
  const sf = ts.createSourceFile(
    virtualTsFileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    tsScriptKindForExt(normalizedExt),
  );

  const tsStaticImportCounts = new Map<string, number>();
  const tsDynamicImportCounts = new Map<string, number>();
  const tsRequireCounts = new Map<string, number>();
  let hasJsxSyntax = false;

  const visitTs = (node: ts.Node): void => {
    if (ts.isImportAttributes(node) || ts.isImportAttribute(node)) {
      throw new Error(
        `Sandboxed source "${displayPath}" refused: import attributes/macros ("${node.getText(sf).slice(0, 64)}") are not allowed.`,
      );
    }
    if (ts.isImportDeclaration(node)) {
      if (node.attributes) {
        throw new Error(
          `Sandboxed source "${displayPath}" refused: import attributes/macros ("${node.attributes.getText(sf).slice(0, 64)}") are not allowed.`,
        );
      }
      if (forbidAll) {
        throw new Error('Codemode scripts cannot contain import or export declarations.');
      }
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        incrementSpecifierCount(tsStaticImportCounts, node.moduleSpecifier.text);
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.attributes) {
        throw new Error(
          `Sandboxed source "${displayPath}" refused: import attributes/macros ("${node.attributes.getText(sf).slice(0, 64)}") are not allowed.`,
        );
      }
      if (forbidAll) {
        throw new Error('Codemode scripts cannot contain import or export declarations.');
      }
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        incrementSpecifierCount(tsStaticImportCounts, node.moduleSpecifier.text);
      }
    } else if (ts.isExportAssignment(node)) {
      if (forbidAll) {
        throw new Error('Codemode scripts cannot contain import or export declarations.');
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (forbidAll) {
        throw new Error('Codemode scripts cannot contain import or export declarations.');
      }
      if (
        ts.isExternalModuleReference(node.moduleReference)
        && isStaticStringLike(node.moduleReference.expression)
      ) {
        incrementSpecifierCount(tsRequireCounts, node.moduleReference.expression.text);
      }
    } else if (ts.isImportTypeNode(node)) {
      if (node.attributes) {
        throw new Error(
          `Sandboxed source "${displayPath}" refused: import attributes/macros ("${node.attributes.getText(sf).slice(0, 64)}") are not allowed.`,
        );
      }
      if (forbidAll) {
        throw new Error('Codemode scripts cannot contain import or export declarations.');
      }
    } else if (forbidAll && hasExportModifier(node)) {
      throw new Error('Codemode scripts cannot contain import or export declarations.');
    }

    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (forbidAll) {
          throw new Error('Codemode scripts cannot contain import or export declarations.');
        }
        const firstArg = node.arguments[0];
        if (node.arguments.length !== 1 || !firstArg || !ts.isStringLiteral(firstArg)) {
          throw new Error(
            `Sandboxed source "${displayPath}" refused: dynamic import() with attributes or non-literal specifier is not allowed.`,
          );
        }
        incrementSpecifierCount(tsDynamicImportCounts, firstArg.text);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        const firstArg = node.arguments[0];
        if (firstArg && isStaticStringLike(firstArg)) {
          incrementSpecifierCount(tsRequireCounts, firstArg.text);
        }
      } else if (
        ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && node.expression.expression.text === 'require'
        && node.expression.name.text === 'resolve'
      ) {
        const firstArg = node.arguments[0];
        if (firstArg && isStaticStringLike(firstArg)) {
          incrementSpecifierCount(tsRequireCounts, firstArg.text);
        }
      }
    }

    if (
      ts.isJsxElement(node)
      || ts.isJsxSelfClosingElement(node)
      || ts.isJsxFragment(node)
    ) {
      hasJsxSyntax = true;
    }

    ts.forEachChild(node, visitTs);
  };
  visitTs(sf);

  const transpiled = ts.transpileModule(source, {
    fileName: virtualTsFileName,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      allowJs: true,
      ...(isJsx ? { jsx: ts.JsxEmit.Preserve } : {}),
    },
  });
  const syntaxDiag = (transpiled.diagnostics ?? []).find(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  if (syntaxDiag) {
    const msg = ts.flattenDiagnosticMessageText(syntaxDiag.messageText, ' ');
    throw new Error(
      `Sandboxed source "${displayPath}" refused: syntax error (TS${syntaxDiag.code}): ${msg.slice(0, 128)}`,
    );
  }

  // Bun's automatic JSX runtime synthesizes require-call entries for react / react/jsx-(dev-)runtime
  // (never import-statement or dynamic-import) when JSX elements are present in .jsx/.tsx files.
  if (isJsx && hasJsxSyntax && !forbidAll) {
    incrementSpecifierCount(tsRequireCounts, 'react');
    incrementSpecifierCount(tsRequireCounts, 'react/jsx-runtime');
    incrementSpecifierCount(tsRequireCounts, 'react/jsx-dev-runtime');
  }

  // Layer 2: Bun's native non-executing lexer (`scanImports` never executes macros)
  let bunImports: ReturnType<InstanceType<typeof Bun.Transpiler>['scanImports']>;
  try {
    const transpiler = new Bun.Transpiler({
      loader,
      target: 'browser',
      macro: {},
    });
    bunImports = transpiler.scanImports(source);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Sandboxed source "${displayPath}" refused: Bun parser error: ${msg.slice(0, 128)}`,
    );
  }

  if (forbidAll && bunImports.length > 0) {
    throw new Error('Codemode scripts cannot contain import or export declarations.');
  }

  const bunStaticCounts = new Map<string, number>();
  const bunDynamicCounts = new Map<string, number>();
  const bunRequireCounts = new Map<string, number>();

  for (const imp of bunImports) {
    switch (imp.kind) {
      case 'import-statement':
        incrementSpecifierCount(bunStaticCounts, imp.path);
        break;
      case 'dynamic-import':
        incrementSpecifierCount(bunDynamicCounts, imp.path);
        break;
      case 'require-call':
      case 'require-resolve':
        incrementSpecifierCount(bunRequireCounts, imp.path);
        break;
      default:
        throw new Error(
          `Sandboxed source "${displayPath}" refused: unexpected Bun import kind "${String(imp.kind)}" for "${imp.path}".`,
        );
    }
  }

  assertMultisetCovered(bunStaticCounts, tsStaticImportCounts, 'import-statement', displayPath);
  assertMultisetCovered(bunDynamicCounts, tsDynamicImportCounts, 'dynamic-import', displayPath);
  assertMultisetCovered(bunRequireCounts, tsRequireCounts, 'require-call', displayPath);

  // Layer 3: tree-sitter (`@ast-grep/napi`) defense-in-depth check
  const root = parseAstGrep(astGrepLangForExt(normalizedExt), source).root();
  const stack: SgNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const kind = String(node.kind());
    if (kind === 'import_attribute' || kind === 'import_assertion') {
      throw new Error(
        `Sandboxed source "${displayPath}" refused: import attributes/macros ("${node.text().slice(0, 64)}") are not allowed.`,
      );
    }
    if (kind === 'ERROR' || kind === 'MISSING') {
      throw new Error(
        `Sandboxed source "${displayPath}" refused: syntax error or unsupported construct near "${node.text().slice(0, 64)}".`,
      );
    }
    if (forbidAll && (kind === 'import_statement' || kind === 'export_statement')) {
      throw new Error('Codemode scripts cannot contain import or export declarations.');
    }
    if (kind === 'call_expression') {
      const callee = node.child(0);
      if (callee && String(callee.kind()) === 'import') {
        if (forbidAll) {
          throw new Error('Codemode scripts cannot contain import or export declarations.');
        }
        const argsNode = node.child(1);
        const namedArgs = argsNode ? argsNode.children().filter((c) => c.isNamed()) : [];
        if (namedArgs.length !== 1 || String(namedArgs[0]?.kind()) !== 'string') {
          throw new Error(
            `Sandboxed source "${displayPath}" refused: dynamic import() with attributes or non-literal specifier is not allowed.`,
          );
        }
      }
    }
    const children = node.children();
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i]!);
    }
  }
}

function resolveSnapshotRelativeImport(
  snapshot: CapturedPluginDirectorySnapshot,
  importerRelPosix: string,
  specifier: string,
): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw new Error(`Sandboxed plugin import refused: non-relative specifier "${specifier}" is not allowed.`);
  }
  if (specifier.includes('\0') || specifier.includes('?') || specifier.includes('#')) {
    throw new Error(`Sandboxed plugin import refused: illegal characters in specifier "${specifier}".`);
  }
  const importerDir = posix.dirname(importerRelPosix);
  const rawBase = posix.normalize(importerDir === '.' ? specifier : posix.join(importerDir, specifier));
  const base = rawBase.replace(/^\.\//, '');
  if (
    !base
    || base === '..'
    || base.startsWith('../')
    || base.startsWith('/')
  ) {
    throw new Error(`Plugin file escapes plugin directory: "${specifier}"`);
  }
  const segs = base.split('/');
  if (
    segs.some(
      (seg) =>
        seg === 'node_modules'
        || seg.toLowerCase() === '.git'
        || seg.toLowerCase() === '.bundle-grant.json',
    )
  ) {
    throw new Error(`Sandboxed plugin import refused: forbidden path traversal or reserved file in "${specifier}".`);
  }
  const candidates: string[] = [];
  if (ALLOWED_PLUGIN_EXTENSIONS.has(posix.extname(base).toLowerCase())) {
    candidates.push(base);
  } else {
    candidates.push(base);
    for (const ext of ALLOWED_PLUGIN_EXTENSIONS) {
      candidates.push(`${base}${ext}`);
    }
    for (const ext of ALLOWED_PLUGIN_EXTENSIONS) {
      candidates.push(posix.join(base, `index${ext}`));
    }
  }
  for (const cand of candidates) {
    if (Object.hasOwn(snapshot.files, cand) || Object.hasOwn(snapshot.fileContents, cand)) {
      const ext = posix.extname(cand).toLowerCase();
      if (!ALLOWED_PLUGIN_EXTENSIONS.has(ext)) {
        throw new Error(`Sandboxed plugin import refused: unsupported extension "${ext}"`);
      }
      const lower = cand.toLowerCase();
      if (lower === '.bundle-grant.json' || lower.endsWith('/.bundle-grant.json')) {
        throw new Error('Sandboxed plugin import refused: ".bundle-grant.json" is reserved and cannot be imported.');
      }
      if (!Object.hasOwn(snapshot.fileContents, cand)) {
        throw new Error(`Plugin file "${cand}" exceeds snapshot capture limit or was not captured.`);
      }
      return cand;
    }
  }
  throw new Error(`Sandboxed plugin import "${specifier}" could not be resolved inside plugin directory.`);
}

type PackageExportResolution =
  | { readonly matched: false }
  | { readonly matched: true; readonly target: string | null };

function resolveExportConditionNode(node: unknown, depth: number): string | null {
  if (depth > 8 || node === null || node === undefined) return null;
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = resolveExportConditionNode(item, depth + 1);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (typeof node !== 'object') return null;
  const rec = node as Record<string, unknown>;
  for (const cond of ['browser', 'import', 'module', 'default', 'require']) {
    if (Object.hasOwn(rec, cond)) {
      const hit = resolveExportConditionNode(rec[cond], depth + 1);
      if (hit !== null) return hit;
    }
  }
  return null;
}

function resolvePackageJsonExport(exportsField: unknown, subpathKey: string): PackageExportResolution {
  if (exportsField === undefined) return { matched: false };
  if (exportsField === null) return { matched: true, target: null };
  if (typeof exportsField === 'string') {
    return subpathKey === '.'
      ? { matched: true, target: exportsField }
      : { matched: true, target: null };
  }
  if (Array.isArray(exportsField)) {
    if (subpathKey !== '.') return { matched: true, target: null };
    return { matched: true, target: resolveExportConditionNode(exportsField, 1) };
  }
  if (typeof exportsField !== 'object') return { matched: false };
  const rec = exportsField as Record<string, unknown>;
  const keys = Object.keys(rec);
  const hasSubpathKeys = keys.some((k) => k === '.' || k.startsWith('./'));

  if (!hasSubpathKeys) {
    if (subpathKey !== '.') return { matched: true, target: null };
    return { matched: true, target: resolveExportConditionNode(rec, 1) };
  }

  if (Object.hasOwn(rec, subpathKey)) {
    const val = rec[subpathKey];
    if (val === null) return { matched: true, target: null };
    return { matched: true, target: resolveExportConditionNode(val, 1) };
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
    const template = resolveExportConditionNode(val, 1);
    if (template === null) return { matched: true, target: null };
    if (
      bestPattern.matchedPart.includes('..')
      || bestPattern.matchedPart.includes('\0')
      || bestPattern.matchedPart.includes('\\')
    ) {
      return { matched: true, target: null };
    }
    return { matched: true, target: template.replaceAll('*', bestPattern.matchedPart) };
  }

  return { matched: true, target: null };
}

function resolvePluginNodeModulesReal(rootReal: string, specifier: string): string {
  const nmPath = join(rootReal, 'node_modules');
  let lst;
  try {
    lst = lstatSync(nmPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `Sandboxed plugin npm import "${specifier}" refused: plugin directory has no local "node_modules/" (upward directory resolution is forbidden).`,
      );
    }
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new Error('Sandboxed plugin npm import refused: "node_modules" must not be a symbolic link.');
  }
  if (!lst.isDirectory()) {
    throw new Error('Sandboxed plugin npm import refused: "node_modules" is not a directory.');
  }
  const nmReal = realpathSync(nmPath);
  if (!isStrictlyInside(rootReal, nmReal)) {
    throw new Error('Sandboxed plugin npm import refused: "node_modules" escapes plugin directory.');
  }
  return nmReal;
}

function verifyConfinedNpmFile(
  rootReal: string,
  nodeModulesReal: string,
  allowedRootReal: string,
  candidatePath: string,
  specifierLabel: string,
): string {
  const logicalRel = relative(rootReal, candidatePath);
  if (escapesRelativePath(logicalRel) || hasForbiddenSegment(logicalRel)) {
    throw new Error(
      `Sandboxed plugin npm import "${specifierLabel}" refused: forbidden path or escape outside plugin node_modules.`,
    );
  }
  const resolved = realpathSync(candidatePath);
  if (!isStrictlyInside(nodeModulesReal, resolved) || !isStrictlyInside(allowedRootReal, resolved)) {
    throw new Error(
      `Sandboxed plugin npm import "${specifierLabel}" refused: symlink or resolved path escapes plugin node_modules confinement.`,
    );
  }
  const resolvedRel = relative(rootReal, resolved);
  if (hasForbiddenSegment(resolvedRel)) {
    throw new Error(
      `Sandboxed plugin npm import "${specifierLabel}" refused: resolved path targets forbidden segment.`,
    );
  }
  const st = lstatSync(resolved);
  if (!st.isFile()) {
    throw new Error(
      `Sandboxed plugin npm import "${specifierLabel}" refused: resolved target is not a regular file.`,
    );
  }
  assertNotNativeAddonPath(resolved);
  const ext = extname(resolved).toLowerCase();
  if (!ALLOWED_PLUGIN_EXTENSIONS.has(ext)) {
    throw new Error(
      `Sandboxed plugin npm import "${specifierLabel}" refused: unsupported extension "${ext}".`,
    );
  }
  return resolved;
}

function probeConfinedNpmFile(
  rootReal: string,
  nodeModulesReal: string,
  allowedRootReal: string,
  basePath: string,
  specifierLabel: string,
): string | null {
  const absBase = resolve(basePath);
  if (!isConfinedWithin(allowedRootReal, absBase) || !isConfinedWithin(nodeModulesReal, absBase)) {
    throw new Error(
      `Sandboxed plugin npm import "${specifierLabel}" refused: target path escapes confined package directory.`,
    );
  }
  assertNotNativeAddonPath(absBase);
  const baseExt = extname(absBase).toLowerCase();
  const candidates: string[] = [];
  if (ALLOWED_PLUGIN_EXTENSIONS.has(baseExt)) {
    candidates.push(absBase);
  } else {
    candidates.push(absBase);
    for (const ext of NPM_PROBE_EXTENSION_ORDER) {
      candidates.push(`${absBase}${ext}`);
    }
    for (const ext of NPM_PROBE_EXTENSION_ORDER) {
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
      let targetReal: string;
      try {
        targetReal = realpathSync(cand);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(
            `Sandboxed plugin npm import "${specifierLabel}" refused: broken symlink inside node_modules.`,
          );
        }
        throw err;
      }
      if (!isStrictlyInside(nodeModulesReal, targetReal) || !isStrictlyInside(allowedRootReal, targetReal)) {
        throw new Error(
          `Sandboxed plugin npm import "${specifierLabel}" refused: symlink escapes plugin node_modules confinement.`,
        );
      }
      const targetStat = lstatSync(targetReal);
      if (targetStat.isDirectory()) {
        continue;
      }
      return verifyConfinedNpmFile(rootReal, nodeModulesReal, allowedRootReal, cand, specifierLabel);
    }
    if (lst.isDirectory()) {
      continue;
    }
    if (lst.isFile()) {
      return verifyConfinedNpmFile(rootReal, nodeModulesReal, allowedRootReal, cand, specifierLabel);
    }
    throw new Error(
      `Sandboxed plugin npm import "${specifierLabel}" refused: non-regular file encountered.`,
    );
  }
  return null;
}

function resolvePackageDirEntry(
  rootReal: string,
  nodeModulesReal: string,
  pkgDirReal: string,
  subpath: string,
  specifierLabel: string,
): string | null {
  const pkgJsonPath = join(pkgDirReal, 'package.json');
  if (existsSync(pkgJsonPath)) {
    const pkgJsonReal = verifyConfinedNpmFile(
      rootReal,
      nodeModulesReal,
      pkgDirReal,
      pkgJsonPath,
      specifierLabel,
    );
    const rawPkg = JSON.parse(
      readRegularFileNoFollow(pkgJsonReal, MAX_LIMITED_PLUGIN_FILE_BYTES).toString('utf8'),
    ) as Record<string, unknown>;
    const subpathKey = subpath ? `./${subpath}` : '.';
    const exportRes = resolvePackageJsonExport(rawPkg['exports'], subpathKey);
    if (exportRes.matched) {
      if (exportRes.target === null) {
        throw new Error(
          `Sandboxed plugin npm import "${specifierLabel}" refused: subpath "${subpathKey}" is not exported by package.json.`,
        );
      }
      assertNotNativeAddonPath(exportRes.target);
      const found = probeConfinedNpmFile(
        rootReal,
        nodeModulesReal,
        pkgDirReal,
        resolve(pkgDirReal, exportRes.target),
        specifierLabel,
      );
      if (found) return found;
      throw new Error(
        `Sandboxed plugin npm import "${specifierLabel}" could not resolve package.json export "${exportRes.target}".`,
      );
    }
    if (!subpath) {
      const directFields = [rawPkg['browser'], rawPkg['module'], rawPkg['main']];
      for (const field of directFields) {
        if (typeof field === 'string' && field.trim()) {
          const trimmed = field.trim();
          assertNotNativeAddonPath(trimmed);
          const found = probeConfinedNpmFile(
            rootReal,
            nodeModulesReal,
            pkgDirReal,
            resolve(pkgDirReal, trimmed),
            specifierLabel,
          );
          if (found) return found;
        }
      }
    }
  }
  const fallbackBase = subpath ? resolve(pkgDirReal, subpath) : pkgDirReal;
  return probeConfinedNpmFile(rootReal, nodeModulesReal, pkgDirReal, fallbackBase, specifierLabel);
}

function resolveRelativeImportInNodeModules(
  rootReal: string,
  nodeModulesReal: string,
  importerReal: string,
  specifier: string,
): string {
  if (
    specifier !== '.'
    && specifier !== '..'
    && !specifier.startsWith('./')
    && !specifier.startsWith('../')
  ) {
    throw new Error(`Sandboxed plugin npm relative import refused: "${specifier}"`);
  }
  if (specifier.includes('\0') || specifier.includes('?') || specifier.includes('#') || specifier.includes('\\')) {
    throw new Error(`Sandboxed plugin npm import refused: illegal characters in "${specifier}".`);
  }
  assertNotNativeAddonPath(specifier);
  const base = resolve(dirname(importerReal), specifier);
  if (!isStrictlyInside(nodeModulesReal, base)) {
    throw new Error(
      `Sandboxed plugin npm import "${specifier}" refused: relative path escapes plugin node_modules confinement.`,
    );
  }
  try {
    const st = lstatSync(base);
    const baseReal = st.isSymbolicLink() ? realpathSync(base) : base;
    if (!isStrictlyInside(nodeModulesReal, baseReal)) {
      throw new Error(
        `Sandboxed plugin npm import "${specifier}" refused: symlink escapes plugin node_modules confinement.`,
      );
    }
    if (lstatSync(baseReal).isDirectory() && existsSync(join(baseReal, 'package.json'))) {
      const subResolved = resolvePackageDirEntry(rootReal, nodeModulesReal, baseReal, '', specifier);
      if (subResolved) return subResolved;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw err;
    }
  }
  const found = probeConfinedNpmFile(rootReal, nodeModulesReal, nodeModulesReal, base, specifier);
  if (!found) {
    throw new Error(`Sandboxed plugin npm import "${specifier}" could not be resolved inside plugin node_modules.`);
  }
  return found;
}

function resolveBundledNpmImport(
  rootReal: string,
  nodeModulesReal: string,
  importerReal: string,
  specifier: string,
): string {
  if (specifier.includes('\0') || specifier.includes('?') || specifier.includes('#') || specifier.includes('\\')) {
    throw new Error(`Sandboxed plugin npm import refused: illegal characters in "${specifier}".`);
  }
  if (isAbsolute(specifier) || specifier.startsWith('/')) {
    throw new Error(`Sandboxed plugin npm import refused: absolute path "${specifier}" is not allowed.`);
  }
  if (URL_SCHEME_RE.test(specifier) || isDisallowedBuiltinSpecifier(specifier)) {
    throw new Error(
      `Sandboxed plugin npm import refused: Node/Bun built-in or URL scheme "${specifier}" is not allowed.`,
    );
  }
  assertNotNativeAddonPath(specifier);

  const parts = specifier.split('/');
  if (
    parts.length === 0
    || parts.some((p) => !p || p === '.' || p === '..' || p.toLowerCase() === '.git' || p.toLowerCase() === '.bundle-grant.json')
  ) {
    throw new Error(`Sandboxed plugin npm import refused: unsafe specifier "${specifier}".`);
  }

  let pkgName: string;
  let subpath: string;
  if (specifier.startsWith('@')) {
    if (parts.length < 2 || parts[0]!.length < 2) {
      throw new Error(`Sandboxed plugin npm import refused: incomplete scoped package "${specifier}".`);
    }
    pkgName = `${parts[0]!}/${parts[1]!}`;
    subpath = parts.slice(2).join('/');
  } else {
    pkgName = parts[0]!;
    subpath = parts.slice(1).join('/');
  }

  // Only inspect node_modules strictly within `<pluginDirReal>/node_modules/` — NEVER walk above `pluginDir`.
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
      throw new Error(`Sandboxed plugin npm import "${specifier}" refused: nested node_modules symlink is not allowed.`);
    }
    if (!nmStat.isDirectory()) continue;
    const nmDirReal = realpathSync(nmDir);
    if (!isConfinedWithin(nodeModulesReal, nmDirReal)) {
      throw new Error(`Sandboxed plugin npm import "${specifier}" refused: node_modules escapes confinement.`);
    }

    if (specifier.startsWith('@')) {
      const scopeDir = join(nmDirReal, parts[0]!);
      try {
        const scopeStat = lstatSync(scopeDir);
        const scopeReal = scopeStat.isSymbolicLink() ? realpathSync(scopeDir) : scopeDir;
        if (!isStrictlyInside(nodeModulesReal, scopeReal)) {
          throw new Error(
            `Sandboxed plugin npm import "${specifier}" refused: scoped package symlink escapes plugin node_modules.`,
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw err;
      }
    }

    const pkgDir = join(nmDirReal, ...pkgName.split('/'));
    let pkgLst;
    try {
      pkgLst = lstatSync(pkgDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    let pkgDirReal: string;
    try {
      pkgDirReal = realpathSync(pkgDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(
          `Sandboxed plugin npm import "${specifier}" refused: broken symlink for package "${pkgName}".`,
        );
      }
      throw err;
    }
    if (!isStrictlyInside(nodeModulesReal, pkgDirReal)) {
      throw new Error(
        `Sandboxed plugin npm import "${specifier}" refused: package "${pkgName}" symlink escapes plugin node_modules confinement.`,
      );
    }
    if (hasForbiddenSegment(relative(rootReal, pkgDirReal))) {
      throw new Error(`Sandboxed plugin npm import "${specifier}" refused: forbidden target path.`);
    }
    if (!lstatSync(pkgDirReal).isDirectory()) {
      if (pkgLst.isFile()) {
        throw new Error(`Sandboxed plugin npm import "${specifier}" refused: "${pkgName}" is not a package directory.`);
      }
      continue;
    }

    const found = resolvePackageDirEntry(rootReal, nodeModulesReal, pkgDirReal, subpath, specifier);
    if (found) return found;
  }

  throw new Error(
    `Sandboxed plugin npm import "${specifier}" could not be resolved inside "${nodeModulesReal}" (upward node_modules lookup is forbidden).`,
  );
}

/** What went wrong in `Bun.build`, with the file and line: its own message only says that the bundle failed. */
export function bundleErrorText(err: unknown): string {
  const errors: readonly unknown[] = err instanceof AggregateError && err.errors.length > 0 ? err.errors : [err];
  return errors
    .map((each) => {
      if (each instanceof BuildMessage && each.position) {
        const { file, line, column } = each.position;
        return `${file.replace(/^(?:[a-z0-9-]+:)?\/plugin\//i, '')}:${line}:${column}: ${each.message}`;
      }
      return each instanceof Error || each instanceof BuildMessage ? each.message : String(each);
    })
    .join('; ');
}

/** The picture or font that a style sheet names, by its path in the plugin's folder. */
function fileOfStyleSheet(styleSheet: string, path: string, bundleNpm: boolean): string {
  const file = posix.join(posix.dirname(styleSheet), path);
  const segments = file.split('/');
  const isInPackage = segments.includes('node_modules');
  if (
    segments[0] === '..'
    || path.includes('\0')
    || segments.some((segment) => segment.toLowerCase() === '.git')
    || (isInPackage && !(bundleNpm && styleSheet.split('/').includes('node_modules')))
  ) {
    throw new Error(`The style sheet "${styleSheet}" uses "${path}", which is not in the plugin's own folder.`);
  }
  return file;
}

function readFileOfStyleSheet(
  rootReal: string,
  snapshot: CapturedPluginDirectorySnapshot | undefined,
  styleSheet: string,
  file: string,
): Buffer {
  const missing = `The style sheet "${styleSheet}" uses "${file}", but the plugin has no such file.`;
  const digest = snapshot && (Object.hasOwn(snapshot.files, file) ? snapshot.files[file] : undefined);
  if (snapshot && digest === undefined) throw new Error(missing);
  let bytes: Buffer;
  try {
    bytes = readRegularFileNoFollow(assertNoSymlinksAlongPath(rootReal, join(rootReal, file)), MAX_LIMITED_PLUGIN_FILE_BYTES);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw code === 'ENOENT' || code === 'ENOTDIR' ? new Error(missing) : err;
  }
  // The snapshot holds the scripts and sheets only. What it says about this file has to be true of what was read now.
  if (digest !== undefined && digest !== `sha256:${createHash('sha256').update(bytes).digest('hex')}`) {
    throw new Error(`The plugin's file "${file}" was changed while the plugin was being loaded.`);
  }
  return bytes;
}

/**
 * Pre-validate entry and all transitive imports inside `pluginDir`, then bundle in-memory
 * to CommonJS (`target: 'browser'`, `env: 'disable'`) exclusively from the validated source cache
 * using synthetic virtual paths (`/plugin/...`) so host paths are never inlined into plugin bundles.
 *
 * By default (`bundleNpm: false`), only relative imports inside `pluginDir` and the virtual
 * `@goodvibes/plugin-sdk` specifier are allowed. When `bundleNpm: true` is explicitly opted in,
 * bare npm specifiers are resolved strictly inside canonical `<pluginDir>/node_modules/`.
 *
 * The style sheets the plugin imports come back as one, in `css`, with the pictures and fonts they use written into
 * it. What they name elsewhere is in `leftOut`.
 */
export async function bundleLimitedPluginSource(
  pluginDir: string,
  entryRelativePath = 'index.js',
  options?: BundleLimitedPluginOptions,
): Promise<{
  readonly code: string;
  readonly css?: string | undefined;
  readonly files: readonly string[];
  readonly leftOut: readonly LeftOutAddress[];
}> {
  const rootReal = realpathSync(resolve(pluginDir));
  const snapshot = options?.snapshot;
  const bundleNpm = options?.bundleNpm === true;
  const maxBundledFiles = Math.max(
    1,
    Math.min(Math.floor(options?.maxBundledFiles ?? MAX_BUNDLED_NPM_FILES), MAX_BUNDLED_NPM_FILES),
  );
  const maxBundledBytes = Math.max(
    1,
    Math.min(Math.floor(options?.maxBundledBytes ?? MAX_BUNDLED_NPM_BYTES), MAX_BUNDLED_NPM_BYTES),
  );

  if (snapshot && resolve(snapshot.rootRealpath) !== resolve(rootReal)) {
    throw new Error('Captured plugin snapshot root does not match plugin directory.');
  }
  if (bundleNpm && snapshot) {
    throw new Error(
      'Sandboxed plugin bundler refused: bundleNpm cannot be combined with a verified directory snapshot.',
    );
  }

  const normEntry = posix.normalize(entryRelativePath.replaceAll('\\', '/')).replace(/^\.\//, '');
  if (
    !normEntry
    || normEntry.startsWith('/')
    || normEntry === '..'
    || normEntry.startsWith('../')
    || normEntry.includes('\0')
    || normEntry.split('/').some((seg) => seg === '..' || seg === 'node_modules' || seg.toLowerCase() === '.git')
  ) {
    throw new Error(`Unsafe plugin entry path: "${entryRelativePath}"`);
  }

  const entryExt = posix.extname(normEntry).toLowerCase();
  if (!ALLOWED_PLUGIN_EXTENSIONS.has(entryExt) || entryExt === '.css') {
    throw new Error(`Unsupported plugin entry extension "${entryExt}"`);
  }

  const virtualSourceCache = new Map<string, string>();
  const validatedVirtualFiles = new Set<string>();
  const relPosixList: string[] = [];
  const toVirtualPath = (relPosix: string): string => `${VIRTUAL_PLUGIN_ROOT}/${relPosix}`;
  const fromVirtualPath = (vPath: string): string =>
    vPath.startsWith(`${VIRTUAL_PLUGIN_ROOT}/`) ? vPath.slice(VIRTUAL_PLUGIN_ROOT.length + 1) : vPath;

  let cachedNodeModulesReal: string | undefined;
  const getNodeModulesReal = (specifier: string): string => {
    if (!cachedNodeModulesReal) {
      cachedNodeModulesReal = resolvePluginNodeModulesReal(rootReal, specifier);
    }
    return cachedNodeModulesReal;
  };

  const resolveDiskImport = (importerReal: string, specifier: string): string => {
    if (!bundleNpm) {
      return resolveRelativeImport(rootReal, importerReal, specifier);
    }
    assertNotNativeAddonPath(specifier);
    if (URL_SCHEME_RE.test(specifier) || isDisallowedBuiltinSpecifier(specifier)) {
      throw new Error(
        `Sandboxed plugin import refused: disallowed Node/Bun built-in or URL scheme "${specifier}".`,
      );
    }
    const isRelative =
      specifier.startsWith('./')
      || specifier.startsWith('../')
      || specifier === '.'
      || specifier === '..';
    const importerInNodeModules =
      cachedNodeModulesReal !== undefined && isStrictlyInside(cachedNodeModulesReal, importerReal);
    if (isRelative) {
      if (importerInNodeModules) {
        return resolveRelativeImportInNodeModules(rootReal, cachedNodeModulesReal!, importerReal, specifier);
      }
      return resolveRelativeImport(rootReal, importerReal, specifier);
    }
    const nmReal = getNodeModulesReal(specifier);
    return resolveBundledNpmImport(rootReal, nmReal, importerReal, specifier);
  };

  if (snapshot) {
    if (!Object.hasOwn(snapshot.files, normEntry)) {
      throw new Error(`Plugin entry file "${normEntry}" not found in verified directory snapshot.`);
    }
    const queue: string[] = [normEntry];
    while (queue.length > 0) {
      const relPosix = queue.shift()!;
      const vPath = toVirtualPath(relPosix);
      if (virtualSourceCache.has(vPath)) continue;
      const bytes = snapshot.fileContents[relPosix];
      if (!bytes) {
        throw new Error(`Plugin file "${relPosix}" exceeds ${MAX_LIMITED_PLUGIN_FILE_BYTES} byte limit or was not captured in snapshot.`);
      }
      if (bytes.byteLength > MAX_LIMITED_PLUGIN_FILE_BYTES) {
        throw new Error(`Plugin file "${relPosix}" exceeds ${MAX_LIMITED_PLUGIN_FILE_BYTES} byte limit.`);
      }
      const source = bytes.toString('utf8');
      const ext = posix.extname(relPosix).toLowerCase();
      const isScript = ext !== '.json' && ext !== '.css';
      if (isScript) {
        // AST-validate BEFORE Bun.Transpiler or Bun.build ever sees untrusted plugin source.
        assertNoPluginImportMacros(source, ext, relPosix);
      }
      virtualSourceCache.set(vPath, source);
      validatedVirtualFiles.add(vPath);
      relPosixList.push(relPosix);
      if (!isScript) continue;

      const transpiler = new Bun.Transpiler({
        loader: loaderForExt(ext),
        target: 'browser',
        macro: {},
      });
      const imports = transpiler.scanImports(source);
      for (const imp of imports) {
        if (imp.path === VIRTUAL_PLUGIN_SDK_SPECIFIER) continue;
        const targetRel = resolveSnapshotRelativeImport(snapshot, relPosix, imp.path);
        const targetVPath = toVirtualPath(targetRel);
        if (!virtualSourceCache.has(targetVPath)) queue.push(targetRel);
      }
    }
  } else {
    const entryAbs = resolve(rootReal, entryRelativePath);
    const entryReal = assertNoSymlinksAlongPath(rootReal, entryAbs);
    const queue: string[] = [entryReal];
    while (queue.length > 0) {
      const file = queue.shift()!;
      const relPosix = relative(rootReal, file).split(sep).join('/');
      const vPath = toVirtualPath(relPosix);
      if (virtualSourceCache.has(vPath)) continue;
      if (bundleNpm && virtualSourceCache.size >= maxBundledFiles) {
        throw new Error(
          `Sandboxed plugin npm bundle refused: exceeded maximum bundled file count (${maxBundledFiles} files).`,
        );
      }
      const bytes = readRegularFileNoFollow(file, MAX_LIMITED_PLUGIN_FILE_BYTES);
      const source = bytes.toString('utf8');
      const ext = extname(file).toLowerCase();
      const isScript = ext !== '.json' && ext !== '.css';
      if (isScript) {
        // Triple-parser macro guard BEFORE Bun.Transpiler or Bun.build ever sees untrusted source (including every node_modules file).
        assertNoPluginImportMacros(source, ext, relPosix);
      }
      virtualSourceCache.set(vPath, source);
      validatedVirtualFiles.add(vPath);
      relPosixList.push(relPosix);
      if (!isScript) continue;

      const transpiler = new Bun.Transpiler({
        loader: loaderForExt(ext),
        target: 'browser',
        macro: {},
      });
      const imports = transpiler.scanImports(source);
      for (const imp of imports) {
        if (imp.path === VIRTUAL_PLUGIN_SDK_SPECIFIER) continue;
        const target = resolveDiskImport(file, imp.path);
        const targetRel = relative(rootReal, target).split(sep).join('/');
        if (!virtualSourceCache.has(toVirtualPath(targetRel))) queue.push(target);
      }
    }
  }

  const virtualEntry = toVirtualPath(normEntry);
  const virtualFilesMap: Record<string, string> = {};
  for (const [vPath, contents] of virtualSourceCache.entries()) {
    virtualFilesMap[vPath] = contents;
  }

  const resolveVirtualImport = (importerVPath: string, specifier: string): string => {
    const importerRel = fromVirtualPath(importerVPath);
    if (snapshot) {
      return toVirtualPath(resolveSnapshotRelativeImport(snapshot, importerRel, specifier));
    }
    const importerReal = resolve(rootReal, importerRel);
    const resolvedReal = resolveDiskImport(importerReal, specifier);
    const resolvedRel = relative(rootReal, resolvedReal).split(sep).join('/');
    return toVirtualPath(resolvedRel);
  };

  /** What a style sheet imports is only known while Bun reads it, so such a sheet is taken in then. */
  const takeImportedStyleSheet = (vPath: string): void => {
    const relPosix = fromVirtualPath(vPath);
    if (posix.extname(relPosix).toLowerCase() !== '.css') {
      throw new Error(`Sandboxed plugin style sheet refused: it imports "${relPosix}", which is not a style sheet.`);
    }
    if (virtualSourceCache.has(vPath)) return;
    if (bundleNpm && virtualSourceCache.size >= maxBundledFiles) {
      throw new Error(
        `Sandboxed plugin npm bundle refused: exceeded maximum bundled file count (${maxBundledFiles} files).`,
      );
    }
    const bytes = snapshot
      ? snapshot.fileContents[relPosix]
      : readRegularFileNoFollow(resolve(rootReal, relPosix), MAX_LIMITED_PLUGIN_FILE_BYTES);
    if (!bytes || bytes.byteLength > MAX_LIMITED_PLUGIN_FILE_BYTES) {
      throw new Error(`Plugin file "${relPosix}" exceeds ${MAX_LIMITED_PLUGIN_FILE_BYTES} byte limit or was not captured in snapshot.`);
    }
    virtualSourceCache.set(vPath, bytes.toString('utf8'));
    validatedVirtualFiles.add(vPath);
    relPosixList.push(relPosix);
  };

  const styleSheetAddresses = new StyleSheetAddresses();
  let pluginRejection: Error | undefined;
  const captureReject = (err: unknown): never => {
    const error = err instanceof Error ? err : new Error(String(err));
    if (!pluginRejection) pluginRejection = error;
    throw error;
  };

  let built: Awaited<ReturnType<typeof Bun.build>>;
  try {
    built = await Bun.build({
      entrypoints: [virtualEntry],
      files: virtualFilesMap,
      format: 'cjs',
      target: 'browser',
      env: 'disable',
      plugins: [
        {
          name: 'goodvibes-confined-plugin-cache',
          setup(build) {
            build.onResolve({ filter: /.*/ }, (args) => {
              try {
                if ((args.kind as string) === 'macro') {
                  throw new Error(`Sandboxed plugin import macro refused: "${args.path}"`);
                }
                if (args.path === VIRTUAL_PLUGIN_SDK_SPECIFIER) {
                  return { path: VIRTUAL_PLUGIN_SDK_SPECIFIER, namespace: VIRTUAL_PLUGIN_SDK_NAMESPACE };
                }
                if (args.path === virtualEntry) {
                  return { path: virtualEntry, namespace: 'confined' };
                }
                const importer = args.importer || virtualEntry;
                if (/\.css$/i.test(importer)) {
                  const isImport = isStyleSheetImport(args.kind, args.path);
                  const place = addressInStyleSheet(args.path, isImport);
                  if (place === 'own') return { path: args.path, external: true };
                  const styleSheet = fromVirtualPath(importer);
                  if (place === 'outside') {
                    return styleSheetAddresses.leaveOut({ address: args.path, styleSheet, isOutside: true }, isImport);
                  }
                  if (isImport) {
                    const sheet = resolveVirtualImport(importer, place.path);
                    takeImportedStyleSheet(sheet);
                    return { path: sheet, namespace: 'confined' };
                  }
                  if (!STYLE_SHEET_FILE_TYPES.has(posix.extname(place.path).toLowerCase())) {
                    return styleSheetAddresses.leaveOut({ address: args.path, styleSheet, isOutside: false }, isImport);
                  }
                  const file = fileOfStyleSheet(styleSheet, place.path, bundleNpm);
                  return styleSheetAddresses.take(file, place.fragment, () => readFileOfStyleSheet(rootReal, snapshot, styleSheet, file));
                }
                assertNotNativeAddonPath(args.path);
                if (args.path === 'bun' || URL_SCHEME_RE.test(args.path) || isDisallowedBuiltinSpecifier(args.path)) {
                  throw new Error(`Sandboxed plugin import refused: disallowed scheme or builtin "${args.path}".`);
                }
                const resolved = resolveVirtualImport(importer, args.path);
                return { path: resolved, namespace: 'confined' };
              } catch (err) {
                return captureReject(err);
              }
            });
            styleSheetAddresses.register(build);
            build.onLoad({ filter: /.*/, namespace: VIRTUAL_PLUGIN_SDK_NAMESPACE }, (args) => {
              if (args.path !== VIRTUAL_PLUGIN_SDK_SPECIFIER) {
                return captureReject(new Error(`Refused unexpected virtual plugin SDK path: "${args.path}"`));
              }
              return {
                contents: VIRTUAL_PLUGIN_SDK_SOURCE,
                loader: 'js',
              };
            });
            build.onLoad({ filter: /.*/, namespace: 'confined' }, (args) => {
              const contents = virtualSourceCache.get(args.path);
              if (contents === undefined || !validatedVirtualFiles.has(args.path)) {
                return captureReject(new Error(`Unvalidated plugin source requested: "${args.path}"`));
              }
              const ext = posix.extname(args.path).toLowerCase();
              return {
                contents,
                loader: ext === '.json' ? 'json' : ext === '.css' ? 'css' : loaderForExt(ext),
              };
            });
            build.onLoad({ filter: /.*/ }, (args) => {
              return captureReject(new Error(`Sandboxed plugin refused unconfined module load: "${args.path}"`));
            });
          },
        },
      ],
    });
  } catch (err) {
    if (pluginRejection) throw pluginRejection;
    throw new Error(`Failed to bundle sandboxed plugin: ${bundleErrorText(err)}`);
  }

  if (!built.success || built.outputs.length === 0) {
    if (pluginRejection) throw pluginRejection;
    const msgs = built.logs.map((l) => l.message).join('; ');
    throw new Error(`Failed to bundle sandboxed plugin: ${msgs || 'unknown build error'}`);
  }
  const code = await built.outputs[0]!.text();
  const sheet = await built.outputs.find((output) => output.path.endsWith('.css'))?.text();
  const css = sheet === undefined ? undefined : styleSheetAddresses.writeInto(sheet);
  if (bundleNpm) {
    const codeBytes = Buffer.byteLength(code, 'utf8') + Buffer.byteLength(css ?? '', 'utf8');
    if (codeBytes > maxBundledBytes) {
      throw new Error(
        `Sandboxed plugin npm bundle refused: bundled output (${codeBytes} bytes) exceeds maximum size (${maxBundledBytes} bytes).`,
      );
    }
  }
  return { code, ...(css !== undefined ? { css } : {}), files: relPosixList, leftOut: styleSheetAddresses.leftOut };
}
