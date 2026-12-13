import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  calibrate,
  calibrationRecord,
  createSystemOnePort,
  DEFAULT_MODEL,
  DEFAULT_SWEEP,
  endpointKind,
  formatReport,
  formatSweep,
  HOSTED_BASE_URL,
  SqliteDecisionLog,
  sweep,
  withDecisionLog,
  type CalibrationReport,
  type JudgmentAdapterKind,
} from '../packages/judgment/src/index.ts';
import { gateRegistry, platformDecisionRegistry } from '../packages/policy/src/batteries/registry.ts';
import { saveLocalCalibrationRecord } from '../packages/policy/src/calibration.ts';
// Register all platform domain batteries so `--all` discovers every real System One battery
import '../packages/tools-core/src/batteries.ts';
import '../packages/driver-native/src/routing-batteries.ts';
import '../packages/driver-native/src/compaction.ts';
import '../modules/mod-payments/src/batteries.ts';
import '../modules/mod-memory/src/batteries.ts';
import '../modules/mod-knowledge/src/batteries.ts';
import '../modules/mod-contracts/src/batteries.ts';
import '../modules/mod-browser/src/batteries.ts';
import '../modules/mod-email/src/batteries.ts';
import '../modules/mod-hooks/src/batteries.ts';
import '../modules/mod-occasions/src/batteries.ts';
import '../modules/mod-owner-profile/src/batteries.ts';

/**
 * System One / Jev Decision Battery Calibration CLI (`bun scripts/calibrate.ts`).
 *
 * Works identically for hosted Jev, Cloudflare Clef, Laya, AND local OpenAI-compatible
 * logprobs servers (llama.cpp `llama-server`, vLLM, Ollama, LM Studio, SGLang).
 *
 * Usage:
 *   bun scripts/calibrate.ts --dry-run [--gate|--all] [--only a,b] [--log <sqlite>] [--out <json>]
 *   bun scripts/calibrate.ts --gate [--endpoint https://...] [--model jev-latest] [--only a,b] [--log <sqlite>] [--out <json>] [--save]
 *   bun scripts/calibrate.ts --all  --adapter openai-logprobs --endpoint http://127.0.0.1:8080 --model qwen2.5-7b-instruct --save
 *   bun scripts/calibrate.ts sweep <report.json> [decision] [--thresholds 0.6,0.7,0.8]
 */

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--endpoint',
  '--model',
  '--data-dir',
  '--adapter',
  '--only',
  '--log',
  '--out',
  '--thresholds',
]);
const BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--dry-run',
  '--save',
  '--gate',
  '--all',
  '--help',
  '-h',
]);
const VALID_ADAPTERS: ReadonlySet<string> = new Set([
  'system-one',
  'cloudflare-workers-ai',
  'laya',
  'openai-logprobs',
]);

function parseCliArgs(argv: readonly string[]): {
  readonly flags: ReadonlyMap<string, string>;
  readonly bools: ReadonlySet<string>;
  readonly positionals: readonly string[];
} {
  const flags = new Map<string, string>();
  const bools = new Set<string>();
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        const name = arg.slice(0, eq);
        const rawVal = arg.slice(eq + 1);
        if (!VALUE_FLAGS.has(name)) {
          console.error(`Unknown or non-value option "${name}".`);
          process.exit(1);
        }
        const trimmed = rawVal.trim();
        if (!trimmed || trimmed.startsWith('-')) {
          console.error(`Invalid value "${rawVal}" for ${name}: expected a non-empty value not starting with "-".`);
          process.exit(1);
        }
        flags.set(name, trimmed);
        continue;
      }
      if (BOOL_FLAGS.has(arg)) {
        bools.add(arg);
        continue;
      }
      if (VALUE_FLAGS.has(arg)) {
        const next = argv[i + 1];
        if (next === undefined || next.trim() === '' || next.startsWith('-')) {
          console.error(`Missing or invalid value for ${arg}: received "${next ?? ''}".`);
          process.exit(1);
        }
        flags.set(arg, next.trim());
        i += 1;
        continue;
      }
      console.error(`Unknown option "${arg}".`);
      process.exit(1);
    }
    positionals.push(arg);
  }
  return { flags, bools, positionals };
}

const { flags, bools, positionals } = parseCliArgs(process.argv.slice(2));

