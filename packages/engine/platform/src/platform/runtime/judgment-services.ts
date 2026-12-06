import { revealOrNull, type Secret } from '../security/secret.js';
import { composeJudgmentVolumeMonitor, type JudgmentVolumeMonitorHandle } from './judgment-volume-monitor.js';
import { activateClassicFallback, configureDecisionModelPolicy, noteDecisionModelAnswered, noteDecisionModelFailure, resetDecisionModelEpisode } from './decision-policy.js';
import { assertDecisionModelsEnabled, errorsJudgmentRegistry } from '@goodvibes/engine/errors';
import { bindJudgmentPortAuthority, installJudgmentPort, restoreJudgmentPort, retireJudgmentPort } from '@goodvibes/engine/errors';
import { createJudgmentSourceLifetime } from './judgment-source-lifetime.js';
import { claimJudgmentRuntimeScope } from './judgment-runtime-scope.js';
import {
  CALIBRATION_SITE,
  createSystemOnePort,
  assertSynchronousJudgmentGuard,
  computeStatisticalDrift,
  endpointKind,
  JudgmentError,
  captureJudgmentBackendSettings,
  describeDecisionModelFailure,
  withDecisionLog,
  type JudgmentConfig,
  type JudgmentPort,
  type JudgmentRequest,
  type JudgmentResult,
  type Questions,
  type SqliteDecisionLog,
  type StatisticalDriftFinding,
  type StatisticalDriftOptions,
  type StatisticalDriftReport,
} from '@goodvibes/judgment';
import type { JudgmentKeySource } from '../config/schema-types-judgment.js';
import type { SecretsManager } from '../config/secrets.js';
import type { ConfigManager } from '../config/manager.js';
import { localOwnerActor } from '@goodvibes/engine/daemon-api/http-policy';
import { captureJudgmentFallbackSettings } from '../config/judgment-fallback-settings.js';
import { decisionModelSet, decisionModelSettings, registerStoredDecisionKeyProbe } from '../config/decision-model-set.js';
import { requestedDecisionEndpoint, requestedDecisionModel } from '../config/decision-model-request.js';
import { describeDecisionLogCarriedForward, openStateDecisionLogWithNotice, scheduleDecisionLogRetention } from '../state/decision-log.js';
import { noteCarriedForwardChange } from '../state/carried-forward.js';
import { logger } from '../utils/logger.js';
import { maskJudgmentStateCredentials } from '../gate/judgment-input.js';
import { withWebuiAnswerBoundary, type WebuiAnswerBoundaryOptions } from '../judgment-browser/batteries/webui-answers.js';
import { decisionModelReadinessCheck } from './batteries/decision-model-readiness.js';
import type { DisposalRegistry } from './disposal.js';
import { registry as automationJudgmentRegistry } from '../automation/judgment-registry.js';
import { registry as checkinJudgmentRegistry } from '../checkin/judgment-registry.js';
import { registry as configJudgmentRegistry } from '../config/judgment-registry.js';
import { registry as contractJudgmentRegistry } from '../contract/judgment-registry.js';
import { registry as coreJudgmentRegistry } from '../core/judgment-registry.js';
import { registry as daemonJudgmentRegistry } from '../daemon/judgment-registry.js';
import { registry as gateJudgmentRegistry } from '../gate/judgment-registry.js';
import { registry as googleJudgmentRegistry } from '../google/judgment-registry.js';
import { registry as hooksJudgmentRegistry } from '../hooks/judgment-registry.js';
import { registry as browserJudgmentRegistry } from '../judgment-browser/batteries/judgment-registry.js';
import { registry as knowledgeActivationJudgmentRegistry } from '../knowledge/activation/judgment-registry.js';
import { registry as knowledgeAliasesJudgmentRegistry } from '../knowledge/aliases/judgment-registry.js';
import { registry as knowledgeExtractionJudgmentRegistry } from '../knowledge/extraction/judgment-registry.js';
import { registry as knowledgeHomeAutoLinkJudgmentRegistry } from '../knowledge/home-graph/auto-link/judgment-registry.js';
import { registry as knowledgeHomeQualityJudgmentRegistry } from '../knowledge/home-graph/quality/judgment-registry.js';
import { registry as knowledgeHomeTriageJudgmentRegistry } from '../knowledge/home-graph/triage/judgment-registry.js';
import { registry as knowledgeJudgmentRegistry } from '../knowledge/judgment-registry.js';
import { registry as knowledgeSemanticExcerptsJudgmentRegistry } from '../knowledge/semantic/answer-excerpts/judgment-registry.js';
import { registry as knowledgeSemanticGapPlanJudgmentRegistry } from '../knowledge/semantic/answer-gap-plan/judgment-registry.js';
import { registry as knowledgeSemanticAlignmentJudgmentRegistry } from '../knowledge/semantic/answer-object-alignment/judgment-registry.js';
import { registry as knowledgeSemanticAnswerVerifyJudgmentRegistry } from '../knowledge/semantic/answer-verification/judgment-registry.js';
import { registry as knowledgeSemanticEvidenceRankJudgmentRegistry } from '../knowledge/semantic/evidence-ranking/judgment-registry.js';
import { registry as knowledgeSemanticExtractValueJudgmentRegistry } from '../knowledge/semantic/extraction-value/judgment-registry.js';
import { registry as knowledgeSemanticRankingJudgmentRegistry } from '../knowledge/semantic/ranking/judgment-registry.js';
import { registry as knowledgeSemanticRepairProfileJudgmentRegistry } from '../knowledge/semantic/repair-profile/judgment-registry.js';
import { registry as knowledgeSemanticRepairAuthorityJudgmentRegistry } from '../knowledge/semantic/repair-source-authority/judgment-registry.js';
import { registry as knowledgeSemanticRepairSubjectJudgmentRegistry } from '../knowledge/semantic/repair-subject-selection/judgment-registry.js';
import { registry as knowledgeSemanticRepairUsefulJudgmentRegistry } from '../knowledge/semantic/repair-usefulness/judgment-registry.js';
import { registry as knowledgeSemanticVerifyJudgmentRegistry } from '../knowledge/semantic/verification/judgment-registry.js';
import { registry as knowledgeSemanticWebGapJudgmentRegistry } from '../knowledge/semantic/web-gap-repair/judgment-registry.js';
import { registry as knowledgeUriCanonJudgmentRegistry } from '../knowledge/uri-canonicalization/judgment-registry.js';
import { registry as multimodalJudgmentRegistry } from '../multimodal/judgment-registry.js';
import { registry as occasionsJudgmentRegistry } from '../occasions/judgment-registry.js';
import { registry as ownerProfileJudgmentRegistry } from '../owner-profile/judgment-registry.js';
import { registry as paymentsJudgmentRegistry } from '../payments/judgment-registry.js';
import { registry as routingJudgmentRegistry } from '../routing/judgment-registry.js';
import { registry as taskRoutesJudgmentRegistry } from '../routing/task-routes/judgment-registry.js';
import { registry as runtimeJudgmentRegistry } from './judgment-registry.js';
import { registry as securityJudgmentRegistry } from '../security/judgment-registry.js';
import { registry as utilsJudgmentRegistry } from '../utils/batteries/judgment-registry.js';
import { registry as workspaceJudgmentRegistry } from '../workspace/judgment-registry.js';

