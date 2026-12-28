import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { removeTemporaryFolder, temporaryFolder } from './temporary-folder.ts';

const FORBIDDEN_CLI_FLAGS = new Set([
  '--timeout',
  '--retry',
  '--rerun-each',
  '--bail',
  '--preload',
  '-r',
  '--only',
  '--todo',
  '--pass-with-no-tests',
  '-u',
  '--update-snapshots',
]);

const FORBIDDEN_LINE_PATTERNS: ReadonlyArray<{ readonly name: string; readonly re: RegExp }> = [
  { name: 'Bun.sleep / Bun.sleepSync', re: /\bBun\.sleep(?:Sync)?\s*\(/ },
  { name: 'Atomics.wait', re: /\bAtomics\.wait\s*\(/ },
  { name: 'timers/promises sleep', re: /from\s+['"](?:node:)?timers\/promises['"]/ },
  { name: 'snapshot matcher', re: /\.(?:toMatchSnapshot|toMatchInlineSnapshot)\s*\(/ },
  { name: 'mock.module / jest.mock / vi.mock', re: /\b(?:mock\.module|jest\.mock|vi\.mock)\s*\(/ },
  { name: 'skipped, focused, or todo test', re: /\b(?:test|it|describe)\.(?:skip|todo|only|fixme|skipIf|todoIf)\s*\(|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/ },
];

const SET_TIMEOUT_PROMISE_RE = /new\s+Promise\s*(?:<[^>\n]+>)?\s*\(\s*(?:(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>|function\b[^{]*)\s*(?:\{[\s\S]{0,200}?\bsetTimeout\s*\(|\bsetTimeout\s*\()/g;
const IGNORE_DIRS = new Set(['node_modules', 'dist', 'dist-types', 'target', '.git']);

function isTestFileName(name: string): boolean {
  return name.endsWith('.test.ts') || name.endsWith('.test.tsx');
}

function unrefTimer(timer: unknown): void {
  if (
    typeof timer === 'object'
    && timer !== null
    && 'unref' in timer
    && typeof timer.unref === 'function'
  ) {
    timer.unref();
  }
}

function collectFiles(root: string, predicate: (entry: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const entry of entries) {
      if (IGNORE_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && predicate(entry)) out.push(full);
    }
  };
  let rootSt: ReturnType<typeof lstatSync>;
  try { rootSt = lstatSync(root); } catch { return []; }
  if (rootSt.isFile()) return predicate(root) ? [root] : [];
  if (rootSt.isDirectory()) walk(root);
  return out.sort();
}

const rawArgs = process.argv.slice(2);
const pathArgs: string[] = [];
const passthroughFlags: string[] = [];
let hasNameFilter = false;
for (let i = 0; i < rawArgs.length; i += 1) {
  const a = rawArgs[i]!;
  const flagName = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
  if (FORBIDDEN_CLI_FLAGS.has(flagName)) {
    console.error(`REFUSED CLI flag: ${flagName} is forbidden by GoodVibes test policy.`);
    process.exit(1);
  }
  if ((a === '-t' || a === '--test-name-pattern') && rawArgs[i + 1]) {
    hasNameFilter = true;
    passthroughFlags.push(a, rawArgs[++i]!);
  } else if (flagName === '-t' || flagName === '--test-name-pattern') {
    hasNameFilter = true;
    passthroughFlags.push(a);
  } else if (a.startsWith('-')) {
    passthroughFlags.push(a);
  } else {
    pathArgs.push(a);
  }
}

// Refuse any bunfig.toml retry/rerun-each configuration
const bunfigFiles = [
  ...(existsSync(resolve('bunfig.toml')) ? [resolve('bunfig.toml')] : []),
  ...collectFiles(resolve('packages'), (e) => e === 'bunfig.toml'),
  ...collectFiles(resolve('modules'), (e) => e === 'bunfig.toml'),
  ...collectFiles(resolve('apps'), (e) => e === 'bunfig.toml'),
];
for (const bf of bunfigFiles) {
  const txt = readFileSync(bf, 'utf8');
  if (/^\s*(?:retry|rerunEach|rerun-each)\s*=/m.test(txt)) {
    console.error(`REFUSED ${bf}: retry/rerunEach is forbidden in bunfig.toml`);
    process.exit(1);
  }
}

const files: string[] = [];
if (pathArgs.length > 0) {
  for (const rawPath of pathArgs) {
    const abs = resolve(rawPath);
    const matched = collectFiles(abs, isTestFileName);
    if (matched.length === 0) {
      console.error(`REFUSED test path "${rawPath}": not found or contains no .test.ts/.test.tsx files.`);
      process.exit(1);
    }
    files.push(...matched);
  }
} else {
  for (const r of [resolve('packages'), resolve('modules'), resolve('apps')]) {
    files.push(...collectFiles(r, isTestFileName));
  }
}

if (files.length === 0) {
  console.error('No test files found.');
  process.exit(1);
}

// Admission scan (regex + TypeScript AST) across all selected test files before launching anything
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
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.ESNext, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visitAst = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      // Catch bracket-computed `Bun['sleep'](...)` / `Atomics['wait'](...)`
      if (ts.isElementAccessExpression(expr) && ts.isStringLiteral(expr.argumentExpression)) {
        const obj = expr.expression.getText(sf);
        const key = expr.argumentExpression.text;
        if ((obj === 'Bun' && (key === 'sleep' || key === 'sleepSync')) || (obj === 'Atomics' && key === 'wait')) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          console.error(`REFUSED ${file}:${pos.line + 1} (computed ${obj}['${key}'])`);
          refused += 1;
        }
      }
      // Catch `Promise.withResolvers()` paired with `setTimeout` inside the enclosing block/file
      if (expr.getText(sf) === 'Promise.withResolvers') {
        let ancestor: ts.Node | undefined = node.parent;
        while (ancestor && !ts.isBlock(ancestor) && !ts.isSourceFile(ancestor) && !ts.isModuleBlock(ancestor)) {
          ancestor = ancestor.parent;
        }
        if (ancestor && /\bsetTimeout\s*\(/.test(ancestor.getText(sf))) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          console.error(`REFUSED ${file}:${pos.line + 1} (Promise.withResolvers + setTimeout sleep)`);
          refused += 1;
        }
      }
    }
    ts.forEachChild(node, visitAst);
  };
  visitAst(sf);
}
if (refused > 0) {
  process.exit(1);
}

// Per-file isolated worker pool with temp HOME + network-block preload
const preloadPath = resolve('scripts/test-network-guard.ts');
const workers = Math.max(1, Math.min(files.length, Math.max(1, availableParallelism() - 1)));
/** A file is ended when no test of it has ended for so long, which is a test that hangs. How long it takes in all depends on the computer. */
const DEFAULT_FILE_TIMEOUT_MS = 90_000;
const parsedTimeoutEnv = process.env['GOODVIBES_TEST_FILE_TIMEOUT_MS']
  ? Number.parseInt(process.env['GOODVIBES_TEST_FILE_TIMEOUT_MS'], 10)
  : Number.NaN;
const fileTimeoutMs = Number.isFinite(parsedTimeoutEnv) && parsedTimeoutEnv > 0
  ? parsedTimeoutEnv
  : DEFAULT_FILE_TIMEOUT_MS;

/** Bun writes one of these with each test that has ended. */
const TEST_ENDED = /\((?:pass|fail)\)/g;

const POST_EXIT_STREAM_IDLE_MS = 1_000;
const POST_EXIT_STREAM_MAX_MS = 5_000;

const drainStreamBounded = async (
  stream: ReadableStream<Uint8Array> | null,
  exitedPromise: Promise<number>,
  onTimeoutRegister: (cancelFn: () => void) => void,
  onTestEnded: () => void,
): Promise<string> => {
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let output = '';
  const ended = new RegExp(TEST_ENDED);
  let finished = false;
  let processExited = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelReader = (): void => {
    if (finished) return;
    void reader.cancel().catch(() => {});
  };
  const armPostExitIdleTimer = (): void => {
    if (finished || !processExited) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(cancelReader, POST_EXIT_STREAM_IDLE_MS);
    unrefTimer(idleTimer);
  };
  onTimeoutRegister(cancelReader);
  void exitedPromise.then(() => {
    if (finished) return;
    processExited = true;
    armPostExitIdleTimer();
    maxTimer = setTimeout(cancelReader, POST_EXIT_STREAM_MAX_MS);
    unrefTimer(maxTimer);
  }, () => {});
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        // A mark can be cut in two by the end of a piece
        ended.lastIndex = Math.max(0, output.length - 5);
        output += decoder.decode(value, { stream: true });
        if (ended.test(output)) onTestEnded();
        if (processExited) armPostExitIdleTimer();
      }
    }
  } catch {
    // Stream aborted or cancelled after exit/timeout; return partial output collected so far.
  } finally {
    finished = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  output += decoder.decode();
  return output;
};

interface FileResult {
  readonly file: string;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly output: string;
  readonly ranCount: number;
  readonly skipCount: number;
  readonly timedOut: boolean;
}

const results: FileResult[] = [];
const running = new Set<{ kill(signal: 'SIGKILL'): void }>();
let cursor = 0;
/** Variables that hold a credential, by their name. No test gets those of whoever runs it; one that needs such a variable sets it itself. */
const CREDENTIAL_NAME_RE = /PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|CREDENTIAL|APIKEY|(?:^|_)(?:KEYS?|PAT)\d*(?:_|$)|_PWD$/;

const startedAll = Date.now();

const runWorker = async (): Promise<void> => {
  while (true) {
    const idx = cursor++;
    if (idx >= files.length) return;
    const file = files[idx]!;
    // What a test leaves behind goes with it.
    const sandbox = temporaryFolder('gv-test-');
    const sandboxHome = join(sandbox, 'home');
    const sandboxTmp = join(sandbox, 'tmp');
    mkdirSync(sandboxHome);
    mkdirSync(sandboxTmp);
    const t0 = Date.now();
    const cleanChildEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(process.env)) {
      const ku = k.toUpperCase();
      if (
        ku === 'CLAUDECODE'
        || ku.startsWith('CLAUDE_CODE_')
        || ku === 'CLAUDE_EFFORT'
        || ku === 'CLAUDE_PID'
        || ku === 'CLAUDE_AGENT_SDK_VERSION'
        || ku === 'ELECTRON_RUN_AS_NODE'
        || ku === 'GOODVIBES_ACP_STARTED_FOR'
        || CREDENTIAL_NAME_RE.test(ku)
      ) {
        continue;
      }
      cleanChildEnv[k] = v;
    }
    try {
      const proc = Bun.spawn(
        ['bun', 'test', '--timeout=0', '--preload', preloadPath, ...passthroughFlags, file],
        {
          stdout: 'pipe',
          stderr: 'pipe',
          env: {
            ...cleanChildEnv,
            // Dates look the same in the tests on every computer.
            LC_ALL: undefined,
            LC_TIME: 'C',
            HOME: sandboxHome,
            TMPDIR: sandboxTmp,
            TMP: sandboxTmp,
            TEMP: sandboxTmp,
            GOODVIBES_HOME: join(sandboxHome, '.goodvibes', 'v4'),
            GOODVIBES_TEST_ISOLATED: '1',
          },
        },
      );
      running.add(proc);
      let timedOut = false;
      let exited = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      const streamCancels: Array<() => void> = [];
      const registerStreamCancel = (cancelFn: () => void): void => {
        streamCancels.push(cancelFn);
        if (timedOut) cancelFn();
      };
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (!exited) {
          try { proc.kill('SIGTERM'); } catch { /* ignore */ }
          killTimer = setTimeout(() => {
            if (exited) return;
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          }, 3_000);
          unrefTimer(killTimer);
        } else {
          for (const cancelFn of streamCancels) cancelFn();
        }
      }, fileTimeoutMs);
      unrefTimer(timeoutTimer);
      const onTestEnded = (): void => {
        if (!timedOut) timeoutTimer.refresh();
      };
      const markExited = (): void => {
        exited = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
      };
      void proc.exited.then(markExited, markExited);
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          drainStreamBounded(proc.stdout, proc.exited, registerStreamCancel, onTestEnded),
          drainStreamBounded(proc.stderr, proc.exited, registerStreamCancel, onTestEnded),
          proc.exited,
        ]);
        const combined = `${stdout}${stderr}`;
        const ranMatch = /Ran (\d+) tests? across/.exec(combined);
        const skipMatch = /\b(\d+)\s+skip\b/.exec(combined);
        const ranCount = ranMatch ? Number.parseInt(ranMatch[1]!, 10) : 0;
        const skipCount = skipMatch ? Number.parseInt(skipMatch[1]!, 10) : 0;
        results.push({
          file: relative(process.cwd(), file),
          exitCode: timedOut ? 124 : exitCode,
          durationMs: Date.now() - t0,
          output: combined,
          ranCount,
          skipCount,
          timedOut,
        });
      } finally {
        running.delete(proc);
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
      }
    } finally {
      removeTemporaryFolder(sandbox);
    }
  }
};

