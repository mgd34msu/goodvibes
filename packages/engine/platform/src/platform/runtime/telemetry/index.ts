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
import { OtlpExporter, OtlpLogExporter, OtlpMetricsExporter, deriveOtlpLogsEndpoint, deriveOtlpMetricsEndpoint } from './exporters/index.js';
import { deriveOtlpSignalEndpoint } from './exporters/otlp-logs.js';
import type { OtlpConfig } from './exporters/index.js';
import { logger } from '../../utils/logger.js';
import { installPlatformTracer, platformMeter, platformTracer } from '../metrics.js';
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
export type {
  LocalLedgerConfig,
  ConsoleVerbosity,
  ConsoleExporterConfig,
  OtlpConfig,
  OtlpMetricDataPoint,
  OtlpMetricEntry,
  OtlpMetricsDocument,
  OtlpLogExporterOptions,
  OtlpLogRecordEntry,
  OtlpLogsDocument,
} from './exporters/index.js';
export {
  LocalLedgerExporter,
  ConsoleExporter,
  OtlpExporter,
  OtlpMetricsExporter,
  OtlpLogExporter,
  buildOtlpMetricsDocumentFromMeter,
  buildOtlpMetricsDocumentFromSpans,
  buildOtlpLogsDocument,
  deriveOtlpMetricsEndpoint,
  deriveOtlpLogsEndpoint,
} from './exporters/index.js';

// Re-export W3C Trace Context propagation helpers
export type { W3cTraceContext, ActiveTraceContext } from './trace-context.js';
export {
  parseTraceparent,
  formatTraceparent,
  extractTraceContextFromHeaders,
  getActiveTraceContext,
  withActiveTraceContext,
  withActiveSpan,
  injectTraceContextHeaders,
} from './trace-context.js';

// Re-export instrumentation
export type { InstrumentationHandle } from './instrumentation/index.js';
export { DomainBridge, createInstrumentation } from './instrumentation/index.js';

/** Alias for TelemetryProviderConfig to match the factory parameter name. */
export type TelemetryConfig = TelemetryProviderConfig;

export interface TelemetryConfigReader {
  get(key: string): unknown;
}

export interface TelemetryProviderOptions {
  readonly featureFlags?: Pick<FeatureFlagManager, 'isEnabled'> | null | undefined;
  readonly otlp?: OtlpConfig | undefined;
  readonly configReader?: TelemetryConfigReader | null | undefined;
}

export interface TelemetryProviderHandle {
  readonly tracer: RuntimeTracer;
  readonly meter: RuntimeMeter;
  readonly metricsExporter?: OtlpMetricsExporter | undefined;
  readonly logExporter?: OtlpLogExporter | undefined;
  /** Flush pending traces, live RuntimeMeter snapshot, and buffered logs, then stop background timers/sinks. */
  shutdown(): Promise<void>;
}

const DEFAULT_METRICS_INTERVAL_MS = 60_000;
const MIN_METRICS_INTERVAL_MS = 5_000;

function readConfigString(reader: TelemetryConfigReader | null | undefined, key: string): string | undefined {
  if (!reader) return undefined;
  try {
    const val = reader.get(key);
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
  } catch {
    return undefined;
  }
}

function readConfigBoolean(reader: TelemetryConfigReader | null | undefined, key: string): boolean | undefined {
  if (!reader) return undefined;
  try {
    const val = reader.get(key);
    return typeof val === 'boolean' ? val : undefined;
  } catch {
    return undefined;
  }
}

