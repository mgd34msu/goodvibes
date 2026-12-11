import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const FORBIDDEN_LINE_PATTERNS: ReadonlyArray<{ readonly name: string; readonly re: RegExp }> = [
  { name: 'Bun.sleep / Bun.sleepSync', re: /\bBun\.sleep(?:Sync)?\s*\(/ },
  { name: 'timers/promises sleep', re: /from\s+['"](?:node:)?timers\/promises['"]/ },
  { name: 'snapshot matcher', re: /\.(?:toMatchSnapshot|toMatchInlineSnapshot)\s*\(/ },
  { name: 'mock.module / jest.mock / vi.mock', re: /\b(?:mock\.module|jest\.mock|vi\.mock)\s*\(/ },
  { name: 'skipped or todo test', re: /\b(?:test|it|describe)\.(?:skip|todo|only|skipIf|todoIf)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/ },
];

const SET_TIMEOUT_PROMISE_RE = /new\s+Promise\s*(?:<[^>\n]+>)?\s*\(\s*(?:(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>|function\b[^{]*)\s*(?:\{[\s\S]{0,200}?\bsetTimeout\s*\(|\bsetTimeout\s*\()/g;

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);

function collectTestFiles(root: string): string[] {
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
      else if (st.isFile() && (entry.endsWith('.test.ts') || entry.endsWith('.test.tsx'))) out.push(full);
    }
  };
  let rootSt: ReturnType<typeof lstatSync>;
  try {
    rootSt = lstatSync(root);
  } catch {
    return [];
  }
  if (rootSt.isFile()) return [root];
  if (rootSt.isDirectory()) walk(root);
  return out.sort();
}

const rawArgs = process.argv.slice(2);
const pathArgs: string[] = [];
const passthroughFlags: string[] = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  const a = rawArgs[i]!;
  if (a === '-t' && rawArgs[i + 1]) {
    passthroughFlags.push(a, rawArgs[++i]!);
  } else if (a.startsWith('-')) {
    passthroughFlags.push(a);
  } else {
    pathArgs.push(a);
  }
}

const roots = pathArgs.length > 0
  ? pathArgs.map((a) => resolve(a))
  : [resolve('packages'), resolve('modules'), resolve('apps')];
const files = roots.flatMap((r) => collectTestFiles(r));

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
    for (const rule of FORBIDDEN_LINE_PATTERNS) {
      if (rule.re.test(line)) {
        console.error(`REFUSED ${file}:${i + 1} (${rule.name})`);
        refused += 1;
      }
    }
  }
  SET_TIMEOUT_PROMISE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SET_TIMEOUT_PROMISE_RE.exec(content)) !== null) {
    const lineNo = content.slice(0, m.index).split('\n').length;
    console.error(`REFUSED ${file}:${lineNo} (setTimeout promise wait)`);
    refused += 1;
  }
}
if (refused > 0) {
  process.exit(1);
}

const sandboxHome = mkdtempSync(join(tmpdir(), 'gv-next-test-home-'));
let exitCode = 1;
try {
  const proc = Bun.spawn(['bun', 'test', '--timeout=0', ...passthroughFlags, ...files], {
    stdout: 'inherit',
    stderr: 'inherit',
    env: {
      ...process.env,
      HOME: sandboxHome,
      GOODVIBES_HOME: join(sandboxHome, '.goodvibes', 'next'),
      GOODVIBES_TEST_ISOLATED: '1',
    },
  });
  exitCode = await proc.exited;
} finally {
  rmSync(sandboxHome, { recursive: true, force: true });
}
process.exit(exitCode);
