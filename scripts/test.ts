import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const FORBIDDEN_PATTERNS: ReadonlyArray<{ readonly name: string; readonly re: RegExp }> = [
  { name: 'Bun.sleep / Bun.sleepSync', re: /\bBun\.sleep(?:Sync)?\s*\(/ },
  { name: 'timers/promises sleep', re: /from\s+['"](?:node:)?timers\/promises['"]/ },
  { name: 'mock.module / jest.mock / vi.mock', re: /\b(?:mock\.module|jest\.mock|vi\.mock)\s*\(/ },
  { name: 'skipped or todo test', re: /\b(?:test|it|describe)\.(?:skip|todo|only|skipIf|todoIf)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/ },
];

function collectTestFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist' || entry === 'target' || entry === '.git') continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (entry.endsWith('.test.ts') || entry.endsWith('.test.tsx')) out.push(full);
    }
  };
  const st = statSync(root);
  if (st.isFile()) return [root];
  walk(root);
  return out.sort();
}

const args = process.argv.slice(2);
const roots = args.length > 0 ? args.map((a) => resolve(a)) : [resolve('packages'), resolve('apps')];
const files = roots.flatMap((r) => {
  try { return collectTestFiles(r); } catch { return []; }
});

if (files.length === 0) {
  console.error('No test files found.');
  process.exit(1);
}

let refused = 0;
for (const file of files) {
  const content = readFileSync(file, 'utf8');
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.re.test(line)) {
        console.error(`REFUSED ${file}:${i + 1} (${rule.name})`);
        refused += 1;
      }
    }
  }
}
if (refused > 0) {
  process.exit(1);
}

const sandboxHome = mkdtempSync(join(tmpdir(), 'gv-next-test-home-'));
try {
  const proc = Bun.spawn(['bun', 'test', '--timeout=0', ...files], {
    stdout: 'inherit',
    stderr: 'inherit',
    env: {
      ...process.env,
      HOME: sandboxHome,
      GOODVIBES_HOME: join(sandboxHome, '.goodvibes', 'next'),
      GOODVIBES_TEST_ISOLATED: '1',
    },
  });
  const code = await proc.exited;
  process.exit(code);
} finally {
  rmSync(sandboxHome, { recursive: true, force: true });
}
