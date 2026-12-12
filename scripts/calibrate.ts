import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  calibrate,
  calibrationRecord,
  createSystemOnePort,
  DEFAULT_MODEL,
  endpointKind,
  formatReport,
  HOSTED_BASE_URL,
  type JudgmentAdapterKind,
} from '../packages/judgment/src/index.ts';
import { gateRegistry, platformDecisionRegistry } from '../packages/policy/src/batteries/registry.ts';
import { saveLocalCalibrationRecord } from '../packages/policy/src/calibration.ts';
// Register all platform domain batteries so `--all` discovers every real System One battery
import '../packages/tools-core/src/batteries.ts';
import '../packages/driver-native/src/routing-batteries.ts';
import '../modules/mod-payments/src/batteries.ts';
import '../modules/mod-memory/src/batteries.ts';
import '../modules/mod-knowledge/src/batteries.ts';
import '../modules/mod-contracts/src/batteries.ts';
import '../modules/mod-browser/src/batteries.ts';

/**
 * System One / Jev Decision Battery Calibration CLI (`bun scripts/calibrate.ts`).
 *
 * Works identically for hosted Jev, Cloudflare Clef, Laya, AND local OpenAI-compatible
 * logprobs servers (llama.cpp `llama-server`, vLLM, Ollama, LM Studio, SGLang).
 *
 * Usage:
 *   bun scripts/calibrate.ts --dry-run [--gate|--all]
 *   bun scripts/calibrate.ts --gate [--endpoint https://...] [--model jev-latest] [--save]
 *   bun scripts/calibrate.ts --all  --adapter openai-logprobs --endpoint http://127.0.0.1:8080 --model qwen2.5-7b-instruct --save
 */

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const save = args.includes('--save');
const gateOnly = args.includes('--gate') || !args.includes('--all');

function flagValue(name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

const endpoint = (flagValue('--endpoint') ?? process.env['TYPESAFE_BASE_URL'] ?? HOSTED_BASE_URL).trim();
const model = (flagValue('--model') ?? process.env['TYPESAFE_DEFAULT_MODEL'] ?? DEFAULT_MODEL).trim();
const adapterRaw = flagValue('--adapter')?.trim();
const adapter = (adapterRaw === 'system-one' || adapterRaw === 'cloudflare-workers-ai' || adapterRaw === 'laya' || adapterRaw === 'openai-logprobs')
  ? (adapterRaw as JudgmentAdapterKind)
  : undefined;
const dataDir = (flagValue('--data-dir') ?? join(homedir(), '.goodvibes', 'next')).trim();
const apiKey = (process.env['GOODVIBES_DECISION_API_KEY'] ?? process.env['TYPESAFE_API_KEY'] ?? '').trim();

const decisions = gateOnly ? gateRegistry.list() : platformDecisionRegistry.list();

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
        decisionCount: decisions.length,
        decisions: decisions.map((d) => ({ name: d.name, version: d.version, accuracyFloor: d.accuracyFloor })),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

if (endpoint === HOSTED_BASE_URL && !apiKey) {
  console.error('Set GOODVIBES_DECISION_API_KEY or TYPESAFE_API_KEY, or pass --endpoint for a local System One / OpenAI-logprobs server, or pass --dry-run.');
  process.exit(1);
}

const controller = new AbortController();
const endpointMeta = { kind: endpointKind(endpoint), baseURL: endpoint };
const port = createSystemOnePort({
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

const report = await calibrate(port, decisions, { endpoint: endpointMeta, signal: controller.signal });
const rec = {
  ...calibrationRecord(report, model),
  endpoint,
  source: gateOnly ? 'gate' : 'all',
};
console.log(formatReport(report));
console.log('\nCalibration record JSON:\n', JSON.stringify(rec, null, 2));
if (save) {
  const savedPath = saveLocalCalibrationRecord(dataDir, rec);
  console.log(`\nSaved calibration record to ${savedPath}`);
}
if (!report.passed) {
  process.exit(1);
}