// Only then does what they write go with them.
process.on('exit', () => {
  for (const proc of running) proc.kill('SIGKILL');
});
await Promise.all(Array.from({ length: workers }, () => runWorker()));

let passed = 0;
let failed = 0;
let totalRan = 0;
for (const r of results) {
  totalRan += r.ranCount;
  const zeroTestsViolation = !hasNameFilter && r.ranCount === 0;
  const skipViolation = r.skipCount > 0;
  if (!r.timedOut && r.exitCode === 0 && !zeroTestsViolation && !skipViolation) {
    passed += 1;
  } else {
    failed += 1;
    if (r.timedOut) {
      console.error(`\n--- TIMEOUT ${r.file} (no test ended for ${fileTimeoutMs}ms) ---\n${r.output}`);
    } else {
      const reason = zeroTestsViolation
        ? 'ran 0 tests'
        : skipViolation
          ? `skipped ${r.skipCount} test(s)`
          : `exit ${r.exitCode}`;
      console.error(`\n--- FAIL ${r.file} (${reason}, ${r.durationMs}ms) ---\n${r.output}`);
    }
  }
}

if (hasNameFilter && totalRan === 0) {
  console.error('FAIL: test name filter matched 0 tests.');
  process.exit(1);
}

const totalMs = Date.now() - startedAll;
const slowest = [...results].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
console.log(`Slowest files: ${slowest.map((s) => `${s.file} (${s.durationMs}ms)`).join(', ')}`);
console.log(`Files run: ${results.length}, tests: ${totalRan}, passed: ${passed}, failed: ${failed}, refused: 0 [${totalMs}ms across ${workers} workers]`);
process.exit(failed > 0 ? 1 : 0);
