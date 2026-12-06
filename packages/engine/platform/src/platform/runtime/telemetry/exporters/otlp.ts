/**
 * OTLP HTTP span exporter with fail-safe queue and retry.
 *
 * All exports are non-blocking, spans are enqueued immediately and
 * exported asynchronously. Export failures are logged but never thrown.
 * The runtime is never blocked by OTLP connectivity issues.
 *
 * Compatible with the OTLP/HTTP JSON format for traces (v1/traces).
 */
import type { ReadableSpan, SpanExporter } from '../types.js';
import type { RuntimeMeter } from '../meter.js';
import type { OtlpConfig } from './types.js';
import { DEFAULT_OTLP_CONFIG, DEFAULT_QUEUE_CONFIG } from './types.js';
import { ExportQueue } from './queue.js';
import { logger } from '../../../utils/logger.js';
import { instrumentedFetch } from '../../../utils/fetch-with-timeout.js';
import { summarizeError } from '../../../utils/error-display.js';
import { buildOtlpTraceDocumentFromSpans, sanitizeSpan } from '../api-helpers.js';
import { deriveOtlpSignalEndpoint, runWithoutOtlpLogExport } from './otlp-logs.js';

/**
 * The same OTLP/JSON document the telemetry API serves, in the API's safe view
 * (`sanitizeSpan(span, 'safe')`): a collector is a remote reader, so content
 * attributes (a task's text, prompts, tool arguments and output) are withheld
 * and credential-shaped text is masked, exactly as for a read client that did
 * not ask for the raw view. Kinds, parents, ids, statuses and timings are kept.
 */
function serialiseSpans(spans: ReadableSpan[], serviceName: string): string {
  return JSON.stringify(buildOtlpTraceDocumentFromSpans(spans.map((span) => sanitizeSpan(span, 'safe')), serviceName));
}

/**
 * Derive an OTLP/HTTP JSON `v1/metrics` endpoint from a traces/logs endpoint or bare collector URL.
 */
export function deriveOtlpMetricsEndpoint(endpoint: string): string {
  return deriveOtlpSignalEndpoint(endpoint, 'metrics');
}

export interface OtlpMetricDataPoint {
  readonly attributes: readonly { readonly key: string; readonly value: { readonly stringValue?: string; readonly intValue?: string; readonly doubleValue?: number } }[];
  readonly startTimeUnixNano: string;
  readonly timeUnixNano: string;
  readonly asInt?: string | undefined;
  readonly asDouble?: number | undefined;
}

export interface OtlpMetricEntry {
  readonly name: string;
  readonly description: string;
  readonly unit: string;
  readonly sum?: {
    readonly aggregationTemporality: number;
    readonly isMonotonic: boolean;
    readonly dataPoints: readonly OtlpMetricDataPoint[];
  } | undefined;
  readonly gauge?: {
    readonly dataPoints: readonly OtlpMetricDataPoint[];
  } | undefined;
}

export interface OtlpMetricsDocument {
  readonly resourceMetrics: readonly {
    readonly resource: {
      readonly attributes: readonly { readonly key: string; readonly value: { readonly stringValue: string } }[];
    };
    readonly scopeMetrics: readonly {
      readonly scope: { readonly name: string };
      readonly metrics: readonly OtlpMetricEntry[];
    }[];
  }[];
}

