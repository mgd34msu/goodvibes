import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);
const UPWARD_PKG_RE = /^@goodvibes\/(?:mod-|forge-|tracker-|secrets-1password|daemon|cli|web)/;

/**
 * Product-owned files permitted to call `Bun.spawn` / `Bun.spawnSync` directly.
 * Any model-, project-, or plugin-chosen command MUST go through `runContained` or
 * `wrapContainedCommand` from `@goodvibes/sandbox`.
 */
const ALLOWED_DIRECT_SPAWN_FILES = new Set([
  'packages/sandbox/src/spawn.ts',
  // Asks the `ps` of macOS whether a program waits for the disk, also in a thread that loads nothing else of the package.
  'packages/sandbox/src/stall-detection.ts',
  // Starts the user's own Git and SSH outside of the sandbox, which sign in for a command. The command doesn't say what is started.
  'packages/sandbox/src/git-access.ts',
  'packages/pty/src/manager.ts',
  'packages/tools-core/src/index.ts',
  'packages/tools-core/src/mcp-clients.ts',
  'modules/mod-power/src/index.ts',
  // Spawns the product-owned shared daemon in its own POSIX session (`setsid`) via
  // `node:child_process` `spawn(..., { detached: true, stdio: 'ignore' })` + `unref()`.
  'apps/cli/src/cli-daemon-bootstrap.ts',
  // Unsupervised auto-update self-relaunch: spawns the swapped product-owned daemon binary
  // detached (`detached: true, stdio: 'ignore'`) + `unref()` after releasing port & SQLite lock.
  'apps/daemon/src/relaunch.ts',
  // Starts this program itself after an update, and stays until the new version runs.
  'apps/daemon/src/supervised-relaunch.ts',
  // Puts the desktop app's package of the version before back with the system's own installer, while a start goes back to it.
  'apps/daemon/src/desktop-package.ts',
  // Starts this program itself to read pictures and PDFs, without any of the user's environment.
  'packages/documents/src/media-worker.ts',
  // Starts the finishing of an update that was cut off, before any package can be loaded.
  'apps/daemon/src/checkout-integrity.ts',
]);

/** Files allowed to call Bun.spawn ONLY because they wrap argv with `wrapContainedCommand` from `@goodvibes/sandbox`. */
const MUST_USE_CONTAINED_WRAPPER = new Set([
  'packages/tools-core/src/index.ts',
  'packages/tools-core/src/mcp-clients.ts',
]);

