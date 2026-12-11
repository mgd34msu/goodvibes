import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);
const UPWARD_PKG_RE = /^@goodvibes\/(?:mod-|forge-|tracker-|secrets-1password|daemon|cli|web)/;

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
for (const spinePkg of ['contracts', 'redaction', 'judgment', 'policy-jev', 'sandbox', 'secrets', 'kernel']) {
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

// 2. Hard safety rule: NO test anywhere in the repo may spawn live `agy` or instantiate AntigravityAgentDriver without `spawnImpl`
const allTests = [
  ...collectTs(resolve('packages')),
  ...collectTs(resolve('modules')),
  ...collectTs(resolve('apps')),
].filter((f) => f.endsWith('.test.ts') || f.endsWith('.test.tsx'));

for (const file of allTests) {
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node: ts.Node): void => {
    // Check live `agy` spawns via Bun.spawn / Bun.spawnSync / child_process
    if (ts.isCallExpression(node)) {
      const exprText = node.expression.getText(sf);
      if (/\b(?:Bun\.spawn|Bun\.spawnSync|spawn|spawnSync|execFile|execFileSync|exec|execSync)$/.test(exprText)) {
        const firstArg = node.arguments[0]?.getText(sf) ?? '';
        if (/['"]agy['"]/.test(firstArg)) {
          console.error(`SAFETY VIOLATION ${relative(repoRoot, file)}: live Antigravity (agy) process spawn in test is forbidden`);
          violations += 1;
        }
      }
    }
    // Check `new AntigravityAgentDriver(...)` in tests must pass `spawnImpl`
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

if (violations > 0) {
  console.error(`architecture:check FAILED (${violations} violation(s)).`);
  process.exit(1);
}
console.log('architecture:check OK (AST spine layering + Antigravity safety boundary verified).');
