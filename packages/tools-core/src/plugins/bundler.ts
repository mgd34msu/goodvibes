import { lstatSync, realpathSync, statSync } from 'node:fs';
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

/**
 * Pre-validate entry and all transitive relative imports inside `pluginDir`, then bundle in-memory
 * to CommonJS (`target: 'browser'`, `env: 'disable'`) exclusively from the validated source cache
 * using synthetic virtual paths (`/plugin/...`) so host paths are never inlined into plugin bundles.
 */
export async function bundleLimitedPluginSource(
  pluginDir: string,
  entryRelativePath = 'index.js',
  options?: { readonly snapshot?: CapturedPluginDirectorySnapshot | undefined },
): Promise<{ readonly code: string; readonly files: readonly string[] }> {
  const rootReal = realpathSync(resolve(pluginDir));
  const snapshot = options?.snapshot;
  if (snapshot && resolve(snapshot.rootRealpath) !== resolve(rootReal)) {
    throw new Error('Captured plugin snapshot root does not match plugin directory.');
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
  if (!ALLOWED_PLUGIN_EXTENSIONS.has(entryExt)) {
    throw new Error(`Unsupported plugin entry extension "${entryExt}"`);
  }

  const virtualSourceCache = new Map<string, string>();
  const validatedVirtualFiles = new Set<string>();
  const relPosixList: string[] = [];
  const toVirtualPath = (relPosix: string): string => `${VIRTUAL_PLUGIN_ROOT}/${relPosix}`;
  const fromVirtualPath = (vPath: string): string =>
    vPath.startsWith(`${VIRTUAL_PLUGIN_ROOT}/`) ? vPath.slice(VIRTUAL_PLUGIN_ROOT.length + 1) : vPath;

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
      if (ext !== '.json') {
        // AST-validate BEFORE Bun.Transpiler or Bun.build ever sees untrusted plugin source.
        assertNoPluginImportMacros(source, ext, relPosix);
      }
      virtualSourceCache.set(vPath, source);
      validatedVirtualFiles.add(vPath);
      relPosixList.push(relPosix);
      if (ext === '.json') continue;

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
      const bytes = readRegularFileNoFollow(file, MAX_LIMITED_PLUGIN_FILE_BYTES);
      const source = bytes.toString('utf8');
      const ext = extname(file).toLowerCase();
      if (ext !== '.json') {
        // AST-validate BEFORE Bun.Transpiler or Bun.build ever sees untrusted plugin source.
        assertNoPluginImportMacros(source, ext, relPosix);
      }
      virtualSourceCache.set(vPath, source);
      validatedVirtualFiles.add(vPath);
      relPosixList.push(relPosix);
      if (ext === '.json') continue;

      const transpiler = new Bun.Transpiler({
        loader: loaderForExt(ext),
        target: 'browser',
        macro: {},
      });
      const imports = transpiler.scanImports(source);
      for (const imp of imports) {
        if (imp.path === VIRTUAL_PLUGIN_SDK_SPECIFIER) continue;
        const target = resolveRelativeImport(rootReal, file, imp.path);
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
    const resolvedReal = resolveRelativeImport(rootReal, importerReal, specifier);
    const resolvedRel = relative(rootReal, resolvedReal).split(sep).join('/');
    return toVirtualPath(resolvedRel);
  };

  const built = await Bun.build({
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
            if ((args.kind as string) === 'macro') {
              throw new Error(`Sandboxed plugin import macro refused: "${args.path}"`);
            }
            if (args.path === VIRTUAL_PLUGIN_SDK_SPECIFIER) {
              return { path: VIRTUAL_PLUGIN_SDK_SPECIFIER, namespace: VIRTUAL_PLUGIN_SDK_NAMESPACE };
            }
            if (args.path === virtualEntry) {
              return { path: virtualEntry, namespace: 'confined' };
            }
            if (args.path === 'bun' || URL_SCHEME_RE.test(args.path)) {
              throw new Error(`Sandboxed plugin import refused: disallowed scheme or builtin "${args.path}".`);
            }
            const importer = args.importer || virtualEntry;
            const resolved = resolveVirtualImport(importer, args.path);
            return { path: resolved, namespace: 'confined' };
          });
          build.onLoad({ filter: /.*/, namespace: VIRTUAL_PLUGIN_SDK_NAMESPACE }, (args) => {
            if (args.path !== VIRTUAL_PLUGIN_SDK_SPECIFIER) {
              throw new Error(`Refused unexpected virtual plugin SDK path: "${args.path}"`);
            }
            return {
              contents: VIRTUAL_PLUGIN_SDK_SOURCE,
              loader: 'js',
            };
          });
          build.onLoad({ filter: /.*/, namespace: 'confined' }, (args) => {
            const contents = virtualSourceCache.get(args.path);
            if (contents === undefined || !validatedVirtualFiles.has(args.path)) {
              throw new Error(`Unvalidated plugin source requested: "${args.path}"`);
            }
            const ext = posix.extname(args.path).toLowerCase();
            return {
              contents,
              loader: ext === '.json' ? 'json' : loaderForExt(ext),
            };
          });
          build.onLoad({ filter: /.*/ }, (args) => {
            throw new Error(`Sandboxed plugin refused unconfined module load: "${args.path}"`);
          });
        },
      },
    ],
  });

  if (!built.success || built.outputs.length === 0) {
    const msgs = built.logs.map((l) => l.message).join('; ');
    throw new Error(`Failed to bundle sandboxed plugin: ${msgs || 'unknown build error'}`);
  }
  const code = await built.outputs[0]!.text();
  return { code, files: relPosixList };
}
