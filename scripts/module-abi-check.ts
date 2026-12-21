import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);
const CREATE_TABLE_KEYWORD_RE = /\bCREATE\s+(?:VIRTUAL\s+)?TABLE\b/i;
const CREATE_TABLE_NAME_RE =
  /\bCREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[a-zA-Z0-9_]+\.)?`?"?'?(mod_[a-z][a-z0-9_]*)\b/gi;
const MOD_TABLE_TOKEN_RE = /\bmod_[a-z][a-z0-9_]*\b/g;

const FORBIDDEN_CATALOG_ABI_METHODS = new Set([
  'registerHttpRoute',
  'registerOutboxHandler',
  'subscribeEvents',
  'getStorageNamespace',
]);

interface LiteralSnippet {
  readonly text: string;
  readonly pos: number;
}

interface ModuleScanResult {
  readonly moduleDir: string;
  readonly createsTables: boolean;
  readonly createdTables: Set<string>;
  readonly declaredOwnedTables: Set<string>;
  readonly hasGetStorageNamespace: boolean;
  readonly hasRegisterOwnedTables: boolean;
  readonly references: Array<{
    readonly relPath: string;
    readonly line: number;
    readonly token: string;
  }>;
}

function collectNonTestTs(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORE_DIRS.has(entry)) continue;
      const full = join(d, entry);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (
        st.isFile()
        && (entry.endsWith('.ts') || entry.endsWith('.tsx'))
        && !entry.endsWith('.test.ts')
        && !entry.endsWith('.test.tsx')
      ) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out.sort();
}

function parseSourceFile(filePath: string): ts.SourceFile {
  const text = readFileSync(filePath, 'utf8');
  return ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.ESNext,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function lineNumberAt(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function calleeMethodName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (ts.isParenthesizedExpression(expr)) return calleeMethodName(expr.expression);
  return undefined;
}

function collectTemplateText(node: ts.TemplateExpression): string {
  let combined = node.head.text;
  for (const span of node.templateSpans) {
    combined += ' __EXPR__ ';
    combined += span.literal.text;
  }
  return combined;
}

/**
 * Parse `packages/contracts/src/module-ddl.ts` to map every exported `MOD_*_DDL`
 * constant to the `mod_*` table names it creates.
 */
function loadSharedDdlTableMap(repoRoot: string): Map<string, readonly string[]> {
  const ddlPath = join(repoRoot, 'packages', 'contracts', 'src', 'module-ddl.ts');
  const sf = parseSourceFile(ddlPath);
  const map = new Map<string, readonly string[]>();

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /^MOD_[A-Z0-9_]+_DDL$/.test(node.name.text)) {
      const init = node.initializer;
      let rawSql: string | undefined;
      if (init && (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init))) {
        rawSql = init.text;
      } else if (init && ts.isTemplateExpression(init)) {
        rawSql = collectTemplateText(init);
      }
      if (rawSql) {
        const tables: string[] = [];
        for (const match of rawSql.matchAll(CREATE_TABLE_NAME_RE)) {
          const tableName = match[1];
          if (tableName) tables.push(tableName);
        }
        map.set(node.name.text, tables);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return map;
}

function collectStringSnippets(sf: ts.SourceFile): LiteralSnippet[] {
  const snippets: LiteralSnippet[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      snippets.push({ text: node.text, pos: node.getStart(sf) });
    } else if (ts.isTemplateExpression(node)) {
      // Push combined text so SQL statements split across interpolations still match CREATE TABLE.
      snippets.push({ text: collectTemplateText(node), pos: node.getStart(sf) });
      // Also record each static part at its exact source position for accurate line reporting.
      // (Avoid duplicate references by inspecting template parts separately below? We deduplicate by line+token.)
      ts.forEachChild(node, (child) => {
        if (ts.isTemplateSpan(child)) {
          visit(child.expression);
        }
      });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return snippets;
}

function scanModule(
  repoRoot: string,
  moduleDir: string,
  sharedDdlTables: ReadonlyMap<string, readonly string[]>,
): ModuleScanResult {
  const srcDir = join(repoRoot, 'modules', moduleDir, 'src');
  const files = collectNonTestTs(srcDir);
  const createdTables = new Set<string>();
  const declaredOwnedTables = new Set<string>();
  const references: ModuleScanResult['references'] = [];
  const seenRefs = new Set<string>();

  let createsTables = false;
  let hasGetStorageNamespace = false;
  let hasRegisterOwnedTables = false;

  for (const file of files) {
    const relPath = relative(repoRoot, file).replace(/\\/g, '/');
    const sf = parseSourceFile(file);

    const visit = (node: ts.Node): void => {
      // Detect MOD_*_DDL imports from @goodvibes/contracts
      if (
        ts.isImportDeclaration(node)
        && ts.isStringLiteral(node.moduleSpecifier)
        && node.moduleSpecifier.text === '@goodvibes/contracts'
        && node.importClause?.namedBindings
        && ts.isNamedImports(node.importClause.namedBindings)
      ) {
        for (const el of node.importClause.namedBindings.elements) {
          const importedName = (el.propertyName ?? el.name).text;
          if (/^MOD_[A-Z0-9_]+_DDL$/.test(importedName)) {
            createsTables = true;
            const tables = sharedDdlTables.get(importedName) ?? [];
            for (const table of tables) {
              createdTables.add(table);
            }
          }
        }
      }

      // Detect getStorageNamespace() / registerOwnedTables([...]) calls
      if (ts.isCallExpression(node)) {
        const name = calleeMethodName(node.expression);
        if (name === 'getStorageNamespace') {
          hasGetStorageNamespace = true;
        } else if (name === 'registerOwnedTables') {
          hasRegisterOwnedTables = true;
          const firstArg = node.arguments[0];
          if (firstArg && ts.isArrayLiteralExpression(firstArg)) {
            for (const el of firstArg.elements) {
              if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) {
                if (el.text.startsWith('mod_')) {
                  declaredOwnedTables.add(el.text);
                }
              }
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };
    visit(sf);

    for (const snippet of collectStringSnippets(sf)) {
      if (CREATE_TABLE_KEYWORD_RE.test(snippet.text)) {
        createsTables = true;
        for (const match of snippet.text.matchAll(CREATE_TABLE_NAME_RE)) {
          const tableName = match[1];
          if (tableName) createdTables.add(tableName);
        }
      }
      const line = lineNumberAt(sf, snippet.pos);
      for (const match of snippet.text.matchAll(MOD_TABLE_TOKEN_RE)) {
        const token = match[0];
        if (!token || token.endsWith('_')) continue;
        const key = `${relPath}:${line}:${token}`;
        if (!seenRefs.has(key)) {
          seenRefs.add(key);
          references.push({ relPath, line, token });
        }
      }
    }
  }

  return {
    moduleDir,
    createsTables,
    createdTables,
    declaredOwnedTables,
    hasGetStorageNamespace,
    hasRegisterOwnedTables,
    references,
  };
}

function checkOptInCatalog(repoRoot: string): string[] {
  const catalogPath = join(repoRoot, 'apps', 'daemon', 'src', 'opt-in-catalog.ts');
  const sf = parseSourceFile(catalogPath);
  const relPath = relative(repoRoot, catalogPath).replace(/\\/g, '/');
  const issues: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeMethodName(node.expression);
      if (name && FORBIDDEN_CATALOG_ABI_METHODS.has(name)) {
        const line = lineNumberAt(sf, node.getStart(sf));
        issues.push(
          `${relPath}:${line}: external ABI call "${name}(...)" in opt-in-catalog.ts; move registration into the owning module's setup(ctx)`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return issues;
}

