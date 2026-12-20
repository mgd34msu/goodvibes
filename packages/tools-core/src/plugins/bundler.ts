import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { Lang, parse as parseAstGrep, type SgNode } from '@ast-grep/napi';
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

function loaderForExt(ext: string): 'js' | 'jsx' | 'ts' | 'tsx' {
  switch (ext) {
    case '.tsx':
      return 'tsx';
    case '.ts':
      return 'ts';
    case '.jsx':
      return 'jsx';
    default:
      return 'js';
  }
}

function astGrepLangForExt(ext: string): Lang {
  switch (ext) {
    case '.tsx':
    case '.jsx':
      return Lang.Tsx;
    case '.ts':
      return Lang.TypeScript;
    default:
      return Lang.JavaScript;
  }
}

/**
 * Inspect untrusted JS/TS/JSX/TSX source with tree-sitter (`@ast-grep/napi`) BEFORE passing it
 * to `Bun.Transpiler` or `Bun.build` so Bun compile-time import macros (`with { type: "macro" }` /
 * `assert { type: "macro" }`) can NEVER execute inside the host Bun process.
 */
export function assertNoPluginImportMacros(
  source: string,
  ext: string,
  displayPath: string,
  options?: { readonly forbidAllImportsAndExports?: boolean | undefined },
): void {
  const root = parseAstGrep(astGrepLangForExt(ext), source).root();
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
    if (options?.forbidAllImportsAndExports && (kind === 'import_statement' || kind === 'export_statement')) {
      throw new Error('Codemode scripts cannot contain import or export declarations.');
    }
    if (kind === 'call_expression') {
      const callee = node.child(0);
      if (callee && String(callee.kind()) === 'import') {
        if (options?.forbidAllImportsAndExports) {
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
