/**
 * Runtime telemetry module, OTel-compatible tracing and metrics.
 *
 * Provides a lightweight telemetry provider factory that wires together
 * a RuntimeTracer and RuntimeMeter with configurable exporters.
 *
 * @example
 * ```ts
 * import { createTelemetryProvider } from './index.js';
 * import { LocalLedgerExporter } from './exporters/index.js';
 *
 * const { tracer, meter } = createTelemetryProvider({
 *   tracer: {
 *     scope: 'goodvibes-platform',
 *     enabled: true,
 *     exporters: [new LocalLedgerExporter({ filePath: '/tmp/spans.jsonl' })],
 *   },
 *   meter: { scope: 'goodvibes-platform' },
 * });
 * ```
 */
import { RuntimeTracer } from './tracer.js';
import { RuntimeMeter } from './meter.js';
import type { TelemetryProviderConfig } from './types.js';
import type { FeatureFlagManager } from '../feature-flags/index.js';
import { OtlpExporter, deriveOtlpMetricsEndpoint } from './exporters/index.js';
import type { OtlpConfig } from './exporters/index.js';
import { logger } from '../../utils/logger.js';
import { installPlatformTracer, platformTracer } from '../metrics.js';
import type { RuntimeEventBus } from '../events/index.js';
import { createInstrumentation } from './instrumentation/index.js';

// Re-export all public types
export type {
  AttributeValue,
  SpanAttributes,
  SpanContext,
  SpanEvent,
  SpanKind,
  SpanStatus,
  SpanStatusCode,
  ReadableSpan,
  Span,
  SpanExporter,
  Counter,
  Histogram,
  HistogramSnapshot,
  Gauge,
  MetricLabels,
  TracerConfig,
  MeterConfig,
  TelemetryProviderConfig,
} from './types.js';
export { SpanStatusCode as SpanStatusCodes, SpanKind as SpanKinds } from './types.js';

// Re-export tracer and meter classes
export { RuntimeTracer, onSpanEnded } from './tracer.js';
export { RuntimeMeter } from './meter.js';
export type {
  TelemetrySeverity,
  TelemetryViewMode,
  TelemetryFilter,
  TelemetryRecord,
  TelemetryPageInfo,
  TelemetryListResponse,
  TelemetryCapabilities,
  TelemetryAggregates,
  TelemetryRuntimeSnapshot,
  TelemetrySnapshot,
  SessionMetrics,
  TraceExportState,
} from './api.js';
export { TelemetryApiService, readTraceExportState } from './api.js';

// Re-export span helpers
export type {
  TurnSpanContext,
  TurnSpanEndContext,
  ToolSpanContext,
  ToolSpanEndContext,
  ToolPhase,
  LlmSpanContext,
  LlmSpanEndContext,
  LlmTokenUsage,
  PluginSpanContext,
  PluginSpanEndContext,
  PluginPhase,
  McpSpanContext,
  McpSpanEndContext,
  McpPhase,
  TransportSpanContext,
  TransportSpanEndContext,
  TransportPhase,
  TaskSpanContext,
  TaskSpanEndContext,
  TaskPhase,
  AgentSpanContext,
  AgentSpanEndContext,
  AgentPhase,
  PermissionSpanContext,
  PermissionSpanEndContext,
  PermissionPhase,
  SessionSpanContext,
  SessionSpanEndContext,
  SessionPhase,
  CompactionSpanContext,
  CompactionSpanEndContext,
  CompactionPhase,
  HealthCascadeSpanContext,
} from './spans/index.js';
export {
  startTurnSpan,
  endTurnSpan,
  startToolSpan,
  recordToolPhase,
  endToolSpan,
  startLlmSpan,
  recordLlmStreamStart,
  endLlmSpan,
  startPluginSpan,
  recordPluginPhase,
  endPluginSpan,
  startMcpSpan,
  recordMcpPhase,
  endMcpSpan,
  startTransportSpan,
  recordTransportPhase,
  endTransportSpan,
  startTaskSpan,
  recordTaskPhase,
  endTaskSpan,
  startAgentSpan,
  recordAgentPhase,
  endAgentSpan,
  startPermissionSpan,
  recordPermissionPhase,
  endPermissionSpan,
  startSessionSpan,
  recordSessionPhase,
  endSessionSpan,
  startCompactionSpan,
  recordCompactionPhase,
  endCompactionSpan,
  recordHealthCascadeSpan,
} from './spans/index.js';

// Re-export exporters
export type { LocalLedgerConfig, ConsoleVerbosity, ConsoleExporterConfig, OtlpConfig, OtlpMetricDataPoint, OtlpMetricEntry, OtlpMetricsDocument } from './exporters/index.js';
export { LocalLedgerExporter, ConsoleExporter, OtlpExporter, OtlpMetricsExporter, buildOtlpMetricsDocumentFromSpans, deriveOtlpMetricsEndpoint } from './exporters/index.js';