function numericAttr(attrs: Readonly<Record<string, unknown>>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = attrs[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return undefined;
}

function stringAttr(attrs: Readonly<Record<string, unknown>>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = attrs[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

function msToUnixNanoString(ms: number): string {
  if (!Number.isFinite(ms)) return '0';
  return (BigInt(Math.max(0, Math.round(ms))) * 1_000_000n).toString();
}

async function drainResponseBody(response: Response): Promise<void> {
  if (response.body === null) return;
  try {
    await response.body.cancel();
  } catch {
    // Ignore stream cancellation errors after the HTTP status has been inspected.
  }
}

/**
 * Convert completed spans into a standard OTLP/HTTP JSON `v1/metrics` document
 * covering token usage, USD cost, turn/LLM duration, and tool call counts.
 */
export function buildOtlpMetricsDocumentFromSpans(
  spans: readonly ReadableSpan[],
  serviceName = 'goodvibes',
): OtlpMetricsDocument {
  const tokenPoints: OtlpMetricDataPoint[] = [];
  const costPoints: OtlpMetricDataPoint[] = [];
  const durationPoints: OtlpMetricDataPoint[] = [];
  const toolCallPoints: OtlpMetricDataPoint[] = [];

  const sanitizedSpans = spans.map((raw) => sanitizeSpan(raw, 'safe'));

  // Track turn spans that already have an LLM child span carrying token or cost attributes
  // so `turn.tokens.*` is only used when no `llm.*` child span reported usage for that turn.
  const turnSpanIdsWithLlmTokens = new Set<string>();
  const turnIdsWithLlmTokens = new Set<string>();
  const traceIdsWithUnparentedLlmTokens = new Set<string>();
  const turnSpanIdsWithLlmCost = new Set<string>();
  const turnIdsWithLlmCost = new Set<string>();

  for (const span of sanitizedSpans) {
    if (!span.name.startsWith('llm')) continue;
    const attrs = span.attributes as Readonly<Record<string, unknown>>;
    const turnId = stringAttr(attrs, 'turn.id');
    const hasTokens =
      numericAttr(attrs, 'llm.tokens.input', 'gen_ai.usage.input_tokens', 'llm.input_tokens', 'tokens.input') !== undefined
      || numericAttr(attrs, 'llm.tokens.output', 'gen_ai.usage.output_tokens', 'llm.output_tokens', 'tokens.output') !== undefined
      || numericAttr(attrs, 'llm.tokens.cache_read', 'gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.cache_read_input_tokens') !== undefined
      || numericAttr(attrs, 'llm.tokens.cache_write', 'gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_creation_input_tokens') !== undefined;
    if (hasTokens) {
      if (span.parentSpanId) turnSpanIdsWithLlmTokens.add(span.parentSpanId);
      if (turnId) turnIdsWithLlmTokens.add(turnId);
      if (!span.parentSpanId && !turnId && span.spanContext.traceId.length > 0) {
        traceIdsWithUnparentedLlmTokens.add(span.spanContext.traceId);
      }
    }
    const hasCost = numericAttr(attrs, 'goodvibes.cost_usd', 'llm.cost_usd', 'cost_usd') !== undefined;
    if (hasCost) {
      if (span.parentSpanId) turnSpanIdsWithLlmCost.add(span.parentSpanId);
      if (turnId) turnIdsWithLlmCost.add(turnId);
    }
  }

  for (const span of sanitizedSpans) {
    const attrs = span.attributes as Readonly<Record<string, unknown>>;
    const startNs = msToUnixNanoString(span.startTimeMs);
    const endNs = msToUnixNanoString(span.endTimeMs);
    const durationMs = Number.isFinite(span.startTimeMs) && Number.isFinite(span.endTimeMs)
      ? Math.max(0, span.endTimeMs - span.startTimeMs)
      : Number.NaN;

    const isTurnSpan = span.name.startsWith('turn');
    const turnId = stringAttr(attrs, 'turn.id');
    const coveredByLlmTokens = isTurnSpan && (
      turnSpanIdsWithLlmTokens.has(span.spanContext.spanId)
      || (turnId !== undefined && turnIdsWithLlmTokens.has(turnId))
      || (turnId === undefined && span.spanContext.traceId.length > 0 && traceIdsWithUnparentedLlmTokens.has(span.spanContext.traceId))
    );
    const coveredByLlmCost = isTurnSpan && (
      turnSpanIdsWithLlmCost.has(span.spanContext.spanId)
      || (turnId !== undefined && turnIdsWithLlmCost.has(turnId))
    );

    const model = stringAttr(attrs, 'llm.model', 'gen_ai.request.model', 'model');
    const provider = stringAttr(attrs, 'llm.provider', 'gen_ai.system', 'provider');

    const baseLlmAttrs = [
      ...(provider ? [{ key: 'gen_ai.system', value: { stringValue: provider } }] : []),
      ...(model ? [{ key: 'gen_ai.request.model', value: { stringValue: model } }] : []),
    ];

    if (!coveredByLlmTokens) {
      const inputTokens = numericAttr(
        attrs,
        'llm.tokens.input',
        'gen_ai.usage.input_tokens',
        'llm.input_tokens',
        'tokens.input',
        ...(isTurnSpan ? ['turn.tokens.input'] : []),
      );
      const outputTokens = numericAttr(
        attrs,
        'llm.tokens.output',
        'gen_ai.usage.output_tokens',
        'llm.output_tokens',
        'tokens.output',
        ...(isTurnSpan ? ['turn.tokens.output'] : []),
      );
      const cacheReadTokens = numericAttr(
        attrs,
        'llm.tokens.cache_read',
        'gen_ai.usage.cache_read.input_tokens',
        'gen_ai.usage.cache_read_input_tokens',
        ...(isTurnSpan ? ['turn.tokens.cache_read'] : []),
      );
      const cacheWriteTokens = numericAttr(
        attrs,
        'llm.tokens.cache_write',
        'gen_ai.usage.cache_creation.input_tokens',
        'gen_ai.usage.cache_creation_input_tokens',
      );

      if (inputTokens !== undefined && inputTokens > 0) {
        tokenPoints.push({
          attributes: [...baseLlmAttrs, { key: 'gen_ai.token.type', value: { stringValue: 'input' } }],
          startTimeUnixNano: startNs,
          timeUnixNano: endNs,
          asInt: String(Math.round(inputTokens)),
        });
      }
      if (outputTokens !== undefined && outputTokens > 0) {
        tokenPoints.push({
          attributes: [...baseLlmAttrs, { key: 'gen_ai.token.type', value: { stringValue: 'output' } }],
          startTimeUnixNano: startNs,
          timeUnixNano: endNs,
          asInt: String(Math.round(outputTokens)),
        });
      }
      if (cacheReadTokens !== undefined && cacheReadTokens > 0) {
        tokenPoints.push({
          attributes: [...baseLlmAttrs, { key: 'gen_ai.token.type', value: { stringValue: 'cache_read' } }],
          startTimeUnixNano: startNs,
          timeUnixNano: endNs,
          asInt: String(Math.round(cacheReadTokens)),
        });
      }
      if (cacheWriteTokens !== undefined && cacheWriteTokens > 0) {
        tokenPoints.push({
          attributes: [...baseLlmAttrs, { key: 'gen_ai.token.type', value: { stringValue: 'cache_write' } }],
          startTimeUnixNano: startNs,
          timeUnixNano: endNs,
          asInt: String(Math.round(cacheWriteTokens)),
        });
      }
    }

    if (!coveredByLlmCost) {
      const costUsd = numericAttr(attrs, 'goodvibes.cost_usd', 'llm.cost_usd', 'cost_usd');
      if (costUsd !== undefined && costUsd > 0) {
        costPoints.push({
          attributes: baseLlmAttrs,
          startTimeUnixNano: startNs,
          timeUnixNano: endNs,
          asDouble: costUsd,
        });
      }
    }

    if ((isTurnSpan || span.name.startsWith('llm')) && Number.isFinite(durationMs)) {
      durationPoints.push({
        attributes: [{ key: 'span.name', value: { stringValue: span.name } }, ...baseLlmAttrs],
        startTimeUnixNano: startNs,
        timeUnixNano: endNs,
        asDouble: durationMs,
      });
    }

    const toolName = stringAttr(attrs, 'tool.name', 'goodvibes.tool.name');
    if (toolName || span.name.startsWith('tool')) {
      toolCallPoints.push({
        attributes: [
          { key: 'tool.name', value: { stringValue: toolName ?? span.name } },
          { key: 'status', value: { stringValue: span.status.code === 2 ? 'error' : 'ok' } },
        ],
        startTimeUnixNano: startNs,
        timeUnixNano: endNs,
        asInt: '1',
      });
    }
  }

  const metrics: OtlpMetricEntry[] = [];
  if (tokenPoints.length > 0) {
    metrics.push({
      name: 'gen_ai.client.token.usage',
      description: 'Number of input and output tokens processed by GoodVibes LLM calls',
      unit: '{token}',
      sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: tokenPoints },
    });
  }
  if (costPoints.length > 0) {
    metrics.push({
      name: 'goodvibes.cost.usd',
      description: 'Estimated USD spend across GoodVibes LLM calls',
      unit: 'USD',
      sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: costPoints },
    });
  }
  if (durationPoints.length > 0) {
    metrics.push({
      name: 'goodvibes.turn.duration_ms',
      description: 'Turn and LLM request latency in milliseconds',
      unit: 'ms',
      gauge: { dataPoints: durationPoints },
    });
  }
  if (toolCallPoints.length > 0) {
    metrics.push({
      name: 'goodvibes.tool.calls',
      description: 'Number of tool executions by tool name and outcome',
      unit: '{call}',
      sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: toolCallPoints },
    });
  }

  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: serviceName } }],
        },
        scopeMetrics: [
          {
            scope: { name: 'goodvibes-platform' },
            metrics,
          },
        ],
      },
    ],
  };
}

