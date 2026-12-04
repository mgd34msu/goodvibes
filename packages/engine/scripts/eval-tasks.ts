/**
 * Run a task suite against the real program: each task's instruction goes
 * through one headless `goodvibes run`, then the task's verification script
 * decides pass or fail. The suite is copied to a scratch directory first, so
 * the checked-in fixtures are never changed.
 *
 *   bun packages/engine/scripts/eval-tasks.ts [suiteDir] [--command "<program and args>"] [--trials <k>] [--variant-a <label>=<prefix>] [--variant-b <label>=<prefix>]
 *
 * The default suite is packages/engine/eval/tasks; the default command is
 * `goodvibes` on PATH (it needs a configured provider). Exit 0 when every task
 * passed, 1 when any failed, 2 on a usage error.
 */
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHeadlessRunExecutor } from '../platform/src/platform/runtime/eval/headless-executor.ts';
import {
  formatTaskSuiteResult,
  formatTaskSuiteTrialsSummary,
  runTaskSuite,
  summarizeTaskSuiteTrials,
  type TaskSuiteResult,
} from '../platform/src/platform/runtime/eval/task-suite.ts';

const args = process.argv.slice(2);
const flagValue = (flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const commandRaw = flagValue('--command');
const command = commandRaw ? commandRaw.split(/\s+/).filter(Boolean) : undefined;
if (args.includes('--command') && (!command || command.length === 0)) {
  console.error('Usage: eval-tasks.ts [suiteDir] [--command "<program and args>"] [--trials <k>] [--variant-a <label>=<prefix>] [--variant-b <label>=<prefix>]');
  process.exit(2);
}
const trialsRaw = flagValue('--trials');
const trialsCount = trialsRaw ? Number.parseInt(trialsRaw, 10) : 1;
if (!Number.isInteger(trialsCount) || trialsCount < 1 || trialsCount > 20) {
  console.error('Invalid --trials value (expected an integer from 1 to 20).');
  process.exit(2);
}
const variantARaw = flagValue('--variant-a');
const variantBRaw = flagValue('--variant-b');

const consumedFlags = new Set(['--command', '--trials', '--variant-a', '--variant-b']);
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

async function runVariantTrials(label: string | undefined, prefix: string | undefined) {
  const runs: TaskSuiteResult[] = [];
  for (let t = 0; t < trialsCount; t++) {
    const scratch = mkdtempSync(join(tmpdir(), 'goodvibes-eval-tasks-'));
    try {
      const copy = join(scratch, 'suite');
      cpSync(suiteDir, copy, { recursive: true });
      const baseExecutor = createHeadlessRunExecutor({ command });
      const executor = prefix
        ? (ctx: Parameters<typeof baseExecutor>[0]) => baseExecutor({ ...ctx, instruction: `${prefix}\n\n${ctx.instruction}` })
        : baseExecutor;
      runs.push(await runTaskSuite(copy, { executor, sourceDir: suiteDir }));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  return {
    label: label ?? 'default',
    runs,
    summary: summarizeTaskSuiteTrials(runs, trialsCount),
  };
}

if (variantARaw && variantBRaw) {
  const aSpec = parseVariant(variantARaw);
  const bSpec = parseVariant(variantBRaw);
  const aRun = await runVariantTrials(aSpec.label, aSpec.prefix);
  const bRun = await runVariantTrials(bSpec.label, bSpec.prefix);
  console.log(`=== A/B Eval Comparison (${suiteDir}, ${trialsCount} trial(s)) ===`);
  console.log(formatTaskSuiteTrialsSummary(aRun.summary, aRun.label));
  console.log(formatTaskSuiteTrialsSummary(bRun.summary, bRun.label));
  const deltaPass1 = ((bRun.summary.passAt1 - aRun.summary.passAt1) * 100).toFixed(1);
  const deltaCost = (bRun.summary.costUsd - aRun.summary.costUsd).toFixed(4);
  console.log(`Delta (${bRun.label} - ${aRun.label}): pass@1=${deltaPass1}pp, cost=$${deltaCost}`);
  process.exitCode = aRun.runs.every((r) => r.passed) && bRun.runs.every((r) => r.passed) ? 0 : 1;
} else {
  const single = await runVariantTrials(undefined, undefined);
  if (trialsCount === 1) {
    console.log(formatTaskSuiteResult({ ...single.runs[0]!, suiteDir }));
    console.log(formatTaskSuiteTrialsSummary(single.summary));
  } else {
    console.log(formatTaskSuiteTrialsSummary(single.summary));
  }
  process.exitCode = single.runs.every((r) => r.passed) ? 0 : 1;
}
