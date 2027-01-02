import type { DnsLookupFn } from '@goodvibes/sandbox';
import type { Fetch } from './wire-types.ts';
import type { AnswerWatches } from './recovery-probe.ts';
import { JudgmentError, type JudgmentFailureReason } from './errors.ts';
import { retryPolicy, type JudgmentRetryPolicy } from './retry.ts';
import { validEndpointURL } from './endpoint-validation.ts';
import { captureJudgmentBackendSettings, type JudgmentBackendSettings } from './backend-settings.ts';
import { DECISION_MODEL_PROFILES, type JudgmentAdapterKind } from './model-profiles.ts';
export { isPinnedJudgmentModel, validEndpointURL } from './endpoint-validation.ts';

/** The hosted System One endpoint. */
export const HOSTED_BASE_URL = 'https://api.typesafe.ai';

/** Follow TypeSafe's most recent stable Jev release. Responses retain the resolved version. */
export const DEFAULT_MODEL = 'jev-latest';

/** How long one attempt at one target may take when the configuration names no time. */
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 30_000;


/**
 * Where judgments are answered. `hosted` is TypeSafe's Jev endpoint; `local`
 * is a System One model the owner runs themselves. Both speak the same wire
 * protocol (POST /v1/systemone), so only the address and key differ.
 */
export interface JudgmentEndpoint extends JudgmentBackendSettings {
  readonly kind: 'hosted' | 'local';
  readonly baseURL: string;
  readonly apiKey: string;
  readonly authentication?: 'bearer' | 'none';
}

/** An explicitly configured decision model target, in failover order. */
export interface JudgmentFallback {
  readonly endpoint: JudgmentEndpoint;
  /** The model or alias to request from this target, independently of the primary. */
  readonly model: string;
}

export interface JudgmentConfig {
  /** Cancels every call made through this port; requests may also supply a narrower owner. */
  readonly signal?: AbortSignal;
  readonly endpoint: JudgmentEndpoint;
  /** The model id or alias to ask; defaults to {@link DEFAULT_MODEL}. */
  readonly model: string;
  /** Finite per-target timeout in milliseconds; 0 selects {@link DEFAULT_ATTEMPT_TIMEOUT_MS}. */
  readonly timeoutMs: number;
  /** Timing of the one bounded retry after a transient failure and of a target's cooldown; it never delays independent fallbacks. */
  readonly retry: Partial<JudgmentRetryPolicy>;
  /** Additional System One targets. No discovery or implicit alternate providers. */
  readonly fallbacks?: readonly JudgmentFallback[];
  /** Custom fetch, for tests and transport configuration. */
  readonly fetch?: Fetch;
  /** Optional DNS lookup override for SSRF resolution verification (primarily for deterministic tests). */
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  /**
   * Starts the per-attempt timeout: calls `expire` once `timeoutMs` has passed
   * and returns what cancels it. Defaults to a timer; a proof passes its own
   * so the timeout fires when the proof says, not after real time.
   */
  readonly attemptTimer?: (timeoutMs: number, expire: () => void) => () => void;
  /**
   * When the longest running reply began, by `performance.now()`; undefined while none runs. A model that stopped
   * answering is tested only while one runs, or when something asked since the last test. All a reply waits for from a
   * model that does not answer has one time limit together.
   */
  readonly runningSince?: () => number | undefined;
  /** Told whether the models answer: when the port is built, when the last of them stops answering, and when one has answered a question again. */
  readonly onAnswering?: (answers: boolean) => void;
  /** Told each time one of them has answered what it was asked. */
  readonly onAnswered?: () => void;
  /** Told each time a question got no answer because of their servers, with what the last of them failed with. That all are silent is told above. */
  readonly onServerFailure?: (reason: JudgmentFailureReason) => void;
  /** What an earlier port has learnt about the same models. A port keeps its own in here. */
  readonly watches?: AnswerWatches;
}

const LOOPBACK_HOSTS = new Set(['localhost', '::1', '[::1]']);

/** Only a literal 127.0.0.0/8 address is loopback; a DNS name that merely begins with "127." is not. */
function isLoopbackIPv4(host: string): boolean {
  const octets = host.split('.');
  return octets.length === 4 && octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255) && octets[0] === '127';
}

/** A base URL on a loopback host is a local System One model. */
export function endpointKind(baseURL: string): JudgmentEndpoint['kind'] {
  const host = new URL(baseURL).hostname;
  return LOOPBACK_HOSTS.has(host) || isLoopbackIPv4(host) ? 'local' : 'hosted';
}