const DEFAULT_FLUSH_INTERVAL_MS = 5000;

/**
 * Non-blocking OTLP/HTTP span exporter.
 *
 * Spans are batched and exported via an internal fail-safe queue.
 * The exporter never throws, failures are logged and retried per
 * the configured retry policy.
 *
 * @example
 * ```ts
 * const exporter = new OtlpExporter({
 *   endpoint: 'http://localhost:4318/v1/traces',
 *   batchSize: 256,
 *   timeoutMs: 8000,
 *   headers: { 'x-api-key': 'my-token' },
 * });
 * ```
 */
export class OtlpExporter implements SpanExporter {
  readonly name = 'otlp';

  private readonly _config: Required<Omit<OtlpConfig, 'queue' | 'retry' | 'headers' | 'metricsHeaders' | 'onResult' | 'metricsEndpoint' | 'emitMetrics' | 'metricsIntervalMs' | 'logsEndpoint' | 'emitLogs' | 'logsHeaders' | 'serviceName'>> & {
    readonly headers: Record<string, string>;
    readonly metricsHeaders: Record<string, string>;
    readonly metricsEndpoint: string | undefined;
    readonly emitMetrics: boolean;
    readonly serviceName: string;
  };
  private readonly _queue: ExportQueue;
  private readonly _pending: ReadableSpan[] = [];
  private _flushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(config: OtlpConfig) {
    const tracesEndpoint = (config.endpoint ?? '').trim();
    const hasTracesEndpoint = tracesEndpoint.length > 0;
    const explicitMetricsEndpoint = typeof config.metricsEndpoint === 'string' && config.metricsEndpoint.trim().length > 0
      ? config.metricsEndpoint.trim()
      : undefined;
    const emitMetrics = config.emitMetrics === false
      ? false
      : (config.emitMetrics === true || explicitMetricsEndpoint !== undefined);
    const metricsEndpoint = emitMetrics
      ? (explicitMetricsEndpoint ?? (hasTracesEndpoint ? deriveOtlpMetricsEndpoint(tracesEndpoint) : undefined))
      : undefined;
    this._config = {
      endpoint: tracesEndpoint,
      metricsEndpoint,
      emitMetrics: emitMetrics && metricsEndpoint !== undefined,
      batchSize: config.batchSize ?? DEFAULT_OTLP_CONFIG.batchSize,
      timeoutMs: config.timeoutMs ?? DEFAULT_OTLP_CONFIG.timeoutMs,
      flushIntervalMs: config.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS,
      headers: config.headers ?? {},
      metricsHeaders: config.metricsHeaders ?? config.headers ?? {},
      serviceName: config.serviceName ?? 'goodvibes',
    };

    const queueConfig = {
      ...DEFAULT_QUEUE_CONFIG,
      ...config.queue,
      retry: {
        ...DEFAULT_QUEUE_CONFIG.retry,
        ...config.queue?.retry,
        ...config.retry,
      },
    };

    this._queue = new ExportQueue(
      (batch) => this._httpExport(batch),
      queueConfig,
      config.onResult,
    );
  }

