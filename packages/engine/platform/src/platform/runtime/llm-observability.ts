/**
 * LLM observability: the instrumentedLlmCall() wrapper that records the
 * request-started, request, duration and token metrics and the provider-call
 * span for each model request.
 */
import {
  llmRequestsTotal,
  llmRequestDurationMs,
  llmTokensInput,
  llmTokensOutput,
  llmRequestsStarted,
  platformTracer,
} from './metrics.js';
import { endLlmSpan } from './telemetry/spans/index.js';
import { SpanKind } from './telemetry/types.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { recordProviderCallOutcome } from '../providers/provider-health.js';

/**
 * Result from an instrumented LLM call.
 * Adds durationMs and retries tracking to the provider response.
 */
export interface InstrumentedLlmResult<T> {
  result: T;
  durationMs: number;
  retries: number;
}

/**
 * Wrap any LLM provider call to track duration, retry count, and
 * record platformMeter instruments (llmRequestsTotal, llmRequestDurationMs,
 * llmTokensInput, llmTokensOutput).
 *
 * Providers wrap their .chat() / .generate() calls with this helper.
 *
 * Usage:
 * ```ts
 * const { result, durationMs, retries } = await instrumentedLlmCall(
 *   async () => await this.chat(params),
 *   { provider: this.name, model: params.model ?? this.defaultModel },
 * );
 * ```
 */
/**
 * Emit LLM_REQUEST_STARTED metric at the llm-observability layer.
 *
 * Records the llmRequestsStarted counter so callers without bus access still
 * get per-provider/model observability. Callers that also hold a RuntimeEventBus
 * should additionally call emitLlmRequestStarted(bus, ctx, data) from emitters/turn.
 */
function recordLlmRequestStartedMetric(opts: { provider?: string | undefined; model?: string | undefined }): void {
  const labels: Record<string, string> = {};
  if (opts.provider) labels.provider = opts.provider;
  if (opts.model) labels.model = opts.model;
  llmRequestsStarted.add(1, labels);
}

