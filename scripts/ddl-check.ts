import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

const SCAN_ROOTS: readonly string[] = ['packages', 'modules', 'apps'];
const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git', 'generated']);

/**
 * Matches SQLite DDL statements:
 *   CREATE [TEMP | TEMPORARY] [VIRTUAL] TABLE [IF NOT EXISTS] [schema.]table_name ( | AS | USING )
 *
 * Scanned strictly inside TypeScript string/template literal chunks (never comments,
 * regex literals, or interpolated dynamic table names).
 */
const CREATE_TABLE_DDL_RE =
  /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["'`\[]?[A-Za-z_][A-Za-z0-9_]*["'`\]]?\s*\.\s*)?["'`\[]?([A-Za-z_][A-Za-z0-9_]*)["'`\]]?(?=\s*(?:\(|AS\b|USING\b))/gi;

export interface TableDdlOccurrence {
  readonly table: string;
  readonly rawTable: string;
  readonly file: string;
  readonly line: number;
}

function isProductionTsFile(filename: string): boolean {
  if (!filename.endsWith('.ts') && !filename.endsWith('.tsx')) return false;
  if (filename.endsWith('.d.ts')) return false;
  if (
    filename.endsWith('.test.ts')
    || filename.endsWith('.test.tsx')
    || filename.endsWith('.spec.ts')
    || filename.endsWith('.spec.tsx')
  ) {
    return false;
  }
  return true;
}

function collectProductionFiles(root: string): string[] {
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
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && isProductionTsFile(entry)) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function scanLiteralChunk(
  sf: ts.SourceFile,
  relPath: string,
  chunkText: string,
  chunkStartOffset: number,
  isTemplate: boolean,
  out: TableDdlOccurrence[],
): void {
  const startLine = sf.getLineAndCharacterOfPosition(chunkStartOffset).line;
  CREATE_TABLE_DDL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CREATE_TABLE_DDL_RE.exec(chunkText)) !== null) {
    const rawTable = match[1];
    if (!rawTable) continue;
    const lineOffset = isTemplate ? countNewlines(chunkText.slice(0, match.index)) : 0;
    out.push({
      table: rawTable.toLowerCase(),
      rawTable,
      file: relPath,
      line: startLine + lineOffset + 1,
    });
  }
}

export function extractTableDdlFromSource(
  filePath: string,
  relPath: string,
  sourceText: string,
): TableDdlOccurrence[] {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ESNext, true, scriptKind);
  const occurrences: TableDdlOccurrence[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node)) {
      scanLiteralChunk(sf, relPath, node.text, node.getStart(sf), false, occurrences);
      return;
    }
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      scanLiteralChunk(sf, relPath, node.text, node.getStart(sf), true, occurrences);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      scanLiteralChunk(sf, relPath, node.head.text, node.head.getStart(sf), true, occurrences);
      for (const span of node.templateSpans) {
        visit(span.expression);
        scanLiteralChunk(sf, relPath, span.literal.text, span.literal.getStart(sf), true, occurrences);
      }
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return occurrences;
}

function main(): void {
  const repoRoot = resolve('.');
  const scannedFiles = SCAN_ROOTS.flatMap((root) => collectProductionFiles(resolve(repoRoot, root))).sort();

  const byTable = new Map<string, TableDdlOccurrence[]>();
  for (const file of scannedFiles) {
    const sourceText = readFileSync(file, 'utf8');
    if (!/CREATE\s+/i.test(sourceText)) continue;
    const rel = relative(repoRoot, file).replace(/\\/g, '/');
    for (const occ of extractTableDdlFromSource(file, rel, sourceText)) {
      const list = byTable.get(occ.table) ?? [];
      list.push(occ);
      byTable.set(occ.table, list);
    }
  }

  let duplicateCount = 0;
  for (const [table, occurrences] of [...byTable.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (occurrences.length > 1) {
      duplicateCount += 1;
      const locations = occurrences.map((o) => `${o.file}:${o.line}`).join(', ');
      console.error(`DDL DUPLICATE TABLE "${table}" defined in ${occurrences.length} places: ${locations}`);
    }
  }

  if (duplicateCount > 0) {
    console.error(
      `ddl:check FAILED (${duplicateCount} duplicate table(s) across ${scannedFiles.length} production files, ${byTable.size} unique tables).`,
    );
    process.exit(1);
  }

  console.log(
    `ddl:check OK (${byTable.size} unique tables verified across ${scannedFiles.length} production files, 0 duplicates).`,
  );
}

if (import.meta.main) {
  main();
}