const PLATFORM_JUDGMENT_REGISTRIES = [
  automationJudgmentRegistry,
  checkinJudgmentRegistry,
  configJudgmentRegistry,
  contractJudgmentRegistry,
  coreJudgmentRegistry,
  daemonJudgmentRegistry,
  errorsJudgmentRegistry,
  gateJudgmentRegistry,
  googleJudgmentRegistry,
  hooksJudgmentRegistry,
  browserJudgmentRegistry,
  knowledgeActivationJudgmentRegistry,
  knowledgeAliasesJudgmentRegistry,
  knowledgeExtractionJudgmentRegistry,
  knowledgeHomeAutoLinkJudgmentRegistry,
  knowledgeHomeQualityJudgmentRegistry,
  knowledgeHomeTriageJudgmentRegistry,
  knowledgeJudgmentRegistry,
  knowledgeSemanticExcerptsJudgmentRegistry,
  knowledgeSemanticGapPlanJudgmentRegistry,
  knowledgeSemanticAlignmentJudgmentRegistry,
  knowledgeSemanticAnswerVerifyJudgmentRegistry,
  knowledgeSemanticEvidenceRankJudgmentRegistry,
  knowledgeSemanticExtractValueJudgmentRegistry,
  knowledgeSemanticRankingJudgmentRegistry,
  knowledgeSemanticRepairProfileJudgmentRegistry,
  knowledgeSemanticRepairAuthorityJudgmentRegistry,
  knowledgeSemanticRepairSubjectJudgmentRegistry,
  knowledgeSemanticRepairUsefulJudgmentRegistry,
  knowledgeSemanticVerifyJudgmentRegistry,
  knowledgeSemanticWebGapJudgmentRegistry,
  knowledgeUriCanonJudgmentRegistry,
  multimodalJudgmentRegistry,
  occasionsJudgmentRegistry,
  ownerProfileJudgmentRegistry,
  paymentsJudgmentRegistry,
  routingJudgmentRegistry,
  taskRoutesJudgmentRegistry,
  runtimeJudgmentRegistry,
  securityJudgmentRegistry,
  utilsJudgmentRegistry,
  workspaceJudgmentRegistry,
] as const;

let cachedPlatformAccuracyFloors: ReadonlyMap<string, number> | undefined;

/**
 * Collect accuracy floors across every registered platform judgment battery
 * for online statistical drift monitoring.
 */
export function collectPlatformBatteryAccuracyFloors(): ReadonlyMap<string, number> {
  if (cachedPlatformAccuracyFloors === undefined) {
    const floors = new Map<string, number>();
    for (const reg of PLATFORM_JUDGMENT_REGISTRIES) {
      for (const decision of reg.list()) {
        floors.set(decision.name, decision.accuracyFloor);
      }
    }
    cachedPlatformAccuracyFloors = floors;
  }
  return cachedPlatformAccuracyFloors;
}

/** The secret-store and environment name of the judgment API key. */
export const JUDGMENT_KEY_NAME = 'TYPESAFE_API_KEY';

