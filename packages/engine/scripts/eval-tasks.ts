/**
 * Run a task suite against the real program: each task's instruction goes
 * through one headless `goodvibes run`, then the task's verification script
 * decides pass or fail. The suite is copied to a scratch directory first, so
 * the checked-in fixtures are never changed.
 *
 *   bun packages/engine/scripts/eval-tasks.ts [suiteDir] [--command "<program and args>"]
 *
 * The default suite is packages/engine/eval/tasks; the default command is
 * `goodvibes` on PATH (it needs a configured provider). Exit 0 when every task
 * passed, 1 when any failed, 2 on a usage error.
 */
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHeadlessRunExecutor } from '../platform/src/platform/runtime/eval/headless-executor.ts';
import { formatTaskSuiteResult, runTaskSuite } from '../platform/src/platform/runtime/eval/task-suite.ts';

const args = process.argv.slice(2);
const flagValue = (flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const commandRaw = flagValue('--command');
const command = commandRaw ? commandRaw.split(/\s+/).filter(Boolean) : undefined;
if (args.includes('--command') && (!command || command.length === 0)) {
  console.error('Usage: eval-tasks.ts [suiteDir] [--command "<program and args>"] [--variant-a <label>=<prefix>] [--variant-b <label>=<prefix>]');
  process.exit(2);
}
const variantARaw = flagValue('--variant-a');
const variantBRaw = flagValue('--variant-b');

const consumedFlags = new Set(['--command', '--variant-a', '--variant-b']);
const positional: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (consumedFlags.has(args[i]!)) {
    i++;
    continue;
  }
  if (!args[i]!.startsWith('-')) positional.push(args[i]!);
}
const suiteDir = resolve(positional[0] ?? join(import.meta.dir, '..', 'eval', 'tasks'));

function parseVariant(raw: string): { readonly label: string; readonly prefix: string } {
  const eq = raw.indexOf('=');
  if (eq <= 0) return { label: raw.trim(), prefix: '' };
  return { label: raw.slice(0, eq).trim(), prefix: raw.slice(eq + 1).trim() };
}

async function runOneVariant(label: string | undefined, prefix: string | undefined) {
  const scratch = mkdtempSync(join(tmpdir(), 'goodvibes-eval-tasks-'));
  const startedAt = Date.now();
  try {
    const copy = join(scratch, 'suite');
    cpSync(suiteDir, copy, { recursive: true });
    const baseExecutor = createHeadlessRunExecutor({ command });
    const executor = prefix
      ? (ctx: Parameters<typeof baseExecutor>[0]) => baseExecutor({ ...ctx, instruction: `${prefix}\n\n${ctx.instruction}` })
      : baseExecutor;
    const result = await runTaskSuite(copy, { executor, sourceDir: suiteDir });
    return { label: label ?? 'default', result, durationMs: Date.now() - startedAt };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (variantARaw && variantBRaw) {
  const aSpec = parseVariant(variantARaw);
  const bSpec = parseVariant(variantBRaw);
  const aRun = await runOneVariant(aSpec.label, aSpec.prefix);
  const bRun = await runOneVariant(bSpec.label, bSpec.prefix);
  const passCount = (r: typeof aRun) => r.result.results.filter((item) => item.passed).length;
  console.log(`=== A/B Eval Comparison (${suiteDir}) ===`);
  console.log(`Variant A [${aRun.label}]: ${passCount(aRun)}/${aRun.result.results.length} passed (${aRun.durationMs}ms)`);
  console.log(`Variant B [${bRun.label}]: ${passCount(bRun)}/${bRun.result.results.length} passed (${bRun.durationMs}ms)`);
  console.log('');
  console.log(formatTaskSuiteResult({ ...aRun.result, suiteDir }));
  console.log(formatTaskSuiteResult({ ...bRun.result, suiteDir }));
  process.exitCode = aRun.result.passed && bRun.result.passed ? 0 : 1;
} else {
  const single = await runOneVariant(undefined, undefined);
  console.log(formatTaskSuiteResult({ ...single.result, suiteDir }));
  process.exitCode = single.result.passed ? 0 : 1;
}
