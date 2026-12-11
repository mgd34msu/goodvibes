import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ANY_RE = /(?::\s*any\b|\bas\s+any\b|<any>|Array<any>|Record<[^,>]+,\s*any>)/;

function collectTsFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist' || entry === 'target' || entry === '.git') continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) out.push(full);
    }
  };
  try {
    walk(root);
  } catch {
    // directory may not exist yet
  }
  return out.sort();
}

const files = [
  ...collectTsFiles(resolve('packages')),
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