function collectTs(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try { entries = readdirSync(d); } catch { return; }
    for (const e of entries) {
      if (IGNORE_DIRS.has(e)) continue;
      const full = join(d, e);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && (e.endsWith('.ts') || e.endsWith('.tsx'))) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function collectModuleSpecifiers(sf: ts.SourceFile): string[] {
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const first = node.arguments[0];
      if (
        first
        && ts.isStringLiteral(first)
        && (node.expression.kind === ts.SyntaxKind.ImportKeyword
          || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        specs.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

let violations = 0;
const repoRoot = resolve('.');

// 1. Core spine packages must never import upward from apps/ or modules/ (static, dynamic, require, or relative)
for (const spinePkg of ['contracts', 'redaction', 'judgment', 'policy', 'sandbox', 'secrets', 'kernel']) {
  const files = collectTs(resolve('packages', spinePkg, 'src'));
  for (const file of files) {
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    for (const spec of collectModuleSpecifiers(sf)) {
      let bad = UPWARD_PKG_RE.test(spec);
      if (!bad && spec.startsWith('.')) {
        const targetRel = relative(repoRoot, resolve(dirname(file), spec)).replace(/\\/g, '/');
        if (targetRel.startsWith('apps/') || targetRel.startsWith('modules/')) {
          bad = true;
        }
      }
      if (bad) {
        console.error(`ARCHITECTURE VIOLATION ${relative(repoRoot, file)}: spine package "${spinePkg}" imports upward target "${spec}"`);
        violations += 1;
      }
    }
  }
}

// 2. Contained-spawn & canonical SSRF boundary: non-test files under packages/, modules/, and apps/
//    - may only call Bun.spawn or import child_process if allowlisted
//    - may NEVER duplicate cloud-metadata / SSRF host validators outside packages/sandbox/src/ssrf.ts
const runtimeSourceFiles = [
  ...collectTs(resolve('packages')),
  ...collectTs(resolve('modules')),
].filter((f) => !f.endsWith('.test.ts') && !f.endsWith('.test.tsx'));

const ALL_NON_TEST_SOURCES = [
  ...runtimeSourceFiles,
  ...collectTs(resolve('apps')).filter((f) => !f.endsWith('.test.ts') && !f.endsWith('.test.tsx')),
];
const CANONICAL_SSRF_FILE = 'packages/sandbox/src/ssrf.ts';
const CANONICAL_SANDBOX_FILE = 'packages/sandbox/src/paths.ts';
const FORBIDDEN_SSRF_FN_NAMES = new Set(['isCloudMetadataHost', 'isRestrictedHost', 'isPrivateOrMetadataHost', 'parseIpv6Hextets']);
const FORBIDDEN_PATH_FN_NAMES = new Set(['resolvePathThroughSymlinks', 'resolveSymlinks']);

for (const file of ALL_NON_TEST_SOURCES) {
  const rel = relative(repoRoot, file).replace(/\\/g, '/');
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visitCanonical = (node: ts.Node): void => {
    if (rel !== CANONICAL_SSRF_FILE) {
      if (ts.isFunctionDeclaration(node) && node.name && FORBIDDEN_SSRF_FN_NAMES.has(node.name.text)) {
        console.error(`ARCHITECTURE VIOLATION ${rel}: defines local SSRF helper "${node.name.text}"; import from @goodvibes/sandbox instead`);
        violations += 1;
      }
      if (ts.isStringLiteral(node) && (node.text === '169.254.169.254' || node.text === 'metadata.google.internal')) {
        console.error(`ARCHITECTURE VIOLATION ${rel}: embeds cloud metadata literal "${node.text}"; use isCloudMetadataHost / isRestrictedHost / assertSafeServiceBaseUrl from @goodvibes/sandbox`);
        violations += 1;
      }
    }
    if (rel !== CANONICAL_SANDBOX_FILE && ts.isFunctionDeclaration(node) && node.name && FORBIDDEN_PATH_FN_NAMES.has(node.name.text)) {
      console.error(`ARCHITECTURE VIOLATION ${rel}: defines local symlink-resolution helper "${node.name.text}"; import resolvePathThroughSymlinks / assertSafeWorkspaceDir from @goodvibes/sandbox instead`);
      violations += 1;
    }
    ts.forEachChild(node, visitCanonical);
  };
  visitCanonical(sf);
}

for (const file of ALL_NON_TEST_SOURCES) {
  const rel = relative(repoRoot, file).replace(/\\/g, '/');
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const specs = collectModuleSpecifiers(sf);
  let usesRawSpawn = specs.some((s) => s === 'child_process' || s === 'node:child_process');
  const visitSpawn = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const exprText = node.expression.getText(sf);
      if (exprText === 'Bun.spawn' || exprText === 'Bun.spawnSync') {
        usesRawSpawn = true;
      }
    }
    ts.forEachChild(node, visitSpawn);
  };
  visitSpawn(sf);

  if (usesRawSpawn && !ALLOWED_DIRECT_SPAWN_FILES.has(rel)) {
    console.error(`ARCHITECTURE VIOLATION ${rel}: direct process spawn is not allowlisted; route through runContained/wrapContainedCommand (@goodvibes/sandbox)`);
    violations += 1;
  }
  if (MUST_USE_CONTAINED_WRAPPER.has(rel)) {
    const importsSandbox = specs.includes('@goodvibes/sandbox');
    if (!importsSandbox || !/\bwrapContainedCommand\b/.test(text)) {
      console.error(`ARCHITECTURE VIOLATION ${rel}: must wrap spawned commands via wrapContainedCommand from @goodvibes/sandbox`);
      violations += 1;
    }
  }
}

// 3. Hard safety rule: NO test anywhere in the repo may spawn live `agy` or instantiate AntigravityAgentDriver without `spawnImpl`
const allTests = [
  ...collectTs(resolve('packages')),
  ...collectTs(resolve('modules')),
  ...collectTs(resolve('apps')),
].filter((f) => f.endsWith('.test.ts') || f.endsWith('.test.tsx'));

for (const file of allTests) {
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const exprText = node.expression.getText(sf);
      if (/\b(?:Bun\.spawn|Bun\.spawnSync|spawn|spawnSync|spawnContainedProcess|runContained|execFile|execFileSync|exec|execSync)$/.test(exprText)) {
        const firstArg = node.arguments[0]?.getText(sf) ?? '';
        if (/['"]agy['"]/.test(firstArg)) {
          console.error(`SAFETY VIOLATION ${relative(repoRoot, file)}: live Antigravity (agy) process spawn in test is forbidden`);
          violations += 1;
        }
      }
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'AntigravityAgentDriver') {
      const arg = node.arguments?.[0];
      const hasSpawnStub = arg && ts.isObjectLiteralExpression(arg) && arg.properties.some(
        (p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText(sf) === 'spawnImpl',
      );
      if (!hasSpawnStub) {
        console.error(`SAFETY VIOLATION ${relative(repoRoot, file)}: AntigravityAgentDriver in tests MUST pass a local stub spawnImpl`);
        violations += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

// 4. Daemon startup decoupling: `apps/daemon/src/` non-test files MUST NOT have static runtime
//    value imports from opt-in modules under `modules/` (`import type` and lazy `await import()` only).
const OPT_IN_MODULE_PKG_RE = /^@goodvibes\/(?:mod-|forge-(?:gitlab|forgejo|bitbucket|azure-devops)|tracker-|secrets-1password)/;
const daemonRuntimeSources = collectTs(resolve('apps', 'daemon', 'src')).filter(
  (f) => !f.endsWith('.test.ts') && !f.endsWith('.test.tsx'),
);
for (const file of daemonRuntimeSources) {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!OPT_IN_MODULE_PKG_RE.test(spec)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const valueNames: string[] = [];
    if (clause.name) valueNames.push(clause.name.text);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        if (!el.isTypeOnly) valueNames.push(el.name.text);
      }
    } else if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      valueNames.push(`* as ${clause.namedBindings.name.text}`);
    }
    if (valueNames.length > 0) {
      console.error(
        `ARCHITECTURE VIOLATION ${relative(repoRoot, file)}: static runtime import [${valueNames.join(', ')}] from opt-in module "${spec}"; use \`import type\` + lazy \`await import()\` or opt-in runtime ports`,
      );
      violations += 1;
    }
  }
}

if (violations > 0) {
  console.error(`architecture:check FAILED (${violations} violation(s)).`);
  process.exit(1);
}
console.log('architecture:check OK (AST spine layering, daemon opt-in decoupling, contained-spawn allowlist, canonical SSRF boundary, and Antigravity safety boundary verified).');