function readConfigNumber(reader: TelemetryConfigReader | null | undefined, key: string): number | undefined {
  if (!reader) return undefined;
  try {
    const val = reader.get(key);
    return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The collector `telemetry.otelMode: 'remote-export'` exports to, strictly from
 * user-supplied environment variables and/or user settings. GoodVibes ships ZERO
 * default, fallback, or vendor telemetry endpoints — when the user configures no
 * collector endpoint, this returns `undefined` and nothing is transmitted anywhere.
 *
 * Precedence follows the OpenTelemetry specification:
 * signal-specific `OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_ENDPOINT` >
 * general `OTEL_EXPORTER_OTLP_ENDPOINT` > user config `telemetry.otlpEndpoint`.
 */
export function otlpFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  configReader?: TelemetryConfigReader | null,
): OtlpConfig | undefined {
  const specificTraces = env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']?.trim();
  const specificMetrics = env['OTEL_EXPORTER_OTLP_METRICS_ENDPOINT']?.trim();
  const specificLogs = env['OTEL_EXPORTER_OTLP_LOGS_ENDPOINT']?.trim();
  const envGeneral = env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim();
  const configGeneral = readConfigString(configReader, 'telemetry.otlpEndpoint');
  const general = envGeneral && envGeneral.length > 0 ? envGeneral : configGeneral;

  const tracesEndpoint = specificTraces && specificTraces.length > 0
    ? specificTraces
    : general && general.length > 0
      ? deriveOtlpSignalEndpoint(general, 'traces')
      : undefined;
  const metricsEndpoint = specificMetrics && specificMetrics.length > 0
    ? specificMetrics
    : general && general.length > 0
      ? deriveOtlpMetricsEndpoint(general)
      : undefined;
  const logsOptIn = readConfigBoolean(configReader, 'telemetry.otlpLogsEnabled') === true;
  const logsEndpoint = specificLogs && specificLogs.length > 0
    ? specificLogs
    : logsOptIn && general && general.length > 0
      ? deriveOtlpLogsEndpoint(general)
      : undefined;

  if (tracesEndpoint === undefined && metricsEndpoint === undefined && logsEndpoint === undefined) {
    return undefined;
  }

  const traceHeaders = otlpHeadersFromEnvironment(env, 'traces');
  const metricsHeaders = otlpHeadersFromEnvironment(env, 'metrics');
  const logsHeaders = otlpHeadersFromEnvironment(env, 'logs');
  const envServiceName = env['OTEL_SERVICE_NAME']?.trim();
  const serviceName = (envServiceName && envServiceName.length > 0 ? envServiceName : undefined)
    ?? readConfigString(configReader, 'telemetry.otlpServiceName')
    ?? 'goodvibes';
  const configuredInterval = readConfigNumber(configReader, 'telemetry.otlpMetricsIntervalMs');
  const metricsIntervalMs = configuredInterval !== undefined
    ? Math.max(MIN_METRICS_INTERVAL_MS, Math.min(3_600_000, Math.floor(configuredInterval)))
    : DEFAULT_METRICS_INTERVAL_MS;

  return {
    endpoint: tracesEndpoint ?? '',
    batchSize: 512,
    timeoutMs: 10_000,
    serviceName,
    metricsIntervalMs,
    ...(metricsEndpoint !== undefined ? { emitMetrics: true, metricsEndpoint, metricsHeaders: metricsHeaders ?? {} } : {}),
    ...(logsEndpoint !== undefined ? { emitLogs: true, logsEndpoint, logsHeaders: logsHeaders ?? {} } : {}),
    ...(tracesEndpoint !== undefined
      ? (traceHeaders ? { headers: traceHeaders } : {})
      : metricsEndpoint !== undefined
        ? (metricsHeaders ? { headers: metricsHeaders } : {})
        : (logsHeaders ? { headers: logsHeaders } : {})),
  };
}

/**
 * The collector's request headers (its credentials, usually) from
 * `OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_HEADERS`, else
 * `OTEL_EXPORTER_OTLP_HEADERS`, in the specification's `key=value,key=value`
 * form with URL-encoded values.
 */
function otlpHeadersFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  signal: 'traces' | 'metrics' | 'logs' = 'traces',
): Record<string, string> | undefined {
  const specific = signal === 'traces'
    ? env['OTEL_EXPORTER_OTLP_TRACES_HEADERS']?.trim()
    : signal === 'metrics'
      ? env['OTEL_EXPORTER_OTLP_METRICS_HEADERS']?.trim()
      : env['OTEL_EXPORTER_OTLP_LOGS_HEADERS']?.trim();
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
 * Create a telemetry provider: a paired RuntimeTracer and RuntimeMeter, plus
 * optional periodic OTLP live-metrics export (`platformMeter` → `/v1/metrics`)
 * and optional redacted structured log export (`/v1/logs`), strictly targeting
 * only the user's own configured collector when `telemetry.otelMode` is `remote-export`.
 */
export function createTelemetryProvider(
  config?: TelemetryConfig,
  options: TelemetryProviderOptions = {},
): TelemetryProviderHandle {
  const foundationEnabled = options.featureFlags?.isEnabled('otel-foundation') ?? false;
  const remoteExportEnabled = foundationEnabled && (options.featureFlags?.isEnabled('otel-remote-export') ?? false);
  // 'remote-export' asks for an OTLP exporter; the endpoint comes strictly from
  // the caller, OTel standard environment variables, or the user's `telemetry.otlpEndpoint`.
  const otlp = remoteExportEnabled ? options.otlp ?? otlpFromEnvironment(process.env, options.configReader) : undefined;
  if (remoteExportEnabled && otlp === undefined) {
    logger.warn(
      '[telemetry] telemetry.otelMode is remote-export with no OTLP endpoint, spans are recorded in-process only. '
      + 'Set telemetry.otlpEndpoint or OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_METRICS_ENDPOINT to export to your collector.',
    );
  }

  // Reuse the live singleton `platformMeter` by default so every operational counter,
  // gauge, and histogram (HTTP, LLM, Jev, sandbox, codemode, MCP, rewind) exports live.
  const meter = config?.meter ? new RuntimeMeter(config.meter) : platformMeter;

  // Metrics export activates ONLY when explicitly enabled (emitMetrics === true or explicit metricsEndpoint),
  // matching OtlpExporter so traces-only configurations never send traces headers to /v1/metrics.
  const metricsEnabled = otlp !== undefined
    && otlp.emitMetrics !== false
    && (otlp.emitMetrics === true || Boolean(otlp.metricsEndpoint?.trim()));
  let metricsExporter: OtlpMetricsExporter | undefined;
  let metricsTimer: ReturnType<typeof setInterval> | undefined;
  let inFlightMetricsExport: Promise<void> | null = null;
  let resolvedMetricsEndpoint: string | undefined;
  const triggerMetricsExport = (waitForInFlight: boolean): Promise<void> => {
    if (!metricsExporter) return Promise.resolve();
    const activeMetricsExporter = metricsExporter;
    if (inFlightMetricsExport !== null) {
      if (!waitForInFlight) return Promise.resolve();
      const prior = inFlightMetricsExport;
      return prior.catch(() => {}).then(() => inFlightMetricsExport ?? triggerMetricsExport(false));
    }
    const p: Promise<void> = activeMetricsExporter.exportFromMeter(meter).then(() => undefined, () => undefined).finally(() => {
      if (inFlightMetricsExport === p) inFlightMetricsExport = null;
    });
    inFlightMetricsExport = p;
    return p;
  };
  if (metricsEnabled && otlp) {
    resolvedMetricsEndpoint = otlp.metricsEndpoint?.trim() || deriveOtlpMetricsEndpoint(otlp.endpoint);
    if (resolvedMetricsEndpoint.length > 0) {
      metricsExporter = new OtlpMetricsExporter({
        endpoint: resolvedMetricsEndpoint,
        exactEndpoint: true,
        headers: otlp.metricsHeaders ?? otlp.headers,
        timeoutMs: otlp.timeoutMs,
        serviceName: otlp.serviceName ?? 'goodvibes',
      });
      const intervalMs = Math.max(MIN_METRICS_INTERVAL_MS, otlp.metricsIntervalMs ?? DEFAULT_METRICS_INTERVAL_MS);
      metricsTimer = setInterval(() => {
        void triggerMetricsExport(false);
      }, intervalMs);
      metricsTimer.unref?.();
    }
  }

  // Logs export activates when emitLogs === true or an explicit logsEndpoint is set (unless emitLogs === false).
  const logsEnabled = otlp !== undefined
    && otlp.emitLogs !== false
    && (otlp.emitLogs === true || Boolean(otlp.logsEndpoint?.trim()));
  let logExporter: OtlpLogExporter | undefined;
  let detachLogSink: (() => void) | undefined;
  if (logsEnabled && otlp) {
    const resolvedLogsEndpoint = otlp.logsEndpoint?.trim() || deriveOtlpLogsEndpoint(otlp.endpoint);
    if (resolvedLogsEndpoint.length > 0) {
      const collectorUrlPrefixes = [
        otlp.endpoint,
        resolvedMetricsEndpoint,
        resolvedLogsEndpoint,
      ].filter((u): u is string => typeof u === 'string' && u.trim().length > 0);
      logExporter = new OtlpLogExporter({
        endpoint: resolvedLogsEndpoint,
        exactEndpoint: true,
        headers: otlp.logsHeaders ?? otlp.headers,
        timeoutMs: otlp.timeoutMs,
        serviceName: otlp.serviceName ?? 'goodvibes',
        collectorUrlPrefixes,
      });
      const activeLogExporter = logExporter;
      detachLogSink = logger.addSink((entry) => activeLogExporter.record(entry));
    }
  }

  let sidecarShutdownPromise: Promise<void> | null = null;
  const shutdownSidecars = (): Promise<void> => {
    if (sidecarShutdownPromise !== null) return sidecarShutdownPromise;
    sidecarShutdownPromise = (async () => {
      if (metricsTimer !== undefined) {
        clearInterval(metricsTimer);
        metricsTimer = undefined;
      }
      if (detachLogSink) {
        detachLogSink();
        detachLogSink = undefined;
      }
      const tasks: Promise<unknown>[] = [];
      if (metricsExporter) {
        tasks.push(triggerMetricsExport(true));
      }
      if (logExporter) {
        tasks.push(logExporter.shutdown());
      }
      await Promise.allSettled(tasks);
    })();
    return sidecarShutdownPromise;
  };

  const shouldAttachSpanExporter = otlp !== undefined && (otlp.endpoint.trim().length > 0 || metricsEnabled);
  const sidecarTeardownExporter = (metricsExporter || logExporter)
    ? {
        name: 'otlp-sidecar-lifecycle',
        export: async () => {},
        flush: async () => {
          if (sidecarShutdownPromise !== null) return sidecarShutdownPromise;
          const tasks: Promise<unknown>[] = [];
          if (metricsExporter) {
            tasks.push(triggerMetricsExport(true));
          }
          if (logExporter) tasks.push(logExporter.flush());
          await Promise.allSettled(tasks);
        },
        shutdown: shutdownSidecars,
      }
    : undefined;
  const defaultExporters = [
    ...(shouldAttachSpanExporter ? [new OtlpExporter(otlp)] : []),
    ...(sidecarTeardownExporter ? [sidecarTeardownExporter] : []),
  ];
  const tracer = new RuntimeTracer(
    config?.tracer ?? {
      scope: 'goodvibes-platform',
      enabled: foundationEnabled,
      exporters: defaultExporters,
    },
  );

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = Promise.allSettled([tracer.shutdown(), shutdownSidecars()]).then(() => undefined);
    return shutdownPromise;
  };

  return {
    tracer,
    meter,
    ...(metricsExporter ? { metricsExporter } : {}),
    ...(logExporter ? { logExporter } : {}),
    shutdown,
  };
}

