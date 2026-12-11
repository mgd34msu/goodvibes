import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ANY_RE = /(?::\s*any\b|\bas\s+any\b|\bsatisfies\s+any\b|\bextends\s+any\b|=\s*any\b|[|&]\s*any\b|\breadonly\s+any\b|<[^>\n]*\bany\b[^>\n]*>)/;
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
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trimStart().startsWith('//') || line.trimStart().startsWith('*')) continue;
    if (ANY_RE.test(line)) {
      console.error(`${file}:${i + 1}: forbidden \`any\` type`);
      violations += 1;
    }
  }
}

if (violations > 0) {
  console.error(`any:check FAILED (${violations} violation(s)).`);
  process.exit(1);
}
console.log(`any:check OK (${files.length} files, 0 \`any\` types).`);