const USAGE_TEXT = [
  'Usage:',
  '  bun scripts/calibrate.ts --dry-run [--gate|--all] [--only a,b] [--log <sqlite>] [--out <json>]',
  '  bun scripts/calibrate.ts [--gate|--all] [--endpoint URL] [--model NAME] [--adapter KIND] [--only a,b] [--log <sqlite>] [--out <json>] [--save] [--data-dir DIR]',
  '  bun scripts/calibrate.ts sweep <report.json> [decision] [--thresholds 0.6,0.7,0.8]',
].join('\n');

if (bools.has('--help') || bools.has('-h')) {
  console.log(USAGE_TEXT);
  process.exit(0);
}

if (bools.has('--gate') && bools.has('--all')) {
  console.error('Invalid options: --gate and --all are mutually exclusive.');
  console.error(USAGE_TEXT);
  process.exit(2);
}

function parseThresholdsFlag(thresholdsRaw: string): readonly number[] {
  const rawSegments = thresholdsRaw.split(',').map((t) => t.trim());
  if (rawSegments.length === 0 || rawSegments.some((segment) => segment.length === 0)) {
    console.error(`Invalid --thresholds value "${thresholdsRaw}": expected comma-separated numbers in [0, 1] with no empty entries.`);
    process.exit(1);
  }
  const parsed = rawSegments.map((segment) => Number(segment));
  if (parsed.some((n) => !Number.isFinite(n) || n < 0 || n > 1)) {
    console.error(`Invalid --thresholds value "${thresholdsRaw}": expected comma-separated numbers in [0, 1].`);
    process.exit(1);
  }
  return parsed;
}

const thresholdsRaw = flags.get('--thresholds');
const parsedThresholds = thresholdsRaw !== undefined ? parseThresholdsFlag(thresholdsRaw) : undefined;

if (positionals[0] === 'sweep') {
  if (positionals.length > 3) {
    console.error(`Unexpected positional argument(s) for sweep: ${positionals.slice(3).join(' ')}`);
    console.error('usage: calibrate sweep <report.json> [decision] [--thresholds 0.6,0.7]');
    process.exit(2);
  }
  const reportPath = positionals[1];
  if (reportPath === undefined) {
    console.error('usage: calibrate sweep <report.json> [decision] [--thresholds 0.6,0.7]');
    process.exit(2);
  }
  const report = (await Bun.file(reportPath).json()) as CalibrationReport;
  const thresholds: readonly number[] = parsedThresholds ?? DEFAULT_SWEEP;
  const name = positionals[2];
  if (name !== undefined && !report.decisions.some((d) => d.name === name)) {
    // A name the report does not hold is a usage error, never an empty sweep that passes.
    console.error(
      `calibrate sweep: ${name} is not in ${reportPath}. Decisions in it: ${report.decisions.map((d) => d.name).join(', ') || 'none'}`,
    );
    process.exit(2);
  }
  for (const decision of report.decisions.filter((d) => name === undefined || d.name === name)) {
    console.log(formatSweep(decision.name, sweep(decision.checks, thresholds)));
  }
  process.exit(0);
}

if (parsedThresholds !== undefined) {
  console.error('Invalid option: --thresholds is only valid with the "sweep" subcommand.');
  console.error(USAGE_TEXT);
  process.exit(2);
}

if (positionals.length > 0) {
  console.error(`Unknown positional argument(s): ${positionals.join(' ')}`);
  console.error(USAGE_TEXT);
  process.exit(2);
}

const dryRun = bools.has('--dry-run');
const save = bools.has('--save');
const gateOnly = bools.has('--gate') || !bools.has('--all');

const endpoint = (flags.get('--endpoint') ?? process.env['TYPESAFE_BASE_URL'] ?? HOSTED_BASE_URL).trim();
const model = (flags.get('--model') ?? process.env['TYPESAFE_DEFAULT_MODEL'] ?? DEFAULT_MODEL).trim();
const adapterRaw = flags.get('--adapter');
if (adapterRaw !== undefined && !VALID_ADAPTERS.has(adapterRaw)) {
  console.error(
    `Invalid --adapter value "${adapterRaw}". Expected one of: ${[...VALID_ADAPTERS].join(', ')}.`,
  );
  process.exit(1);
}
const adapter = adapterRaw !== undefined ? (adapterRaw as JudgmentAdapterKind) : undefined;
const dataDir = (flags.get('--data-dir') ?? join(homedir(), '.goodvibes', 'next')).trim();
const onlyRaw = flags.get('--only');
const only = onlyRaw !== undefined
  ? onlyRaw.split(',').map((s) => s.trim()).filter(Boolean)
  : undefined;