/** A server the way it is asked. */
export function decisionEndpoint(
  baseURL: string,
  apiKey: string,
  adapter: JudgmentAdapterKind | undefined,
  authentication: 'bearer' | 'none' = apiKey ? 'bearer' : 'none',
): JudgmentEndpoint {
  // Laya answers with a name of its own, whichever of its models was asked.
  const responseModels = adapter === 'laya' ? DECISION_MODEL_PROFILES.find((profile) => profile.adapter === adapter)?.responseModels : undefined;
  return {
    kind: endpointKind(baseURL),
    baseURL,
    apiKey,
    authentication,
    ...(adapter !== undefined ? { adapter } : {}),
    ...(responseModels !== undefined ? { responseModels } : {}),
  };
}

/**
 * Builds the config from the standard TypeSafe environment variables:
 * TYPESAFE_API_KEY, TYPESAFE_BASE_URL (a loopback address selects a local
 * model) and TYPESAFE_DEFAULT_MODEL.
 */
export function judgmentConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  overrides: Partial<Omit<JudgmentConfig, 'endpoint'>> = {},
): JudgmentConfig {
  const baseURL = env['TYPESAFE_BASE_URL']?.trim() || HOSTED_BASE_URL;
  if (!validEndpointURL(baseURL)) throw new JudgmentError('invalid-request', "the address of the decision model can't be used; it takes a plain address without sign-in data, ? or #");
  const kind = endpointKind(baseURL);
  const apiKey = env['GOODVIBES_DECISION_API_KEY']?.trim() || env['TYPESAFE_API_KEY']?.trim() || '';
  if (!apiKey && kind !== 'local') {
    throw new JudgmentError('invalid-request', 'GOODVIBES_DECISION_API_KEY / TYPESAFE_API_KEY is not set; the judgment port has no key');
  }
  return {
    endpoint: {
      kind,
      baseURL,
      apiKey,
      ...(apiKey ? { authentication: 'bearer' as const } : { authentication: 'none' as const }),
    },
    model: overrides.model ?? (env['TYPESAFE_DEFAULT_MODEL']?.trim() || DEFAULT_MODEL),
    timeoutMs: overrides.timeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS,
    retry: overrides.retry ?? {},
    ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
    ...(overrides.fallbacks === undefined ? {} : { fallbacks: overrides.fallbacks }),
    ...(overrides.fetch === undefined ? {} : { fetch: overrides.fetch }),
    ...(overrides.dnsLookupFn === undefined ? {} : { dnsLookupFn: overrides.dnsLookupFn }),
  };
}

/** Validate the complete chain before constructing clients or transmitting state. */
export function validateJudgmentConfig(config: JudgmentConfig): void {
  if (config.signal !== undefined && !(config.signal instanceof AbortSignal)) {
    throw new JudgmentError('invalid-request', 'judgment port ownership requires an AbortSignal');
  }
  if (!Array.isArray(config.fallbacks ?? [])) throw new JudgmentError('invalid-request', 'judgment fallback targets must be an array');
  const targets = [{ endpoint: config.endpoint, model: config.model }, ...(config.fallbacks ?? [])];
  for (const target of targets) {
    if (!target || !target.endpoint || !['hosted', 'local'].includes(target.endpoint.kind)
      || !validEndpointURL(target.endpoint.baseURL) || typeof target.endpoint.apiKey !== 'string'
      || typeof target.model !== 'string' || !target.model.trim()) {
      throw new JudgmentError('invalid-request', 'invalid judgment target; use an http(s) URL without credentials, query or fragment, a model and a resolved key');
    }
    const endpoint = target.endpoint;
    try {
      captureJudgmentBackendSettings({
        ...(endpoint.adapter === undefined ? {} : { adapter: endpoint.adapter }),
        ...(endpoint.maxInputBytes === undefined ? {} : { maxInputBytes: endpoint.maxInputBytes }),
        ...(endpoint.maxQuestions === undefined ? {} : { maxQuestions: endpoint.maxQuestions }),
        ...(endpoint.responseModels === undefined ? {} : { responseModels: endpoint.responseModels }),
      });
      if (endpoint.authentication !== undefined && !['bearer', 'none'].includes(endpoint.authentication)) throw new Error('Invalid authentication');
    } catch {
      throw new JudgmentError('invalid-request', 'invalid judgment backend capabilities or model aliases');
    }
  }
  if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 0 || config.timeoutMs > 2_147_483_647
    || 'totalTimeoutMs' in config) {
    throw new JudgmentError('invalid-request', 'judgment attempt timeout must be 0 or valid timer milliseconds; total-time limits belong on a request as deadlineMs');
  }
  retryPolicy(config.retry);
}
