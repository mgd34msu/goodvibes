import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);

/**
 * Non-increasing ceiling for `as unknown as` double-casts in `.test.ts`/`.test.tsx` files.
 * Production code is strictly enforced at 0 double-casts.
 */
const TEST_DOUBLE_CAST_CEILING = 595;

function collectTsFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORE_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && (entry.endsWith('.ts') || entry.endsWith('.tsx'))) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function isUnknownDoubleCast(node: ts.Node): boolean {
  if (!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node)) {
    return false;
  }
  const inner = unwrapParens(node.expression);
  return (
    (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner))
    && inner.type.kind === ts.SyntaxKind.UnknownKeyword
  );
}

const files = [
  ...collectTsFiles(resolve('packages')),
  ...collectTsFiles(resolve('modules')),
  ...collectTsFiles(resolve('apps')),
  ...collectTsFiles(resolve('scripts')).filter((f) => !f.endsWith('no-any.ts')),
];

let anyViolations = 0;
let prodDoubleCastViolations = 0;
let testDoubleCastCount = 0;

for (const file of files) {
  const sourceText = readFileSync(file, 'utf8');
  const scriptKind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.ESNext, true, scriptKind);
  const isTestFile = file.endsWith('.test.ts') || file.endsWith('.test.tsx');
  const isDeclarationFile = file.endsWith('.d.ts');

  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      console.error(`${file}:${pos.line + 1}:${pos.character + 1}: forbidden \`any\` type`);
      anyViolations += 1;
    }
    if (!isDeclarationFile && isUnknownDoubleCast(node)) {
      if (isTestFile) {
        testDoubleCastCount += 1;
      } else {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        console.error(
          `${file}:${pos.line + 1}:${pos.character + 1}: forbidden \`as unknown as\` double-cast in production code`,
        );
        prodDoubleCastViolations += 1;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

let failed = false;
if (anyViolations > 0) {
  console.error(`any:check FAILED (${anyViolations} \`any\` type violation(s)).`);
  failed = true;
}
if (prodDoubleCastViolations > 0) {
  console.error(`any:check FAILED (${prodDoubleCastViolations} production \`as unknown as\` double-cast violation(s); ceiling is 0).`);
  failed = true;
}
if (testDoubleCastCount > TEST_DOUBLE_CAST_CEILING) {
  console.error(
    `any:check FAILED (test \`as unknown as\` double-cast count ${testDoubleCastCount} exceeds non-increasing ceiling ${TEST_DOUBLE_CAST_CEILING}).`,
  );
  failed = true;
}
if (failed) {
  process.exit(1);
}
console.log(
  `any:check OK (${files.length} files, 0 \`any\` types, 0 production double-casts, ${testDoubleCastCount}/${TEST_DOUBLE_CAST_CEILING} test double-casts via TypeScript AST).`,
);
