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
const USAGE = 'Usage: eval-tasks.ts [suiteDir] [--command "<program and args>"] [--trials <k>] [--variant-a <label>=<prefix>] [--variant-b <label>=<prefix>] [--allow-unsafe-host-verifier]';
function failUsage(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

const KNOWN_VALUE_FLAGS = new Set(['--command', '--trials', '--variant-a', '--variant-b']);
const flagValues = new Map<string, string>();
let allowUnsafeHostVerifier = false;
const positional: string[] = [];
let endOfOptions = false;
for (let i = 0; i < args.length; i++) {
  const token = args[i]!;
  if (endOfOptions) {
    positional.push(token);
    continue;
  }
  if (token === '--') {
    endOfOptions = true;
    continue;
  }
  if (token === '-h' || token === '--help') {
    console.log(USAGE);
    process.exit(0);
  }
  if (token === '--allow-unsafe-host-verifier') {
    allowUnsafeHostVerifier = true;
    continue;
  }
  if (token.startsWith('-')) {
    const eq = token.indexOf('=');
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    if (!KNOWN_VALUE_FLAGS.has(flag)) {
      failUsage(`Unknown option: ${token}`);
    }
    if (flagValues.has(flag)) {
      failUsage(`Duplicate option: ${flag}`);
    }
    let val: string | undefined;
    if (eq >= 0) {
      val = token.slice(eq + 1);
    } else {
      const next = args[i + 1];
      const nextFlag = next !== undefined && next.includes('=') ? next.slice(0, next.indexOf('=')) : next;
      if (
        next === undefined
        || (nextFlag !== undefined && KNOWN_VALUE_FLAGS.has(nextFlag))
        || next === '--'
        || next === '--help'
        || next === '-h'
      ) {
        failUsage(`Missing value for option: ${flag}`);
      }
      val = next;
      i++;
    }
    if (!val || val.trim().length === 0) {
      failUsage(`Empty value for option: ${flag}`);
    }
    flagValues.set(flag, val);
    continue;
  }
  positional.push(token);
}
if (positional.length > 1) {
  failUsage(`Unexpected extra positional argument: ${positional[1]}`);
}

const commandRaw = flagValues.get('--command');
const command = commandRaw ? commandRaw.trim().split(/\s+/).filter(Boolean) : undefined;
if (flagValues.has('--command') && (!command || command.length === 0)) {
  failUsage('Invalid --command value.');
}
const trialsRaw = flagValues.get('--trials');
if (trialsRaw !== undefined && !/^[1-9]\d*$/.test(trialsRaw.trim())) {
  failUsage('Invalid --trials value (expected an integer from 1 to 20).');
}
const trialsCount = trialsRaw !== undefined ? Number(trialsRaw.trim()) : 1;
if (!Number.isInteger(trialsCount) || trialsCount < 1 || trialsCount > 20) {
  failUsage('Invalid --trials value (expected an integer from 1 to 20).');
}
const variantARaw = flagValues.get('--variant-a');
const variantBRaw = flagValues.get('--variant-b');
if (Boolean(variantARaw) !== Boolean(variantBRaw)) {
  failUsage('Both --variant-a and --variant-b must be provided with non-empty values for A/B comparison.');
}
const suiteDir = resolve(positional[0] ?? join(import.meta.dir, '..', 'eval', 'tasks'));

function parseVariant(raw: string, flag: string): { readonly label: string; readonly prefix: string } {
  const eq = raw.indexOf('=');
  if (eq === 0) failUsage(`${flag} requires a non-empty label before '='.`);
  if (eq < 0) {
    const label = raw.trim();
    if (!label) failUsage(`${flag} requires a non-empty label.`);
    return { label, prefix: '' };
  }
  const label = raw.slice(0, eq).trim();
  if (!label) failUsage(`${flag} requires a non-empty label before '='.`);
  return { label, prefix: raw.slice(eq + 1).trim() };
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
      runs.push(await runTaskSuite(copy, {
        executor,
        sourceDir: suiteDir,
        ...(allowUnsafeHostVerifier ? { allowUnsafeHostVerifier: true } : {}),
      }));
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
  const aSpec = parseVariant(variantARaw, '--variant-a');
  const bSpec = parseVariant(variantBRaw, '--variant-b');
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