if (only !== undefined && only.length === 0) {
  console.error('Invalid --only value: expected one or more comma-separated decision names.');
  process.exit(1);
}
const logPath = flags.get('--log');
const outPath = flags.get('--out');
const apiKey = process.env['GOODVIBES_DECISION_API_KEY']?.trim() || process.env['TYPESAFE_API_KEY']?.trim() || '';

const allDecisions = gateOnly ? gateRegistry.list() : platformDecisionRegistry.list();
const decisions = only !== undefined
  ? allDecisions.filter((d) => only.includes(d.name))
  : allDecisions;

if (only !== undefined) {
  const known = new Set(allDecisions.map((d) => d.name));
  const unknown = only.filter((n) => !known.has(n));
  if (unknown.length > 0) {
    console.error(`Unknown decision name(s) in --only: ${unknown.join(', ')}. Available: ${[...known].join(', ')}`);
    process.exit(1);
  }
  if (save) {
    console.error(
      'Cannot combine --save with --only: saving a partial subset would overwrite the full calibration record for this (endpoint, model). Omit --only to save a complete calibration, or omit --save to inspect a subset.',
    );
    process.exit(1);
  }
}

if (dryRun) {
  console.log(
    JSON.stringify(
      {
        mode: gateOnly ? 'gate' : 'all',
        endpoint,
        model,
        adapter: adapter ?? 'auto',
        save,
        dataDir,
        ...(only !== undefined ? { only } : {}),
        ...(logPath !== undefined ? { logPath } : {}),
        ...(outPath !== undefined ? { outPath } : {}),
        decisionCount: decisions.length,
        decisions: decisions.map((d) => ({ name: d.name, version: d.version, accuracyFloor: d.accuracyFloor })),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const normalizedEndpoint = endpoint.replace(/\/+$/, '').toLowerCase();
const normalizedHosted = HOSTED_BASE_URL.replace(/\/+$/, '').toLowerCase();
if (normalizedEndpoint === normalizedHosted && !apiKey) {
  console.error('Set GOODVIBES_DECISION_API_KEY or TYPESAFE_API_KEY, or pass --endpoint for a local System One / OpenAI-logprobs server, or pass --dry-run.');
  process.exit(1);
}

const controller = new AbortController();
const onSignal = (): void => {
  controller.abort();
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

let decisionLog: SqliteDecisionLog | undefined;
try {
  const endpointMeta = { kind: endpointKind(endpoint), baseURL: endpoint };
  const rawPort = createSystemOnePort({
    signal: controller.signal,
    endpoint: {
      ...endpointMeta,
      apiKey,
      authentication: apiKey ? 'bearer' : 'none',
      ...(adapter !== undefined ? { adapter } : {}),
    },
    model,
    timeoutMs: 30_000,
    retry: {},
  });

  if (logPath !== undefined) {
    mkdirSync(dirname(logPath), { recursive: true });
    decisionLog = new SqliteDecisionLog(logPath);
  }

  const port = decisionLog ? withDecisionLog(rawPort, decisionLog) : rawPort;
  const report = await calibrate(port, allDecisions, {
    endpoint: endpointMeta,
    signal: controller.signal,
    ...(decisionLog ? { log: decisionLog } : {}),
    ...(only !== undefined ? { only } : {}),
  });
  const rec = {
    ...calibrationRecord(report, model),
    endpoint,
    source: gateOnly ? 'gate' : 'all',
  };
  if (outPath !== undefined) {
    mkdirSync(dirname(outPath), { recursive: true });
    await Bun.write(outPath, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(formatReport(report));
  console.log('\nCalibration record JSON:\n', JSON.stringify(rec, null, 2));
  if (outPath !== undefined) {
    console.log(`\nWrote calibration report to ${outPath}`);
  }
  if (logPath !== undefined) {
    console.log(`Recorded decisions in ${logPath}`);
  }
  if (save) {
    const savedPath = saveLocalCalibrationRecord(dataDir, rec);
    console.log(`\nSaved calibration record to ${savedPath}`);
  }
  if (!report.passed) {
    process.exitCode = 1;
  }
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  decisionLog?.close();
}