  /** The collector this exporter sends to (falls back to `metricsEndpoint` in metrics-only mode). */
  get endpoint(): string {
    return this._config.endpoint || this._config.metricsEndpoint || '';
  }

  /** False while the collector is down (the last batch failed after its retries). */
  get reachable(): boolean {
    return !this._queue.endpointDown;
  }

  /**
   * Accept completed spans.
   *
   * Spans are accumulated into the pending buffer. When the buffer
   * reaches `batchSize`, a batch is enqueued for async export. A smaller
   * remainder is enqueued after `flushIntervalMs`, or on `flush()` or
   * `shutdown()`.
   *
   * Never throws.
   */
  async export(spans: ReadableSpan[]): Promise<void> {
    try {
      this._pending.push(...spans);
      while (this._pending.length >= this._config.batchSize) {
        const batch = this._pending.splice(0, this._config.batchSize);
        this._enqueueBatch(batch);
      }
      this._scheduleFlush();
    } catch (err) {
      // use structured logger, not console
      logger.error('[OtlpExporter] export() failed', { error: summarizeError(err) });
    }
  }

  /**
   * Flush any pending (unbatched) spans and wait for queue to drain.
   * Never throws.
   */
  async flush(): Promise<void> {
    try {
      this._enqueuePending();
      await this._queue.drain();
    } catch (err) {
      // use structured logger, not console
      logger.error('[OtlpExporter] flush() failed', { error: summarizeError(err) });
    }
  }