/** What the judgment settings are read from. */
export interface JudgmentSettingsSource {
  readonly config: {
    get(key: 'judgment.policy' | 'judgment.endpoint' | 'judgment.keySource' | 'judgment.keyName' | 'judgment.model' | 'judgment.backend' | 'judgment.timeoutMs' | 'judgment.fallbacks' | 'judgment.volumeMonitor' | 'judgment.noDecisionModel' | 'atRest.retentionMaxAgeDays'): unknown;
    subscribe?(key: 'judgment.volumeMonitor', listener: () => void): () => void;
    getConfigurationIncarnation?(): number;
    onDidChangeIncarnation?(listener: () => void): () => void;
  };
  readonly secrets: {
    get(key: string): Promise<Secret | null>;
    getCredentialMutationState?(): Readonly<{ generation: number; pending: boolean }>;
    onDidInvalidateCredentials?(listener: () => void): () => void;
    /** Local alias/scope observation; its value and revision stay private. */
    readonly resolveLocalCredentialSnapshot?: SecretsManager['resolveLocalCredentialSnapshot'];
  };
  /** The process environment; TYPESAFE_API_KEY, TYPESAFE_BASE_URL and TYPESAFE_DEFAULT_MODEL. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** The model a request names when it names none: judgment.model, then TYPESAFE_DEFAULT_MODEL, then jev-latest (the one resolver, config/decision-model-request.ts). */
function settingsModel(source: JudgmentSettingsSource): string {
  return requestedDecisionModel(source.config.get('judgment.model'), source.env);
}

/** A secret-store read is local; a store that has not answered by then is reported as such, not waited on for the model's timeout. */
const KEY_LOOKUP_BOUND_MS = 5_000;

/**
 * The stored key, or undefined when the store has no such key. A store that
 * times out or fails is a different state from a missing key: the reading fails
 * with `unavailable` naming the store, instead of going out with an empty key and
 * coming back as "unauthorized" after a second wait.
 */
async function storedKey(secrets: JudgmentSettingsSource['secrets'], name: string, timeoutMs: number, signal?: AbortSignal): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = () => {};
  const boundMs = Math.min(timeoutMs, KEY_LOOKUP_BOUND_MS);
  try {
    signal?.throwIfAborted();
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new JudgmentError('unavailable', `judgment credential resolution timed out: the secret store did not return ${name} within ${boundMs} ms. Check that the secret store is unlocked and readable, then retry.`)), boundMs);
      cancelled = () => reject(new JudgmentError('aborted', 'the judgment call was cancelled'));
      signal?.addEventListener('abort', cancelled, { once: true });
    });
    const value = revealOrNull(await Promise.race([secrets.get(name), expired]), 'dispatch')?.trim();
    return value === '' ? undefined : value;
  } catch (error) {
    if (signal?.aborted) throw new JudgmentError('aborted', 'the judgment call was cancelled');
    if (error instanceof JudgmentError) throw error;
    throw new JudgmentError('unavailable', `judgment credential resolution failed: the secret store could not read ${name} (${error instanceof Error ? error.message : String(error)}). Check that the secret store is unlocked and readable, then retry.`);
  }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', cancelled); }
}

