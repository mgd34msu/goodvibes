import { BUILTIN_PROVIDERS } from '@goodvibes/driver-native';
import {
  computeStatisticalDrift,
  createSystemOnePort,
  DEFAULT_MODEL,
  endpointKind,
  HOSTED_BASE_URL,
  JudgmentError,
  truthOf,
  withDecisionLog,
  type AnswerWatches,
  type JudgmentAdapterKind,
  type JudgmentConfig,
  type JudgmentFallback,
  type JudgmentPort,
  type SqliteDecisionLog,
} from '@goodvibes/judgment';
import type { EventSink } from '@goodvibes/kernel';
import {
  applyCalibratedRecordsToStakesPorts,
  createJudgmentPolicyEvaluator,
  loadAllActiveCalibrationRecords,
  type GateCalibrationRecord,
  type StakesTieredPorts,
} from '@goodvibes/policy';
import { assertSafeServiceBaseUrl } from '@goodvibes/sandbox';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';
import type { DaemonLiveServices, DecisionDriftSummary } from './daemon-context.ts';
import { DecisionModel, storedFallbacks, type KeyPlace } from './decision-model.ts';

export interface DaemonJudgmentDeps {
  readonly dataDir: string;
  readonly sink: EventSink;
  readonly secrets: EncryptedSecretsStore;
  readonly decisionLog: SqliteDecisionLog;
  readonly live: DaemonLiveServices;
  readonly secretValuesProvider: () => readonly string[];
  readonly getCalibrationRecords?: (() => readonly GateCalibrationRecord[]) | undefined;
  readonly onCalibrationApplied?: ((records: readonly GateCalibrationRecord[], endpoint: string | undefined) => void) | undefined;
  /** When the longest running reply began, by `performance.now()`; undefined while none runs. */
  readonly runningSince: () => number | undefined;
  /** Told when the decision model stops answering and when it answers again. */
  readonly onAnswering: (answers: boolean) => void;
}

export interface DaemonJudgmentTools {
  readonly buildJevEvaluator: () => ReturnType<typeof createJudgmentPolicyEvaluator> | undefined;
  readonly buildJevEvaluatorAsync: () => Promise<ReturnType<typeof createJudgmentPolicyEvaluator> | undefined>;
  readonly computeDecisionDrift: (limit?: number) => DecisionDriftSummary;
}

const parseAdapterKind = (val: unknown): JudgmentAdapterKind | undefined =>
  val === 'system-one' || val === 'cloudflare-workers-ai' || val === 'laya' || val === 'openai-logprobs'
    ? val
    : undefined;

const ALLOWED_PROVIDER_API_KEY_NAMES: ReadonlySet<string> = (() => {
  const set = new Set<string>([
    'GOODVIBES_DECISION_API_KEY',
    'TYPESAFE_API_KEY',
    'AZURE_OPENAI_API_KEY',
    'HF_TOKEN',
  ]);
  for (const spec of BUILTIN_PROVIDERS) {
    if (spec.apiKeyEnv) set.add(spec.apiKeyEnv);
    if (spec.altApiKeyEnv) set.add(spec.altApiKeyEnv);
  }
  return set;
})();

const SAFE_SECRET_KEY_SYNTAX_RE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Strict allowlist for secret key names referenced by `decision.fallbacks[].secretKey` or
 * `decision.secretKey`. Permits ONLY decision/judgment-scoped keys and built-in LLM provider
 * API key names, strictly blocking non-LLM/vault-private keys (`payments.*`,
 * `OP_SERVICE_ACCOUNT_TOKEN`, `peer.*`, `cloudflare.*`, `email.*`, `cluster.*`, raw URI refs).
 */
export function isAllowedDecisionSecretKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  if (!trimmed || !SAFE_SECRET_KEY_SYNTAX_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (lower === '__proto__' || lower === 'constructor' || lower === 'prototype') return false;
  if (lower.startsWith('decision.')) return true;
  if (trimmed.startsWith('DECISION_') || trimmed.startsWith('JUDGMENT_') || trimmed.startsWith('GOODVIBES_DECISION_')) {
    return true;
  }
  return ALLOWED_PROVIDER_API_KEY_NAMES.has(trimmed);
}

/**
 * Strict allowlist for `embeddings.secretKey`: permits `embeddings.*` / `EMBEDDINGS_*` plus
 * decision/LLM provider API keys, rejecting all unrelated vault-private secrets.
 */
export function isAllowedEmbeddingsSecretKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  if (!trimmed || !SAFE_SECRET_KEY_SYNTAX_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (lower === '__proto__' || lower === 'constructor' || lower === 'prototype') return false;
  if (lower.startsWith('embeddings.') || trimmed.startsWith('EMBEDDINGS_')) return true;
  return isAllowedDecisionSecretKey(trimmed);
}