interface ExtractedLlmTokens {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractDefaultLlmTokens(result: unknown): ExtractedLlmTokens | undefined {
  if (typeof result !== 'object' || result === null || !('usage' in result)) return undefined;
  const usage = (result as { readonly usage?: unknown }).usage;
  if (typeof usage !== 'object' || usage === null) return undefined;
  const record = usage as Record<string, unknown>;
  const inputTokens = finiteNonNegative(record['inputTokens']);
  const outputTokens = finiteNonNegative(record['outputTokens']);
  const cacheReadTokens = finiteNonNegative(record['cacheReadTokens']);
  const cacheWriteTokens = finiteNonNegative(record['cacheWriteTokens']);
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cacheReadTokens === undefined
    && cacheWriteTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

export async function instrumentedLlmCall<T>(
  fn: () => Promise<T>,
  opts?: {
    maxRetries?: number | undefined;
    retryDelayMs?: number | undefined;
    /** Provider name for metric labels (e.g. 'anthropic'). */
    provider?: string | undefined;
    /** Model name for metric labels (e.g. 'claude-opus-4-5'). */
    model?: string | undefined;
    /** Extract token usage from a successful result to record histogram instruments. */
    extractTokens?: (result: T) => ExtractedLlmTokens | undefined;
    /**
     * Optional callback invoked on entry before the first attempt.
     * Callers that have bus/ctx access can wire emitLlmRequestStarted here.
     */
    onStarted?: (() => void) | undefined;
    /**
     * True for a result that hands the request to another instrumented
     * provider. The call is then neither a success nor a failure here: the
     * receiving provider records the outcome, so counting it again would
     * report one request twice.
     */
    isHandover?: ((result: T) => boolean) | undefined;
  }
): Promise<InstrumentedLlmResult<T>> {
  const maxRetries = opts?.maxRetries ?? 0;
  const retryDelayMs = opts?.retryDelayMs ?? 0;
  const startedAt = Date.now();
  // Auto-emit LLM_REQUEST_STARTED metric on entry (no bus required)
  recordLlmRequestStartedMetric({ provider: opts?.provider, model: opts?.model });
  opts?.onStarted?.();
  // The provider-call span, on whatever tracer `telemetry.otelMode` installed.
  // With the mode off this is the no-op span (`spanContext.isValid === false`)
  // and every call below is a no-op, which is why the hot path pays nothing for
  // it; with the mode on the same code records a real CLIENT span and, in
  // remote-export, hands it to the OTLP exporter when it ends.
  const span = platformTracer().startSpan('llm.call', {
    kind: SpanKind.CLIENT,
    attributes: {
      'llm.provider': opts?.provider ?? 'unknown',
      'llm.model': opts?.model ?? 'unknown',
      'llm.streaming': false,
    },
  });
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let result: T;
    try {
      result = await fn();
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries && retryDelayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, retryDelayMs);
          timer.unref?.();
        });
      }
      continue;
    }
    let handedOver = false;
    try {
      handedOver = opts?.isHandover?.(result) === true;
    } catch (handoverError) {
      endLlmSpan(span, { success: false, error: summarizeError(handoverError) });
      throw handoverError;
    }
    if (handedOver) {
      endLlmSpan(span, { success: true });
      return { result, durationMs: Date.now() - startedAt, retries: attempt };
    }
    if (opts?.provider) recordProviderCallOutcome(opts.provider);
    // The provider call has succeeded and been billed. Reading usage out of the
    // response must never turn that into a failure or a second request.
    const durationMs = Date.now() - startedAt;
    let tokens: ExtractedLlmTokens | undefined;
    try {
      tokens = opts?.extractTokens ? opts.extractTokens(result) : extractDefaultLlmTokens(result);
    } catch (extractError) {
      logger.warn('LLM token extraction failed; continuing without usage', {
        provider: opts?.provider,
        model: opts?.model,
        error: summarizeError(extractError),
      });
    }
    const inputTokens = finiteNonNegative(tokens?.inputTokens);
    const outputTokens = finiteNonNegative(tokens?.outputTokens);
    const cacheReadTokens = finiteNonNegative(tokens?.cacheReadTokens);
    const cacheWriteTokens = finiteNonNegative(tokens?.cacheWriteTokens);
    if (opts?.provider !== undefined || opts?.model !== undefined) {
      const labels: Record<string, string> = {};
      if (opts.provider) labels.provider = opts.provider;
      if (opts.model) labels.model = opts.model;
      llmRequestsTotal.add(1, { ...labels, status: 'success' });
      llmRequestDurationMs.record(durationMs, labels);
      if (inputTokens !== undefined && inputTokens > 0) {
        llmTokensInput.record(inputTokens, labels);
      }
      if (outputTokens !== undefined && outputTokens > 0) {
        llmTokensOutput.record(outputTokens, labels);
      }
    }
    const hasValidTokens =
      inputTokens !== undefined
      || outputTokens !== undefined
      || cacheReadTokens !== undefined
      || cacheWriteTokens !== undefined;
    endLlmSpan(span, {
      success: true,
      ...(hasValidTokens
        ? {
            tokens: {
              inputTokens: inputTokens ?? 0,
              outputTokens: outputTokens ?? 0,
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
              ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
            },
          }
        : {}),
    });
    return { result, durationMs, retries: attempt };
  }

  if (opts?.provider) recordProviderCallOutcome(opts.provider, lastError);
  // Record error metric on final failure
  if (opts?.provider !== undefined || opts?.model !== undefined) {
    const labels: Record<string, string> = {};
    if (opts?.provider) labels.provider = opts.provider;
    if (opts?.model) labels.model = opts.model;
    llmRequestsTotal.add(1, { ...labels, status: 'error' });
    llmRequestDurationMs.record(Date.now() - startedAt, labels);
  }

  endLlmSpan(span, { success: false, error: summarizeError(lastError) });
  throw lastError;
}