export function installComposedTelemetry(
  featureFlags: Pick<FeatureFlagManager, 'isEnabled'>,
  configReader?: TelemetryConfigReader | null,
): TelemetryProviderHandle {
  if (composedTelemetryProvider !== null) {
    // If an earlier client composition installed a disabled provider and an embedded
    // daemon composition later enables tracing, upgrade the shared provider in place.
    if (!composedTelemetryProvider.tracer.enabled && featureFlags.isEnabled('otel-foundation')) {
      const upgraded = createTelemetryProvider(undefined, {
        featureFlags,
        ...(configReader ? { configReader } : {}),
      });
      const previous = composedTelemetryProvider;
      installPlatformTracer(upgraded.tracer);
      composedTelemetryProvider = upgraded;
      composedTelemetryHolders += 1;
      void previous.shutdown();
      return upgraded;
    }
    composedTelemetryHolders += 1;
    return composedTelemetryProvider;
  }
  const provider = createTelemetryProvider(undefined, {
    featureFlags,
    ...(configReader ? { configReader } : {}),
  });
  const previous = platformTracer();
  installPlatformTracer(provider.tracer);
  composedTelemetryProvider = provider;
  composedTelemetryHolders += 1;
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
let composedTelemetryProvider: TelemetryProviderHandle | null = null;

/**
 * Release one composition's hold on the process tracer. Only the last release
 * shuts the tracer, periodic live-metrics exporter, and log exporter down
 * (flushing pending spans, metrics, and logs) and puts the recording-nothing
 * tracer back.
 */
export async function releaseComposedTelemetry(): Promise<void> {
  composedTelemetryHolders = Math.max(0, composedTelemetryHolders - 1);
  if (composedTelemetryHolders > 0) return;
  const provider = composedTelemetryProvider;
  composedTelemetryProvider = null;
  const tracer = platformTracer();
  installPlatformTracer(null);
  if (provider) {
    await provider.shutdown();
  } else {
    await tracer.shutdown();
  }
}