  /**
   * Flush remaining spans and shut down the export queue.
   * Waits up to drainTimeoutMs for pending queue entries to clear.
   * Never throws.
   */
  async shutdown(): Promise<void> {
    try {
      this._enqueuePending();
      await this._queue.shutdown();
    } catch (err) {
      // use structured logger, not console
      logger.error('[OtlpExporter] shutdown() failed', { error: summarizeError(err) });
    }
  }

  /** Hand every pending span to the queue and stop the pending timer. */
  private _enqueuePending(): void {
    if (this._flushTimer !== undefined) {
      clearTimeout(this._flushTimer);
      this._flushTimer = undefined;
    }
    if (this._pending.length > 0) {
      this._enqueueBatch(this._pending.splice(0));
    }
  }

  /**
   * Enqueue one span batch, skipping no-op batches in metrics-only mode so non-metric
   * spans never falsely flip a dead metrics collector back to `reachable = true`.
   */
  private _enqueueBatch(batch: ReadableSpan[]): void {
    if (batch.length === 0) return;
    if (this._config.endpoint.length === 0) {
      if (!this._config.emitMetrics || !this._config.metricsEndpoint) return;
      const doc = buildOtlpMetricsDocumentFromSpans(batch, this._config.serviceName);
      const metricEntries = doc.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
      if (metricEntries.length === 0) return;
    }
    this._queue.enqueue(batch);
  }