async function settingsKey(secrets: JudgmentSettingsSource['secrets'], keySource: JudgmentKeySource, keyName: string, envKey: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<string | undefined> {
  if (keySource === 'none') return undefined;
  if (keySource === 'secret') return storedKey(secrets, keyName, timeoutMs, signal);
  if (envKey && envKey.trim() !== '') return envKey;
  // When running under a service manager (systemd/launchd) that does not inherit shell env vars,
  // allow a key stored in the daemon secret store to satisfy the default 'env' keySource too.
  try {
    return await storedKey(secrets, keyName, timeoutMs, signal);
  } catch {
    return envKey;
  }
}

/**
 * The judgment config the engine settings describe: judgmentConfigFromEnv
 * over the environment, with judgment.endpoint, the key from judgment.keySource
 * and judgment.model standing in for their environment variables when set.
 */
export async function judgmentConfigFromSettings(source: JudgmentSettingsSource, signal?: AbortSignal): Promise<JudgmentConfig> {
  // Capture the destination and its credential source together before a secret
  // lookup can yield or invoke borrowed code. Hot reload applies to the next
  // reading, never to only part of a reading already acquiring its key.
  signal?.throwIfAborted();
  const keyName = text(source.config.get('judgment.keyName')) || JUDGMENT_KEY_NAME;
  const env = { TYPESAFE_API_KEY: source.env[keyName] };
  // The one resolver of where a request goes and what it names (config/decision-model-request.ts).
  const baseURL = requestedDecisionEndpoint(source.config.get('judgment.endpoint'), source.env);
  const model = settingsModel(source);
  const backend = captureJudgmentBackendSettings(source.config.get('judgment.backend'));
  const timeoutMs = source.config.get('judgment.timeoutMs');
  const keySource = source.config.get('judgment.keySource') as JudgmentKeySource;
  let targets: ReturnType<typeof captureJudgmentFallbackSettings>;
  try { targets = captureJudgmentFallbackSettings(source.config.get('judgment.fallbacks')); }
  catch { throw new JudgmentError('invalid-request', 'Invalid judgment fallback settings'); }
  const environmentKeys = targets.map(target => target.keySource === 'env' ? source.env[target.keyName] : undefined);
  const keyTimeoutMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 30_000;
  env.TYPESAFE_API_KEY = await settingsKey(source.secrets, keySource, keyName, env.TYPESAFE_API_KEY, keyTimeoutMs, signal);
  signal?.throwIfAborted();
  const fallbacks: NonNullable<JudgmentConfig['fallbacks']>[number][] = [];
  for (const [index, target] of targets.entries()) {
    let key: string | null | undefined;
    try { key = await settingsKey(source.secrets, target.keySource, target.keyName, environmentKeys[index], keyTimeoutMs, signal); }
    catch (error) {
      signal?.throwIfAborted();
      // A fallback whose key cannot be read is left out of this reading rather than sent with no key.
      logger.warn('Judgment fallback left out: its key could not be read', { endpoint: target.endpoint, keyName: target.keyName, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    signal?.throwIfAborted();
    fallbacks.push({ endpoint: { kind: endpointKind(target.endpoint), baseURL: target.endpoint, apiKey: key?.trim() ?? '',
      ...(target.keySource === 'none' ? { authentication: 'none' as const } : {}), ...target.backend }, model: target.model });
  }
  return {
    endpoint: { kind: endpointKind(baseURL), baseURL, apiKey: env.TYPESAFE_API_KEY?.trim() ?? '',
      ...(keySource === 'none' ? { authentication: 'none' as const } : {}), ...backend },
    model, timeoutMs: typeof timeoutMs === 'number' ? timeoutMs : 30_000, retry: {},
    ...(targets.length > 0 ? { fallbacks } : {}),
  };
}

/** Whether two configs reach the same endpoint with the same key, model and timeout. */
const sameConfig = (a: JudgmentConfig, b: JudgmentConfig): boolean =>
  a.endpoint.baseURL === b.endpoint.baseURL && a.endpoint.apiKey === b.endpoint.apiKey && a.model === b.model && a.timeoutMs === b.timeoutMs
  && JSON.stringify(a.endpoint) === JSON.stringify(b.endpoint)
  && (a.fallbacks?.length ?? 0) === (b.fallbacks?.length ?? 0)
  && (a.fallbacks ?? []).every((target, index) => {
    const other = b.fallbacks?.[index];
    return other !== undefined && target.model === other.model && target.endpoint.baseURL === other.endpoint.baseURL
      && target.endpoint.apiKey === other.endpoint.apiKey && target.endpoint.kind === other.endpoint.kind
      && JSON.stringify(target.endpoint) === JSON.stringify(other.endpoint);
  });

/** A secret-store read cannot strand runtime cancellation or its decision log. */
async function activeSettings(source: JudgmentSettingsSource, signal?: AbortSignal): Promise<JudgmentConfig> {
  if (!signal) return judgmentConfigFromSettings(source);
  signal.throwIfAborted();
  let cancelled = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    cancelled = () => reject(new JudgmentError('aborted', 'the judgment call was cancelled'));
    signal.addEventListener('abort', cancelled, { once: true });
    if (signal.aborted) cancelled();
  });
  try { return await Promise.race([interrupted, judgmentConfigFromSettings(source, signal)]); }
  finally { signal.removeEventListener('abort', cancelled); }
}

/**
 * A port over the live settings. Each call reads the settings, so a changed
 * endpoint, key or model applies on the next judgment with no restart. Each
 * reading keeps the settings captured before its key lookup and throughout
 * the shared transport's retries; an edit never redirects an in-flight key or
 * payload to a new endpoint. The System One client is rebuilt only when the
 * config changes. A missing key fails the call (and the decision log records
 * the failure); Hybrid may then select Classic in the owning operation; Classic never opens the port.
 */
export function createSettingsJudgmentPort(source: JudgmentSettingsSource): JudgmentPort {
  let current: { config: JudgmentConfig; port: JudgmentPort } | undefined;
  // One integer for what decides the answers: it moves when the configuration
  // or the credential store changed since it was last read (two integer reads).
  let observed: readonly [number | undefined, number | undefined] = [undefined, undefined];
  let revision = 0;
  return {
    get model(): string {
      return settingsModel(source);
    },
    revision(): number {
      const configuration = source.config.getConfigurationIncarnation?.();
      const credentials = source.secrets.getCredentialMutationState?.().generation;
      if (configuration !== observed[0] || credentials !== observed[1]) { observed = [configuration, credentials]; revision++; }
      return revision;
    },
    health: () => current?.port.health?.() ?? [],
    async ask(request) {
      assertDecisionModelsEnabled('configured decision transport');
      const signal = request.signal;
      if (!signal) throw new JudgmentError('invalid-request', 'settings judgment calls require an owning AbortSignal');
      let config: JudgmentConfig;
      // A secret store that did not answer is `unavailable` like an exhausted transport: Hybrid may fall back to Classic.
      try { config = await activeSettings(source, signal); }
      catch (error) {
        const failure = describeDecisionModelFailure(settingsModel(source), error);
        if (failure !== undefined) noteDecisionModelFailure(failure);
        activateClassicFallback(error);
        throw error;
      }
      // Key acquisition may finish after runtime shutdown or caller cancellation.
      // Never create another transport or send a late request in that case.
      signal.throwIfAborted();
      if (current === undefined || !sameConfig(current.config, config)) current = { config, port: createSystemOnePort(config) };
      const beforeAttempt = request.beforeAttempt;
      try {
        const result = await current.port.ask({ ...request, signal, beforeAttempt() {
          signal.throwIfAborted(); assertDecisionModelsEnabled('configured decision transport');
          assertSynchronousJudgmentGuard(beforeAttempt);
          signal.throwIfAborted(); assertDecisionModelsEnabled('configured decision transport');
        } });
        // Ends a failure episode with one notice; nothing is read or written while the model answers.
        noteDecisionModelAnswered(result.requestedModel);
        return result;
      }
      catch (error) {
        // Tell the owner once per failure episode, naming the model, what failed and the next step.
        const failure = describeDecisionModelFailure(request.model ?? config.model, error);
        if (failure !== undefined) noteDecisionModelFailure(failure);
        // The transport has exhausted its configured chain before reporting
        // unavailable. Preserve that fact even if an optional feature later
        // translates the error into its own held/unavailable result.
        activateClassicFallback(error);
        throw error;
      }
    },
  };
}

/**
 * Whether a decision model can be asked now, and when not, the one thing missing.
 * `missing` says which: `policy` (judgment.policy is No Decision Model), `key`
 * (the key the settings name is not there: `keySource`/`keyName` say where it
 * was looked for), `store` (the secret store could not be read), or `rejected`
 * (only with a check: the decision model answered the one request with an error).
 * `sentence` is the line a person reads.
 */
export type DecisionModelReadiness =
  | { readonly usable: true; readonly endpoint: string; readonly model: string; readonly checked: boolean }
  | {
    readonly usable: false; readonly endpoint: string; readonly model: string;
    readonly missing: 'policy' | 'key' | 'store' | 'rejected';
    readonly keySource: JudgmentKeySource; readonly keyName: string;
    readonly sentence: string;
  };

/**
 * Says whether a decision model is usable now, from the live settings: the
 * policy, then the primary target's key where `judgment.keySource` says it is
 * (an environment variable, the secret store, or none needed), then, when that
 * key is missing, any fallback target whose key is there. Reads only local
 * state; with `check` it also sends one request to the resolved model and
 * reports its refusal (a wrong key, an unknown model, an unreachable server).
 */
export async function decisionModelReadiness(
  source: JudgmentSettingsSource,
  check?: { readonly signal: AbortSignal },
): Promise<DecisionModelReadiness> {
  const endpoint = requestedDecisionEndpoint(source.config.get('judgment.endpoint'), source.env);
  const model = settingsModel(source);
  const keySource = (source.config.get('judgment.keySource') ?? 'env') as JudgmentKeySource;
  const keyName = text(source.config.get('judgment.keyName')) || JUDGMENT_KEY_NAME;
  const missing = (kind: 'policy' | 'key' | 'store' | 'rejected', sentence: string): DecisionModelReadiness =>
    ({ usable: false, endpoint, model, missing: kind, keySource, keyName, sentence });
  if (source.config.get('judgment.policy') === 'No Decision Model') {
    return missing('policy', 'No decision model is used: "Jev fallback policy" (judgment.policy) is set to No Decision Model.');
  }
  const hasStored = async (name: string): Promise<boolean> => {
    const stored = await source.secrets.get(name);
    return stored !== null && !stored.empty && text(stored.reveal('dispatch')) !== '';
  };
  const present = async (where: JudgmentKeySource, name: string): Promise<boolean> => {
    if (where === 'none') return true;
    if (where === 'env') {
      if (text(source.env[name]) !== '') return true;
      // Match settingsKey(): under systemd/launchd without inherited shell env vars,
      // allow a key stored in the daemon secret store to satisfy 'env' too.
      try { return await hasStored(name); } catch { return false; }
    }
    return hasStored(name);
  };
  let primary: boolean;
  try { primary = await present(keySource, keyName); }
  catch (error) {
    return missing('store', `The secret store could not be read for ${keyName}: ${error instanceof Error ? error.message : String(error)}.`);
  }
  if (!primary) {
    let fallback = false;
    try {
      for (const target of captureJudgmentFallbackSettings(source.config.get('judgment.fallbacks'))) {
        if (await present(target.keySource, target.keyName)) { fallback = true; break; }
      }
    } catch { fallback = false; }
    if (!fallback) {
      return missing('key', keySource === 'secret'
        ? `No decision model key: the secret store has no ${keyName}.`
        : `No decision model key: the environment variable ${keyName} is not set.`);
    }
  }
  if (check === undefined) return { usable: true, endpoint, model, checked: false };
  try {
    const port = createSystemOnePort(await judgmentConfigFromSettings(source, check.signal));
    await decisionModelReadinessCheck.run(port, 'Confirm that the decision model is reachable and answering.', { signal: check.signal });
    return { usable: true, endpoint, model, checked: true };
  } catch (error) {
    check.signal.throwIfAborted();
    const failure = describeDecisionModelFailure(model, error);
    return missing('rejected', failure !== undefined ? `${failure.model}: ${failure.what}${/[.!?]$/.test(failure.what) ? '' : '.'} ${failure.nextStep}`
      : `The decision model at ${endpoint} did not answer: ${error instanceof Error ? error.message : String(error)}.`);
  }
}

/** What {@link storeDecisionModelKey} writes through: the secret store and the settings. */
export interface DecisionModelKeyTarget {
  readonly secrets: Pick<SecretsManager, 'set'>;
  readonly config: Pick<ConfigManager, 'setMany'>;
}

/**
 * Stores a pasted TypeSafe key in the secret store as TYPESAFE_API_KEY and
 * points the decision model at it (`judgment.keySource` secret,
 * `judgment.keyName` TYPESAFE_API_KEY) in one settings write. Resolves once
 * both are durable, including the daemon's answer when it owns the settings;
 * a refusal is returned with the sentence a person reads. The key is never
 * echoed.
 */
export async function storeDecisionModelKey(
  target: DecisionModelKeyTarget,
  pasted: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly sentence: string }> {
  const key = pasted.trim();
  if (key === '') return { ok: false, sentence: 'No key was entered.' };
  if (/\s/.test(key)) return { ok: false, sentence: 'A TypeSafe key is one word with no spaces; paste only the key.' };
  try { await target.secrets.set(JUDGMENT_KEY_NAME, key); }
  catch (error) {
    return { ok: false, sentence: `The key could not be stored in the secret store: ${error instanceof Error ? error.message : String(error)}.` };
  }
  const result = target.config.setMany([
    { key: 'judgment.keySource', value: 'secret' },
    { key: 'judgment.keyName', value: JUDGMENT_KEY_NAME },
  ], localOwnerActor());
  if (!result.ok) return { ok: false, sentence: `The key was stored, but the decision model was not pointed at it: ${result.refusal.reason}` };
  const refused = result.pending === undefined ? [] : await result.pending.settle();
  if (refused.length > 0) {
    const first = refused[0]!;
    return { ok: false, sentence: `The key was stored, but the daemon refused ${first.key}: ${first.error instanceof Error ? first.error.message : String(first.error)}` };
  }
  return { ok: true };
}

/** Ports whose composition has been disposed; never reinstalled. */
const retired = new WeakSet<JudgmentPort>();

/** Query and threshold options for online statistical drift evaluation. */
export interface StatisticalDriftQueryOptions extends StatisticalDriftOptions {
  /** Maximum number of recent decision log entries to inspect. Default 500. */
  readonly limit?: number | undefined;
  /** Include calibration-site rows (`CALIBRATION_SITE`); excluded by default so production drift is measured cleanly. */
  readonly includeCalibration?: boolean | undefined;
}

/** Configuration for {@link startStatisticalDriftMonitor}. */
export interface StatisticalDriftMonitorOptions {
  /** Poll interval in milliseconds. Default 15 minutes (900_000 ms). */
  readonly intervalMs?: number | undefined;
  /** Query and threshold options forwarded to each drift evaluation. */
  readonly drift?: StatisticalDriftQueryOptions | undefined;
  /** Invoked once per distinct set of drift findings (deduplicated by stable finding fingerprint). */
  readonly onDrift?: ((report: StatisticalDriftReport, fingerprint: string) => void) | undefined;
  /** Invoked when evaluating drift or delivering a notification throws. */
  readonly onError?: ((error: unknown) => void) | undefined;
}

/** Periodic online statistical drift monitor handle. */
export interface StatisticalDriftMonitorHandle {
  /** Evaluate drift now (respecting finding-fingerprint deduplication) and return the latest report. */
  check(): StatisticalDriftReport | undefined;
  /** The most recent evaluated report, or undefined before the first successful check. */
  latest(): StatisticalDriftReport | undefined;
  /** The stable fingerprint of the last notified finding set, or undefined when steady. */
  lastFingerprint(): string | undefined;
  /** Stop the periodic monitor timer. Idempotent. */
  dispose(): void;
  [Symbol.dispose](): void;
}

const DEFAULT_DRIFT_MONITOR_INTERVAL_MS = 15 * 60_000;
const MIN_DRIFT_MONITOR_INTERVAL_MS = 1_000;

/**
 * Compute a stable, order-independent fingerprint for a set of statistical drift findings
 * so identical ongoing findings are not re-emitted on every periodic check.
 */
function statisticalDriftFingerprint(findings: readonly StatisticalDriftFinding[]): string {
  return findings
    .map((finding) => JSON.stringify([
      finding.battery,
      finding.kind,
      finding.severity,
      finding.threshold ?? null,
      finding.observedModels ? [...finding.observedModels].sort() : null,
    ]))
    .sort()
    .join('|');
}

/**
 * Start a periodic statistical drift monitor over an evaluation callback.
 * Uses an `.unref()` interval so it never keeps a short-lived process alive,
 * deduplicates notifications by stable finding fingerprint (re-arming when
 * drift clears), and retains the latest {@link StatisticalDriftReport}.
 */
export function startStatisticalDriftMonitor(
  evaluate: (options?: StatisticalDriftQueryOptions) => StatisticalDriftReport,
  options: StatisticalDriftMonitorOptions = {},
): StatisticalDriftMonitorHandle {
  const rawInterval = options.intervalMs ?? DEFAULT_DRIFT_MONITOR_INTERVAL_MS;
  const intervalMs = Number.isFinite(rawInterval)
    ? Math.max(MIN_DRIFT_MONITOR_INTERVAL_MS, Math.floor(rawInterval))
    : DEFAULT_DRIFT_MONITOR_INTERVAL_MS;
  let disposed = false;
  let checking = false;
  let latestReport: StatisticalDriftReport | undefined;
  let lastReportedFingerprint: string | undefined;

  const check = (): StatisticalDriftReport | undefined => {
    if (disposed || checking) return latestReport;
    checking = true;
    try {
      const report = evaluate(options.drift);
      if (disposed) return latestReport;
      latestReport = report;
      if (!report.drifted || report.findings.length === 0) {
        lastReportedFingerprint = undefined;
        return report;
      }
      const fingerprint = statisticalDriftFingerprint(report.findings);
      if (fingerprint !== lastReportedFingerprint) {
        lastReportedFingerprint = fingerprint;
        try {
          options.onDrift?.(report, fingerprint);
        } catch (notifyError: unknown) {
          lastReportedFingerprint = undefined;
          options.onError?.(notifyError);
        }
      }
      return report;
    } catch (error: unknown) {
      options.onError?.(error);
      return latestReport;
    } finally {
      checking = false;
    }
  };

  const timer = setInterval(check, intervalMs);
  timer.unref?.();

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
  };

  return {
    check,
    latest: () => latestReport,
    lastFingerprint: () => lastReportedFingerprint,
    dispose,
    [Symbol.dispose]: dispose,
  };
}

export interface JudgmentServices {
  /** The installed port: settings-driven, recording to the decision log. */
  readonly port: JudgmentPort;
  /**
   * The port browser-initiated readings use: the same transport, lifetime and decision log as
   * `port`, with answers and failures validated and scrubbed before anything is retained.
   * Absent for a composition that hands the browser route its own port.
   */
  readonly browserPort?: JudgmentPort;
  /**
   * Where the ports' primary reading goes now: the endpoint each reading of
   * `port` and `browserPort` resolves (requestedDecisionEndpoint over the live
   * settings), so a label of the route cannot differ from the port it describes.
   */
  primaryEndpoint(): string;
  readonly decisionLog: SqliteDecisionLog;
  /** Set when the previous log could not be read: it was kept aside and this one is new. */
  readonly decisionLogNotice?: string;
  /**
   * Settles with the one line saying how much space came back when this process finished carrying an
   * older decision log forward; with undefined at disposal when it did not (nothing to carry, or not yet).
   */
  readonly decisionLogCarriedForward: Promise<string | undefined>;
  /** Notes (readings, actions) the log could not write since the composition started; the work they describe was done. */
  readonly unrecordedNotes?: () => number;
  /** The call-volume monitor's last alert (budget breach, unreadable log), for status reads; the log line stays too. */
  readonly volumeMonitor: JudgmentVolumeMonitorHandle;
  /** Online statistical calibration drift summary over recent decision log entries (ECE, Brier, rolling accuracy, model-alias shifts). Excludes calibration rows by default. */
  readonly statisticalDrift?: (options?: StatisticalDriftQueryOptions) => StatisticalDriftReport;
  /** Periodic online statistical drift monitor bound to this composition's disposal lifecycle. */
  readonly driftMonitor?: StatisticalDriftMonitorHandle;
}

export interface JudgmentServicesInput extends JudgmentSettingsSource {
  /** The composition's state root; the decision log opens here. */
  readonly stateRoot: string;
  /** Cancels owned calls, drains their records, then closes the log on disposal. */
  readonly disposal: DisposalRegistry;
  /** Start the built-in periodic 15m statistical drift monitor (default true). Pass false when the host owns its own monitor. */
  readonly startDriftMonitor?: boolean | undefined;
}

/**
 * The model names the browser answer boundary admits, from the same settings that build the
 * transport chain: the primary model, every configured fallback, and the response-model aliases
 * each endpoint declares. Read on every call so an edited chain applies at once.
 */
function browserBoundaryOptions(source: JudgmentSettingsSource): WebuiAnswerBoundaryOptions {
  const targets = captureJudgmentFallbackSettings(source.config.get('judgment.fallbacks'));
  const returned = new Map<string, Set<string>>();
  const declare = (model: string, aliases: readonly string[] | undefined): void => {
    if (aliases === undefined) return;
    const set = returned.get(model) ?? new Set<string>();
    for (const alias of aliases) set.add(alias);
    returned.set(model, set);
  };
  declare(settingsModel(source), captureJudgmentBackendSettings(source.config.get('judgment.backend')).responseModels);
  for (const target of targets) declare(target.model, target.backend?.responseModels);
  return {
    fallbackModels: targets.map(target => target.model),
    returnedModels: Object.fromEntries([...returned].map(([model, aliases]) => [model, [...aliases]])),
  };
}

/**
 * Builds a composition's judgment port from the judgment settings, recording
 * every call to the state root's decision log, and installs it as the port
 * every engine decision site reads through. Disposal retires the port and
 * cancels its outstanding calls before closing the log after their records
 * settle. Awaitable scopes wait for this drain; synchronous scopes start it.
 * When still installed, the port it replaced is restored unless retired too.
 * It is installed alongside other compositions of the process (embedded
 * daemons for separate workspaces): a later one never ends this one's
 * readings, and retiring one hands the process to the newest still running.
 */
export function composeJudgment(input: JudgmentServicesInput): JudgmentServices {
  const hasStoredKeyByName = (keyName: string): boolean => {
    const resolver = input.secrets as { resolveLocalSecretSync?: (name: string) => { readonly state: string } };
    try { return resolver.resolveLocalSecretSync?.(keyName).state === 'resolved'; } catch { return false; }
  };
  const hasStoredDecisionKey = (): boolean => hasStoredKeyByName(text(input.config.get('judgment.keyName')) || JUDGMENT_KEY_NAME);
  const unregisterStoredKeyProbe = registerStoredDecisionKeyProbe(hasStoredKeyByName);
  const restorePolicy = configureDecisionModelPolicy(
    () => input.config.get('judgment.policy'),
    () => decisionModelSet(decisionModelSettings(key => input.config.get(key)), input.env, { hasStoredKey: hasStoredDecisionKey() }),
  );
  input.disposal.add('decision-model policy', () => { unregisterStoredKeyProbe(); restorePolicy(); resetDecisionModelEpisode(); });
  const { log: decisionLog, notice: decisionLogNotice } = openStateDecisionLogWithNotice(input.stateRoot);
  const transport = createSettingsJudgmentPort(input);
  const carriedForward = Promise.withResolvers<string | undefined>();
  const retention = scheduleDecisionLogRetention(decisionLog, {
    // The owner's age cap for logs and transcripts applies to the decision log too.
    days: () => Number(input.config.get('atRest.retentionMaxAgeDays')),
    onCarriedForward: (result) => {
      const text = describeDecisionLogCarriedForward(result);
      logger.info(text, { stateRoot: input.stateRoot, ...result });
      // A small log gives back next to nothing ("0.0 MB came back"): that is not news for the owner, only the log line.
      if (result.fromBytes - result.toBytes < 1024 * 1024) { carriedForward.resolve(undefined); return; }
      // The daemon says it through its receipts; a terminal app reads `decisionLogCarriedForward`.
      noteCarriedForwardChange(text);
      carriedForward.resolve(text);
    },
  });
  input.disposal.add('decision log carried-forward notice', () => { carriedForward.resolve(undefined); });
  let unrecordedNotes = 0;
  const onUnrecordedNote = (count: number): void => {
    unrecordedNotes += 1;
    // One notice for the composition; the count stays readable after it.
    if (unrecordedNotes === 1) {
      logger.warn('The decision log could not record a note about a finished judgment; the work itself was done. Check free disk space and that no other process holds the log for long.', { count });
    }
  };
  const lifetime = new AbortController();
  const active = new Set<Promise<unknown>>();
  // Both ports share one lifetime, one set of owned calls and one decision log.
  const owned = (base: JudgmentPort): JudgmentPort => {
    const recorded = withDecisionLog(base, decisionLog, { onUnrecordedNote });
    return {
      get model() { return recorded.model; },
      ...(recorded.health ? { health: () => recorded.health!() } : {}),
      ...(recorded.revision ? { revision: () => recorded.revision!() } : {}),
      recorder: recorded.recorder!,
      ask<const Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
        // Retained port references must not reopen a retired runtime or write to
        // its closed log. Calls admitted before retirement still record failure.
        if (lifetime.signal.aborted) return Promise.reject(new JudgmentError('aborted', 'the judgment runtime is shutting down'));
        // Reserve ownership before reading borrowed inputs or live settings:
        // their accessors can synchronously initiate runtime disposal.
        const { promise: work, resolve, reject } = Promise.withResolvers<JudgmentResult<Q>>();
        active.add(work);
        const release = () => { active.delete(work); };
        void work.then(release, release);
        try {
          const callerSignal = request.signal;
          const signal = callerSignal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, callerSignal]);
          // A short credential the input screen passed reaches neither the model nor the log; a state
          // bound for a later proof match is sent as it is (its own screen still refuses key-shaped values).
          const state = request.inputBinding === undefined ? maskJudgmentStateCredentials(request.state) : request.state;
          void recorded.ask({ ...request, state, signal }).then(resolve, reject);
        } catch (error) { reject(error); }
        return work;
      },
    };
  };
  const port = owned(transport);
  // The boundary is placed per call, around the non-recording transport and inside the decision
  // log, so a malformed answer or a failure echo is never retained.
  const browserPort = owned({
    get model() { return transport.model; },
    health: () => transport.health?.() ?? [],
    revision: () => transport.revision?.() ?? 0,
    ask(request) {
      let options: WebuiAnswerBoundaryOptions;
      try { options = browserBoundaryOptions(input); }
      catch { return Promise.reject(new JudgmentError('invalid-request', 'Invalid judgment settings')); }
      return withWebuiAnswerBoundary(transport, options).ask(request);
    },
  });
  const sourceLifetime = createJudgmentSourceLifetime(input);
  bindJudgmentPortAuthority(port, sourceLifetime.capture);
  bindJudgmentPortAuthority(browserPort, sourceLifetime.capture);
  const previous = installJudgmentPort(port, { alongside: true });
  // A daemon composing this runtime inside its scope: its readings keep this port.
  claimJudgmentRuntimeScope(port);
  input.disposal.add('judgment port and decision log', () => {
    // Detach and retire the port from global installation synchronously at shutdown start
    // before any disposal hook or abort listener runs, while letting in-flight calls that
    // already hold the port reference finish draining their records to SQLite.
    retired.add(port);
    retired.add(browserPort);
    retireJudgmentPort(browserPort);
    restoreJudgmentPort(port, previous !== undefined && !retired.has(previous) ? previous : undefined);
    lifetime.abort(new JudgmentError('aborted', 'the judgment runtime is shutting down'));
    retention.dispose();
    sourceLifetime.dispose();
    if (active.size === 0) { decisionLog[Symbol.dispose](); return; }
    // Keep returning the promise even through DisposalRegistry's legacy void
    // shape: AsyncDisposalRegistry observes it and waits before older owners.
    return Promise.allSettled([...active]).then(() => { decisionLog[Symbol.dispose](); });
  });
  const volumeMonitor = composeJudgmentVolumeMonitor(decisionLog, input.env, input.disposal, input.config);
  const statisticalDrift = (options?: StatisticalDriftQueryOptions): StatisticalDriftReport => {
    const limit = options?.limit ?? 500;
    const entries = decisionLog.query({
      limit,
      ...(options?.includeCalibration === true ? {} : { excludeSite: CALIBRATION_SITE }),
    });
    return computeStatisticalDrift(entries, {
      ...options,
      accuracyFloors: options?.accuracyFloors ?? collectPlatformBatteryAccuracyFloors(),
    });
  };
  let driftMonitor: StatisticalDriftMonitorHandle | undefined;
  if (input.startDriftMonitor !== false) {
    driftMonitor = startStatisticalDriftMonitor(statisticalDrift, {
      onDrift: (report, fingerprint) => {
        const summary = report.findings
          .slice(0, 3)
          .map((finding) => `${finding.battery}: ${finding.message}`)
          .join('; ');
        logger.warn('[judgment] statistical calibration drift detected', {
          findingCount: report.findings.length,
          fingerprint,
          summary,
        });
      },
      onError: (error) => {
        logger.warn('[judgment] failed to evaluate statistical drift', {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    input.disposal.add('judgment statistical drift monitor', () => {
      driftMonitor?.dispose();
    });
  }
  return {
    port,
    browserPort,
    decisionLog,
    volumeMonitor,
    statisticalDrift,
    ...(driftMonitor ? { driftMonitor } : {}),
    unrecordedNotes: () => unrecordedNotes,
    decisionLogCarriedForward: carriedForward.promise,
    primaryEndpoint: () => requestedDecisionEndpoint(input.config.get('judgment.endpoint'), input.env),
    ...(decisionLogNotice === undefined ? {} : { decisionLogNotice }),
  };
}