async function runLazyDdlBootProof(): Promise<string[]> {
  const dataDir = mkdtempSync(join(tmpdir(), 'gv-module-abi-check-'));
  let daemon: Awaited<ReturnType<typeof import('../apps/daemon/src/server.ts').startDaemon>> | undefined;
  try {
    const { startDaemon } = await import('../apps/daemon/src/server.ts');
    daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
      managedPolicy: null,
      keyStorage: 'file',
    });
    const modTables = daemon.sink.db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mod_%' ORDER BY name")
      .all()
      .map((row) => row.name);
    if (modTables.length > 0) {
      return [
        `lazy-DDL boot proof failed: default boot created ${modTables.length} mod_* table(s): ${modTables.join(', ')}`,
      ];
    }
    return [];
  } finally {
    if (daemon) {
      await daemon.stop();
    }
    try {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may keep SQLite WAL handles briefly open after stop
    }
  }
}

async function main(): Promise<void> {
  const repoRoot = resolve('.');
  const modulesRoot = join(repoRoot, 'modules');
  const sharedDdlTables = loadSharedDdlTableMap(repoRoot);

  const moduleDirs = readdirSync(modulesRoot)
    .filter((entry) => {
      try {
        return lstatSync(join(modulesRoot, entry)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();

  const scans = moduleDirs.map((dir) => scanModule(repoRoot, dir, sharedDdlTables));
  const violations: string[] = [];

  // Build authoritative table -> owning module(s) map from DDL definitions + explicit declarations.
  const tableOwners = new Map<string, Set<string>>();
  const addOwner = (table: string, moduleDir: string): void => {
    let owners = tableOwners.get(table);
    if (!owners) {
      owners = new Set<string>();
      tableOwners.set(table, owners);
    }
    owners.add(moduleDir);
  };

  for (const scan of scans) {
    for (const table of scan.createdTables) addOwner(table, scan.moduleDir);
    for (const table of scan.declaredOwnedTables) addOwner(table, scan.moduleDir);
  }

  // Check 1: Every module that creates SQLite tables or imports MOD_*_DDL must claim namespace & register owned tables.
  for (const scan of scans) {
    if (!scan.createsTables) continue;
    const missing: string[] = [];
    if (!scan.hasGetStorageNamespace) missing.push('getStorageNamespace');
    if (!scan.hasRegisterOwnedTables) missing.push('registerOwnedTables');
    if (missing.length > 0) {
      const tableList = [...scan.createdTables].sort().join(', ');
      const suffix = tableList ? ` (tables: ${tableList})` : '';
      violations.push(
        `MODULE ABI [storage-registration] modules/${scan.moduleDir}/src: creates SQLite tables${suffix} without calling ${missing.join(' and ')}`,
      );
    }
  }

  // Check 2a: No two modules may create/declare ownership of the same mod_* table.
  for (const [table, owners] of [...tableOwners.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (owners.size > 1) {
      violations.push(
        `MODULE ABI [table-ownership-collision] table "${table}" is owned/created by multiple modules: ${[...owners].sort().join(', ')}`,
      );
    }
  }

  // Check 2b: Zero cross-module mod_* table references in non-test module source files.
  for (const scan of scans) {
    for (const ref of scan.references) {
      const owners = tableOwners.get(ref.token);
      if (!owners || owners.has(scan.moduleDir)) continue;
      violations.push(
        `MODULE ABI [cross-module-table] ${ref.relPath}:${ref.line}: references "${ref.token}" owned by ${[...owners].sort().join(', ')}`,
      );
    }
  }

  // Check 3: apps/daemon/src/opt-in-catalog.ts must not externally register ABI hooks on behalf of modules.
  for (const issue of checkOptInCatalog(repoRoot)) {
    violations.push(`MODULE ABI [catalog-external-glue] ${issue}`);
  }

  // Check 4: Runtime lazy-DDL boot proof (default boot with disabled opt-in modules creates zero mod_* tables).
  for (const issue of await runLazyDdlBootProof()) {
    violations.push(`MODULE ABI [lazy-ddl-boot] ${issue}`);
  }

  if (violations.length > 0) {
    for (const v of violations) {
      console.error(v);
    }
    console.error(
      `module-abi:check FAILED (${violations.length} violation(s) across ${scans.length} module(s), ${tableOwners.size} owned mod_* table(s)).`,
    );
    process.exit(1);
  }

  console.log(
    `module-abi:check OK (${scans.length} module(s), ${tableOwners.size} owned mod_* table(s), zero cross-module queries, zero catalog ABI glue, zero eager mod_* tables at boot).`,
  );
}

await main();