  private _scheduleFlush(): void {
    if (this._pending.length === 0 || this._flushTimer !== undefined) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = undefined;
      try {
        this._enqueuePending();
      } catch (err) {
        logger.error('[OtlpExporter] timed flush failed', { error: summarizeError(err) });
      }
    }, this._config.flushIntervalMs);
    // Waiting spans must not keep an otherwise finished process alive.
    this._flushTimer.unref?.();
  }

  // ── Private HTTP transport ────────────────────────────────────────────────

  /**
   * Performs the actual HTTP POST to the OTLP endpoint.
   * Called exclusively by the ExportQueue, which records failures and retries.
   */
  private async _httpExport(batch: ReadableSpan[]): Promise<void> {
    const hasTracesEndpoint = this._config.endpoint.length > 0;
    if (hasTracesEndpoint) {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        this._config.timeoutMs,
      );
      timer.unref?.();

      try {
        const body = serialiseSpans(batch, this._config.serviceName);
        const response = await runWithoutOtlpLogExport(() =>
          instrumentedFetch(this._config.endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...this._config.headers,
            },
            body,
            redirect: 'manual',
            signal: controller.signal,
          }),
        );

        try {
          if (!response.ok) {
            throw new Error(
              `OTLP endpoint returned HTTP ${response.status}: ${response.statusText}`,
            );
          }
        } finally {
          await drainResponseBody(response);
        }
      } finally {
        clearTimeout(timer);
      }
    }

    if (this._config.emitMetrics && this._config.metricsEndpoint) {
      await this._httpExportMetrics(batch, this._config.metricsEndpoint, !hasTracesEndpoint);
    }
  }

  private async _httpExportMetrics(
    batch: ReadableSpan[],
    metricsEndpoint: string,
    throwOnError = false,
  ): Promise<void> {
    const metricsDoc = buildOtlpMetricsDocumentFromSpans(batch, this._config.serviceName);
    const metricEntries = metricsDoc.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
    if (metricEntries.length === 0) return;

    const metricsController = new AbortController();
    const metricsTimer = setTimeout(
      () => metricsController.abort(),
      this._config.timeoutMs,
    );
    metricsTimer.unref?.();

    try {
      const metricsRes = await runWithoutOtlpLogExport(() =>
        instrumentedFetch(metricsEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...this._config.metricsHeaders,
          },
          body: JSON.stringify(metricsDoc),
          redirect: 'manual',
          signal: metricsController.signal,
        }),
      );
      try {
        if (!metricsRes.ok) {
          if (throwOnError) {
            throw new Error(
              `OTLP metrics endpoint returned HTTP ${metricsRes.status}: ${metricsRes.statusText}`,
            );
          }
          logger.warn('[OtlpExporter] OTLP v1/metrics export returned non-OK status', {
            status: metricsRes.status,
            endpoint: metricsEndpoint,
          });
        }
      } finally {
        await drainResponseBody(metricsRes);
      }
    } catch (metricsErr: unknown) {
      if (throwOnError) {
        throw metricsErr;
      }
      logger.warn('[OtlpExporter] OTLP v1/metrics export failed', {
        error: summarizeError(metricsErr),
        endpoint: metricsEndpoint,
      });
    } finally {
      clearTimeout(metricsTimer);
    }
  }
}

/**
 * Standalone non-blocking OTLP/HTTP JSON `v1/metrics` exporter.
 */
export class OtlpMetricsExporter {
  readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly serviceName: string;

  constructor(options: {
    readonly endpoint: string;
    readonly exactEndpoint?: boolean | undefined;
    readonly headers?: Record<string, string> | undefined;
    readonly timeoutMs?: number | undefined;
    readonly serviceName?: string | undefined;
  }) {
    this.endpoint = options.exactEndpoint === true
      ? options.endpoint.trim()
      : deriveOtlpMetricsEndpoint(options.endpoint);
    this.headers = options.headers ?? {};
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OTLP_CONFIG.timeoutMs;
    this.serviceName = options.serviceName ?? 'goodvibes';
  }

  async exportFromSpans(spans: readonly ReadableSpan[]): Promise<boolean> {
    const doc = buildOtlpMetricsDocumentFromSpans(spans, this.serviceName);
    return this.postDocument(doc);
  }

  async exportFromMeter(meter: RuntimeMeter, timestampMs = Date.now()): Promise<boolean> {
    const doc = buildOtlpMetricsDocumentFromMeter(meter, { serviceName: this.serviceName, timestampMs });
    return this.postDocument(doc);
  }