// Re-export instrumentation
export type { InstrumentationHandle } from './instrumentation/index.js';
export { DomainBridge, createInstrumentation } from './instrumentation/index.js';

/** Alias for TelemetryProviderConfig to match the factory parameter name. */
export type TelemetryConfig = TelemetryProviderConfig;

export interface TelemetryProviderOptions {
  readonly featureFlags?: Pick<FeatureFlagManager, 'isEnabled'> | null | undefined;
  readonly otlp?: OtlpConfig | undefined;
}

/**
 * The collector `telemetry.otelMode: 'remote-export'` exports to, when the
 * caller named none.
 *
 * The mode's description says spans go "to the configured collector", and there
 * is no goodvibes config key naming one, so this reads the OpenTelemetry
 * standard environment variables every collector deployment already sets, rather
 * than inventing a second place to say the same thing. The traces-specific
 * variable wins over the general one, which is the order the OTel specification
 * defines; the general one gets the conventional `/v1/traces` path appended.
 * Metrics export is enabled automatically whenever `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`
 * or `OTEL_EXPORTER_OTLP_ENDPOINT` is set (deriving `/v1/metrics` from the
 * general collector URL when no metrics-specific endpoint is configured), and
 * `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` alone enables metrics-only export
 * without posting traces.
 *
 * Returns undefined when neither a traces nor a metrics endpoint is set, in
 * which case remote-export records spans in-process and says so once at
 * construction, instead of silently behaving like the mode below it.
 */
export function otlpFromEnvironment(env: NodeJS.ProcessEnv = process.env): OtlpConfig | undefined {
  const specificTraces = env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']?.trim();
  const specificMetrics = env['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT']?.trim();
  const general = env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim();
  const tracesEndpoint = specificTraces && specificTraces.length > 0
    ? specificTraces
    : general && general.length > 0
      ? `${general.replace(/\/+$/, '')}/v1/traces`
      : undefined;
  const metricsEndpoint = specificMetrics && specificMetrics.length > 0
    ? specificMetrics
    : general && general.length > 0
      ? deriveOtlpMetricsEndpoint(general)
      : undefined;
  if (tracesEndpoint === undefined && metricsEndpoint === undefined) return undefined;
  const traceHeaders = otlpHeadersFromEnvironment(env, 'traces');
  const metricsHeaders = otlpHeadersFromEnvironment(env, 'metrics');
  return {
    endpoint: tracesEndpoint ?? '',
    batchSize: 512,
    timeoutMs: 10_000,
    ...(metricsEndpoint !== undefined ? { emitMetrics: true, metricsEndpoint, metricsHeaders: metricsHeaders ?? {} } : {}),
    ...(tracesEndpoint !== undefined ? (traceHeaders ? { headers: traceHeaders } : {}) : (metricsHeaders ? { headers: metricsHeaders } : {})),
  };
}

/**
 * The collector's request headers (its credentials, usually) from
 * `OTEL_EXPORTER_OTLP_TRACES_HEADERS` (for traces) or
 * `OTEL_EXPORTER_OTLP_METRICS_HEADERS` (for metrics), else
 * `OTEL_EXPORTER_OTLP_HEADERS`, in the specification's `key=value,key=value`
 * form with URL-encoded values.
 */
function otlpHeadersFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  signal: 'traces' | 'metrics' = 'traces',
): Record<string, string> | undefined {
  const specific = signal === 'traces'
    ? env['OTEL_EXPORTER_OTLP_TRACES_HEADERS']?.trim()
    : env['OTEL_EXPORTER_OTLP_METRICS_HEADERS']?.trim();
  const raw = specific && specific.length > 0 ? specific : env['OTEL_EXPORTER_OTLP_HEADERS']?.trim();
  if (!raw) return undefined;
  const headers: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const separator = pair.indexOf('=');
    if (separator <= 0) continue;
    const key = pair.slice(0, separator).trim();
    let value = pair.slice(separator + 1).trim();
    try { value = decodeURIComponent(value); } catch { /* a value that is not URL-encoded is used as written */ }
    if (key.length > 0) headers[key] = value;
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * Create a telemetry provider, a paired RuntimeTracer and RuntimeMeter.
 *
 * When no config is supplied, a no-op provider is returned:
 * - Tracer is disabled (all spans are no-ops).
 * - Meter is initialised with the default scope `'goodvibes-platform'`.
 *
 * @param config - Optional telemetry provider configuration.
 * @returns An object with `tracer` and `meter` instances.
 */
export function createTelemetryProvider(config?: TelemetryConfig, options: TelemetryProviderOptions = {}): {
  tracer: RuntimeTracer;
  meter: RuntimeMeter;
} {
  const foundationEnabled = options.featureFlags?.isEnabled('otel-foundation') ?? false;
  const remoteExportEnabled = foundationEnabled && (options.featureFlags?.isEnabled('otel-remote-export') ?? false);
  // 'remote-export' asks for an OTLP exporter; the endpoint comes from the
  // caller when it has one and from the OTel standard environment otherwise.
  const otlp = remoteExportEnabled ? options.otlp ?? otlpFromEnvironment() : undefined;
  if (remoteExportEnabled && otlp === undefined) {
    logger.warn(
      '[telemetry] telemetry.otelMode is remote-export with no OTLP endpoint, spans are recorded in-process only. '
      + 'Set OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, or OTEL_EXPORTER_OTLP_ENDPOINT to export them.',
    );
  }
  const tracer = new RuntimeTracer(
    config?.tracer ?? {
      scope: 'goodvibes-platform',
      enabled: foundationEnabled,
      exporters: otlp ? [new OtlpExporter(otlp)] : [],
    },
  );

  const meter = new RuntimeMeter(
    config?.meter ?? {
      scope: 'goodvibes-platform',
    },
  );

  return { tracer, meter };
}

/**
 * Build the composed runtime's telemetry and make its tracer the platform's.
 *
 * The one line `createRuntimeServices` calls, and where `telemetry.otelMode`
 * stops being decorative: the mode drives the two feature gates
 * {@link createTelemetryProvider} reads, and installing the resulting tracer is
 * what gives the platform's instrumentation something to open spans on. Until
 * this existed the provider had no callers at all, so every mode behaved like
 * 'off'.
 *
 * The process has one composed tracer: the first composition builds and
 * installs it, and every later one while it is held (the daemon's hosted
 * workspaces) is handed the same provider, so no span still open on it is
 * cut off by a replacement. Its mode follows the first composition.
 *
 * Returns the provider so a host that wants the meter as well can keep it.
 */
export function installComposedTelemetry(
  featureFlags: Pick<FeatureFlagManager, 'isEnabled'>,
): { tracer: RuntimeTracer; meter: RuntimeMeter } {
  composedTelemetryHolders += 1;
  if (composedTelemetryProvider !== null) return composedTelemetryProvider;
  const provider = createTelemetryProvider(undefined, { featureFlags });
  const previous = platformTracer();
  installPlatformTracer(provider.tracer);
  composedTelemetryProvider = provider;
  // A tracer this replaces would otherwise keep spans still waiting in its exporters, unsent.
  if (previous !== provider.tracer) void previous.shutdown();
  return provider;
}

/**
 * Open spans for the runtime's lifecycle events (turns, tools, agents, tasks,
 * plugins, MCP servers, transport, permissions, sessions, compaction, health
 * cascades) on the tracer `telemetry.otelMode` installed. With the mode off the
 * process tracer records nothing, so no listener is attached and the event bus
 * pays nothing; the returned function detaches what was attached and ends any
 * span still open so it is exported.
 */
export function attachComposedInstrumentation(bus: RuntimeEventBus): () => void {
  if (!platformTracer().enabled) return () => {};
  // Compositions that share one bus (the daemon and its hosted workspaces)
  // share one set of listeners, so each event opens one span, not one per composition.
  let entry = instrumentedBuses.get(bus);
  if (entry === undefined) {
    entry = { holders: 0, detach: createInstrumentation(platformTracer, bus).detach };
    instrumentedBuses.set(bus, entry);
  }
  const held = entry;
  held.holders += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.holders -= 1;
    if (held.holders > 0) return;
    instrumentedBuses.delete(bus);
    held.detach();
  };
}

const instrumentedBuses = new WeakMap<RuntimeEventBus, { holders: number; readonly detach: () => void }>();

/** Compositions that installed telemetry and have not released it. The tracer is process-wide, so it outlives all but the last. */
let composedTelemetryHolders = 0;
/** The provider the first holder built; later holders are handed it until the last one releases. */
let composedTelemetryProvider: { tracer: RuntimeTracer; meter: RuntimeMeter } | null = null;

/**
 * Release one composition's hold on the process tracer. Only the last release
 * shuts the tracer down (sending the spans its exporters still hold) and puts
 * the recording-nothing tracer back: while another composition is live, its
 * spans still go to this tracer and a shut-down exporter would drop them.
 */
export async function releaseComposedTelemetry(): Promise<void> {
  composedTelemetryHolders = Math.max(0, composedTelemetryHolders - 1);
  if (composedTelemetryHolders > 0) return;
  composedTelemetryProvider = null;
  const tracer = platformTracer();
  installPlatformTracer(null);
  await tracer.shutdown();
}
