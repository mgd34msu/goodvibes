import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);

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

const files = [
  ...collectTsFiles(resolve('packages')),
  ...collectTsFiles(resolve('modules')),
  ...collectTsFiles(resolve('apps')),
  ...collectTsFiles(resolve('scripts')).filter((f) => !f.endsWith('no-any.ts')),
];

let violations = 0;
for (const file of files) {
  const sourceText = readFileSync(file, 'utf8');
  const scriptKind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.ESNext, true, scriptKind);

  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      console.error(`${file}:${pos.line + 1}:${pos.character + 1}: forbidden \`any\` type`);
      violations += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

if (violations > 0) {
  console.error(`any:check FAILED (${violations} violation(s)).`);
  process.exit(1);
}
console.log(`any:check OK (${files.length} files, 0 \`any\` types via TypeScript AST).`);