  private async postDocument(doc: OtlpMetricsDocument): Promise<boolean> {
    const metrics = doc.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
    if (metrics.length === 0) return true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const response = await runWithoutOtlpLogExport(() =>
        instrumentedFetch(this.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...this.headers },
          body: JSON.stringify(doc),
          redirect: 'manual',
          signal: controller.signal,
        }),
      );
      try {
        return response.ok;
      } finally {
        await drainResponseBody(response);
      }
    } catch (error: unknown) {
      logger.warn('[OtlpMetricsExporter] export failed', { error: summarizeError(error) });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Convert a {@link RuntimeMeter} snapshot (counters, histograms, and gauges)
 * into a standard OTLP/HTTP JSON `v1/metrics` document.
 */
export function buildOtlpMetricsDocumentFromMeter(
  meter: RuntimeMeter,
  options: { readonly serviceName?: string | undefined; readonly timestampMs?: number | undefined } = {},
): OtlpMetricsDocument {
  const snap = meter.snapshotAll();
  const endMs = options.timestampMs !== undefined && Number.isFinite(options.timestampMs)
    ? options.timestampMs
    : Date.now();
  const startMs = Math.min(snap.startedAtMs, endMs);
  const startTimeUnixNano = msToUnixNanoString(startMs);
  const timeUnixNano = msToUnixNanoString(endMs);
  const metrics: OtlpMetricEntry[] = [];

  const toAttrs = (labels: Readonly<Record<string, string>>) =>
    Object.entries(labels).map(([key, value]) => ({ key, value: { stringValue: value } }));

  for (const counter of snap.counters) {
    const finitePoints = counter.points.filter((pt) => Number.isFinite(pt.value));
    if (finitePoints.length === 0) continue;
    const allSafeInt = finitePoints.every((pt) => Number.isSafeInteger(pt.value));
    metrics.push({
      name: counter.name,
      description: `GoodVibes runtime counter ${counter.name}`,
      unit: '1',
      sum: {
        aggregationTemporality: 2, // AGGREGATION_TEMPORALITY_CUMULATIVE
        isMonotonic: true,
        dataPoints: finitePoints.map((pt) => ({
          attributes: toAttrs(pt.labels),
          startTimeUnixNano,
          timeUnixNano,
          ...(allSafeInt ? { asInt: String(pt.value) } : { asDouble: pt.value }),
        })),
      },
    });
  }

  for (const gauge of snap.gauges) {
    const finitePoints = gauge.points.filter((pt) => Number.isFinite(pt.value));
    if (finitePoints.length === 0) continue;
    const allSafeInt = finitePoints.every((pt) => Number.isSafeInteger(pt.value));
    metrics.push({
      name: gauge.name,
      description: `GoodVibes runtime gauge ${gauge.name}`,
      unit: '1',
      gauge: {
        dataPoints: finitePoints.map((pt) => ({
          attributes: toAttrs(pt.labels),
          startTimeUnixNano: timeUnixNano,
          timeUnixNano,
          ...(allSafeInt ? { asInt: String(pt.value) } : { asDouble: pt.value }),
        })),
      },
    });
  }

  for (const hist of snap.histograms) {
    const validPoints = hist.points.filter((pt) => (
      Number.isSafeInteger(pt.snapshot.count)
      && Number.isFinite(pt.snapshot.sum)
      && Number.isFinite(pt.snapshot.mean)
      && Number.isFinite(pt.snapshot.min)
    ));
    if (validPoints.length === 0) continue;
    // Emit cumulative sum, count, and mean as standard OTLP metric series for broad collector compatibility.
    metrics.push({
      name: `${hist.name}.count`,
      description: `GoodVibes runtime histogram observation count for ${hist.name}`,
      unit: '1',
      sum: {
        aggregationTemporality: 2,
        isMonotonic: true,
        dataPoints: validPoints.map((pt) => ({
          attributes: toAttrs(pt.labels),
          startTimeUnixNano,
          timeUnixNano,
          asInt: String(pt.snapshot.count),
        })),
      },
    });
    metrics.push({
      name: `${hist.name}.sum`,
      description: `GoodVibes runtime histogram sum for ${hist.name}`,
      unit: hist.name.endsWith('.ms') || hist.name.endsWith('_ms') ? 'ms' : '1',
      sum: {
        aggregationTemporality: 2,
        isMonotonic: validPoints.every((pt) => pt.snapshot.min >= 0),
        dataPoints: validPoints.map((pt) => ({
          attributes: toAttrs(pt.labels),
          startTimeUnixNano,
          timeUnixNano,
          asDouble: pt.snapshot.sum,
        })),
      },
    });
    metrics.push({
      name: `${hist.name}.mean`,
      description: `GoodVibes runtime histogram mean for ${hist.name}`,
      unit: hist.name.endsWith('.ms') || hist.name.endsWith('_ms') ? 'ms' : '1',
      gauge: {
        dataPoints: validPoints.map((pt) => ({
          attributes: toAttrs(pt.labels),
          startTimeUnixNano: timeUnixNano,
          timeUnixNano,
          asDouble: pt.snapshot.mean,
        })),
      },
    });
  }

  return {
    resourceMetrics: [{
      resource: {
        attributes: [{ key: 'service.name', value: { stringValue: options.serviceName ?? 'goodvibes' } }],
      },
      scopeMetrics: [{
        scope: { name: snap.scope || 'goodvibes.runtime' },
        metrics,
      }],
    }],
  };
}