/** Where a name leads to: a variable counts before what is stored. */
const placeOf = (name: string): KeyPlace => ({ name, isVariable: Boolean(process.env[name]?.trim()) });

export function createDaemonJudgmentTools(deps: DaemonJudgmentDeps): DaemonJudgmentTools {
  const { dataDir, sink, secrets, decisionLog, live, secretValuesProvider } = deps;
  const decisionModel = new DecisionModel(sink, secrets);
  let reloadGeneration = 0;
  let reloadChain: Promise<void> = Promise.resolve();
  let lastBuiltEvaluator: ReturnType<typeof createJudgmentPolicyEvaluator> | undefined;
  // A changed setting or key builds the ports again; that a model does not answer stays known.
  const watches: AnswerWatches = new Map();
  const lowStakesWatches: AnswerWatches = new Map();

  const commitJudgmentState = (
    nextPort: JudgmentPort | undefined,
    nextTarget: DaemonLiveServices['currentDecisionTarget'],
    records: readonly GateCalibrationRecord[],
    endpoint: string | undefined,
  ): void => {
    live.currentJudgmentPort = nextPort;
    live.currentDecisionTarget = nextTarget;
    if (nextPort === undefined) {
      watches.clear();
      deps.onAnswering(true);
    }
    deps.onCalibrationApplied?.(records, endpoint);
  };

  /** The key for each address that is asked; those of the fallbacks also by the name their entry gives. */
  const keyPlaces = (): readonly KeyPlace[] => {
    const { main, usual, fallbacks, lowStakes } = decisionModel.settings();
    return [{ ...main, address: main.address || usual.address }, ...fallbacks, ...(lowStakes ? [lowStakes] : [])]
      .flatMap(({ address, keyName }) => {
        if (keyName !== undefined) return isAllowedDecisionSecretKey(keyName) ? [placeOf(keyName)] : [];
        return decisionModel.keyFor(address) ?? [];
      });
  };

  const buildJevEvaluatorWithKeys = (
    resolve: (place: KeyPlace) => string | undefined,
  ): ReturnType<typeof createJudgmentPolicyEvaluator> | undefined => {
    const activeCalibrationRecords = deps.getCalibrationRecords
      ? deps.getCalibrationRecords()
      : loadAllActiveCalibrationRecords(dataDir);
    const keyFor = (address: string): string => {
      const place = decisionModel.keyFor(address);
      return (place && resolve(place)?.trim()) ?? '';
    };
    const { main, usual } = decisionModel.settings();
    if (sink.getSetting<string>('decision.policy', 'hybrid') === 'no-decision-model') {
      commitJudgmentState(undefined, undefined, activeCalibrationRecords, undefined);
      return undefined;
    }

    try {
      const safeBaseUrl = assertSafeServiceBaseUrl(main.address || usual.address, 'decision.baseUrl');
      const kind = endpointKind(safeBaseUrl);
      const apiKey = keyFor(safeBaseUrl);
      // Hosted default endpoint requires an API key; self-hosted/local endpoints may run keyless (`authentication: 'none'`)
      if (!apiKey && safeBaseUrl === HOSTED_BASE_URL) {
        commitJudgmentState(undefined, undefined, activeCalibrationRecords, main.address ? safeBaseUrl : undefined);
        return undefined;
      }
      const model = main.model || usual.model;
      const adapter = parseAdapterKind(sink.getSetting<unknown>('decision.adapter', null));

      const fallbacks: JudgmentFallback[] = [];
      for (const rec of storedFallbacks(sink)) {
        const fbModel = typeof rec['model'] === 'string' && rec['model'].trim() ? rec['model'].trim() : DEFAULT_MODEL;
        const fbAdapter = parseAdapterKind(rec['adapter']);
        try {
          const fbUrl = assertSafeServiceBaseUrl(String(rec['baseUrl']), 'decision.fallbacks[].baseUrl');
          const fbKeyName = typeof rec['secretKey'] === 'string' && rec['secretKey'].trim() ? rec['secretKey'].trim() : undefined;
          if (fbKeyName !== undefined && !isAllowedDecisionSecretKey(fbKeyName)) {
            // Fail closed: never resolve non-allowlisted vault secrets or env vars for judgment fallbacks
            continue;
          }
          const fbApiKey = fbKeyName === undefined ? keyFor(fbUrl) : resolve(placeOf(fbKeyName))?.trim() ?? '';
          const fbAuth: 'bearer' | 'none' = rec['authentication'] === 'none' || !fbApiKey ? 'none' : 'bearer';
          if (fbUrl === HOSTED_BASE_URL && !fbApiKey) continue;
          fallbacks.push({
            endpoint: {
              kind: endpointKind(fbUrl),
              baseURL: fbUrl,
              apiKey: fbApiKey,
              authentication: fbAuth,
              ...(fbAdapter !== undefined ? { adapter: fbAdapter } : {}),
            },
            model: fbModel,
          });
        } catch {
          // Skip invalid fallback entry without poisoning primary target
        }
      }

      const savedTimeout = sink.getSetting<unknown>('decision.timeoutMs', 30_000);
      const timeoutMs = typeof savedTimeout === 'number' && Number.isFinite(savedTimeout)
        ? Math.max(2_000, Math.min(120_000, Math.floor(savedTimeout)))
        : 30_000;
      const cfg: JudgmentConfig = {
        endpoint: {
          kind,
          baseURL: safeBaseUrl,
          apiKey,
          authentication: apiKey ? 'bearer' : 'none',
          ...(adapter !== undefined ? { adapter } : {}),
        },
        model,
        timeoutMs,
        retry: {},
        ...(fallbacks.length > 0 ? { fallbacks } : {}),
        runningSince: deps.runningSince,
        onAnswering: deps.onAnswering,
        watches,
      };
      const rawHighPort = withDecisionLog(createSystemOnePort(cfg), decisionLog);
      const highPort = activeCalibrationRecords.length > 0
        ? applyCalibratedRecordsToStakesPorts(rawHighPort, activeCalibrationRecords, { endpoint: safeBaseUrl })
        : rawHighPort;
      const nextTarget: DaemonLiveServices['currentDecisionTarget'] = {
        endpoint: safeBaseUrl,
        model,
        adapter: adapter ?? 'auto',
      };

      // Optional low-stakes local target for stakes-tiered routing (calibrated independently per target endpoint/model!)
      let portOrTiers: JudgmentPort | StakesTieredPorts = highPort;
      let resolvedLowUrl: string | undefined;
      const lowUrlRaw = sink.getSetting<unknown>('decision.lowStakesBaseUrl', null);
      if (typeof lowUrlRaw === 'string' && lowUrlRaw.trim()) {
        try {
          const safeLowUrl = assertSafeServiceBaseUrl(lowUrlRaw.trim(), 'decision.lowStakesBaseUrl');
          const lowKey = keyFor(safeLowUrl);
          // Match `decision.baseUrl` and `decision.fallbacks`: never wire an unauthenticated hosted low-stakes port
          if (safeLowUrl !== HOSTED_BASE_URL || Boolean(lowKey)) {
            const lowModelRaw = sink.getSetting<unknown>('decision.lowStakesModel', null);
            const lowModel = typeof lowModelRaw === 'string' && lowModelRaw.trim() ? lowModelRaw.trim() : model;
            const lowAdapter = parseAdapterKind(sink.getSetting<unknown>('decision.lowStakesAdapter', null));
            const lowPort = withDecisionLog(
              createSystemOnePort({
                endpoint: {
                  kind: endpointKind(safeLowUrl),
                  baseURL: safeLowUrl,
                  apiKey: lowKey,
                  authentication: lowKey ? 'bearer' : 'none',
                  ...(lowAdapter !== undefined ? { adapter: lowAdapter } : {}),
                },
                model: lowModel,
                timeoutMs,
                retry: {},
                runningSince: deps.runningSince,
                watches: lowStakesWatches,
              }),
              decisionLog,
            );
            resolvedLowUrl = safeLowUrl;
            portOrTiers = activeCalibrationRecords.length > 0
              ? applyCalibratedRecordsToStakesPorts(
                  { low: lowPort, high: rawHighPort },
                  activeCalibrationRecords,
                  { endpoint: safeBaseUrl, lowEndpoint: safeLowUrl },
                )
              : { low: lowPort, high: rawHighPort };
          }
        } catch {
          // Invalid low-stakes override; fall back cleanly to primary high-stakes port
        }
      }

      // Build evaluator BEFORE mutating `live.currentJudgmentPort`/`currentDecisionTarget` so a
      // constructor failure never leaves live state desynchronized.
      const evaluator = createJudgmentPolicyEvaluator(portOrTiers, {
        timeoutMs,
        secretValuesProvider,
        dataDir,
        endpoint: safeBaseUrl,
        ...(resolvedLowUrl !== undefined ? { lowEndpoint: resolvedLowUrl } : {}),
        calibrationRecord: null,
      });
      commitJudgmentState(highPort, nextTarget, activeCalibrationRecords, safeBaseUrl);
      return evaluator;
    } catch {
      // A model is set but its settings can't be used: every question to it fails, which is shown.
      commitJudgmentState(undefined, undefined, activeCalibrationRecords, undefined);
      return {
        evaluate: () => Promise.reject(
          new JudgmentError('invalid-request', 'The decision model settings cannot be used.', { reason: 'target-configuration' }),
        ),
      };
    }
  };

  // Wire System One / Jev decision model evaluator automatically when configured (supporting hosted keys,
  // keyless local/self-hosted System One & OpenAI-logprobs endpoints, stakes-tiered low/high targets,
  // ordered fallbacks, SQLite decision logging, and live secret/setting reload).
  const buildJevEvaluator = (): ReturnType<typeof createJudgmentPolicyEvaluator> | undefined => {
    reloadGeneration += 1;
    decisionModel.adoptKeys();
    const built = buildJevEvaluatorWithKeys(({ name, isVariable }) => secrets.resolveRef(name, isVariable ? process.env : {}));
    lastBuiltEvaluator = built;
    return built;
  };

  const buildJevEvaluatorAsync = (): Promise<ReturnType<typeof createJudgmentPolicyEvaluator> | undefined> => {
    const run = reloadChain.then(async () => {
      const gen = ++reloadGeneration;
      decisionModel.adoptKeys();
      const keys = new Map<string, string | undefined>();
      const idOf = ({ name, isVariable }: KeyPlace): string => `${isVariable ? 'variable' : 'stored'} ${name}`;
      for (const place of keyPlaces()) {
        if (keys.has(idOf(place))) continue;
        keys.set(idOf(place), await secrets.resolveRefAsync(place.name, place.isVariable ? process.env : {}).catch(() => undefined));
      }
      if (gen !== reloadGeneration) {
        return lastBuiltEvaluator;
      }
      const built = buildJevEvaluatorWithKeys((place) => keys.get(idOf(place)) ?? secrets.resolveRef(place.name, place.isVariable ? process.env : {}));
      lastBuiltEvaluator = built;
      return built;
    });
    reloadChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const computeDecisionDrift = (limit = 100): DecisionDriftSummary => {
    try {
      const entries = decisionLog.query({ limit });
      let answered = 0;
      let failed = 0;
      let ownerApproved = 0;
      let ownerDenied = 0;
      let ownerLabeled = 0;
      let ownerOverrides = 0;
      for (const entry of entries) {
        if (entry.status !== 'answered') {
          failed += 1;
          continue;
        }
        answered += 1;
        const actions = entry.notes
          .filter((n): n is Extract<typeof n, { kind: 'action' }> => n.kind === 'action')
          .map((n) => n.action);
        const lastOwner = [...actions].reverse().find((a) => a === 'owner:approved' || a === 'owner:denied');
        const firstGate = actions.find((a) => a !== 'owner:approved' && a !== 'owner:denied');
        if (lastOwner === 'owner:approved') ownerApproved += 1;
        else if (lastOwner === 'owner:denied') ownerDenied += 1;
        const isActionOverride = Boolean(
          lastOwner && (
            (lastOwner === 'owner:denied' && (firstGate === 'allow' || firstGate === 'autonomy:act'))
            || (lastOwner === 'owner:approved' && (firstGate === 'deny' || firstGate?.startsWith('deny:') || firstGate?.startsWith('autonomy:revise')))
          ),
        );
        const truth = truthOf(entry);
        const hasTruthChecks = Boolean(truth && truth.checks.length > 0);
        const isTruthDisagreement = Boolean(hasTruthChecks && truth!.checks.some((c) => !c.correct));
        if (lastOwner || hasTruthChecks) {
          ownerLabeled += 1;
          if (isActionOverride || isTruthDisagreement) {
            ownerOverrides += 1;
          }
        }
      }
      const statDrift = computeStatisticalDrift(entries);
      const operationalDrift =
        (entries.length >= 10 && failed / entries.length > 0.25)
        || (ownerLabeled >= 5 && ownerOverrides / ownerLabeled > 0.2);
      const driftTightened = operationalDrift || statDrift.drifted;
      return {
        total: entries.length,
        answered,
        failed,
        ownerApproved,
        ownerDenied,
        ownerOverrides,
        statisticalDrifted: statDrift.drifted,
        statisticalFindingsCount: statDrift.findings.length,
        driftTightened,
      };
    } catch {
      // A log that can't be read is reported as drift.
      return {
        total: 0,
        answered: 0,
        failed: 0,
        ownerApproved: 0,
        ownerDenied: 0,
        ownerOverrides: 0,
        statisticalDrifted: false,
        statisticalFindingsCount: 0,
        driftTightened: true,
      };
    }
  };

  return {
    buildJevEvaluator,
    buildJevEvaluatorAsync,
    computeDecisionDrift,
  };
}
