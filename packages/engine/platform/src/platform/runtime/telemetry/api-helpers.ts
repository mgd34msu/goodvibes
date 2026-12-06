export { generateSpanId as createSpanId } from './ids.js';
import { VERSION } from '../../version.js';
import { getCorrelationContext } from '../correlation.js';
import type { PlatformErrorSource } from '../../types/errors.js';
import type { NormalizedError } from '../../utils/error-display.js';
import { projectSafeTelemetryEventPayload, projectSafeTelemetryValue, safeTelemetryText } from './event-content.js';
import { RUNTIME_EVENT_DOMAINS } from '@goodvibes/engine/contracts';
import type {
  AnyRuntimeEvent,
  RuntimeEventDomain,
  RuntimeEventEnvelope,
} from '../events/index.js';
import type { RuntimeStore } from '../store/index.js';
import type {
  AttributeValue,
  ReadableSpan,
  SpanAttributes,
} from './types.js';
import type {
  SessionMetrics,
  TelemetryAggregates,
  TelemetryFilter,
  TelemetryListResponse,
  TelemetryPageInfo,
  TelemetryRecord,
  TelemetrySeverity,
  TelemetryViewMode,
} from './api.js';
import { EVENT_SEVERITY } from './event-severity.js';

export const SERVICE_NAME = 'goodvibes-platform';
export const DEFAULT_EVENT_LIMIT = 500;

/** Event types sent once per streamed chunk: counted by the telemetry service, never kept or streamed. */
const STREAM_CHUNK_EVENT_TYPES: ReadonlySet<string> = new Set<AnyRuntimeEvent['type']>(['STREAM_DELTA', 'AGENT_STREAM_DELTA']);

export function isStreamChunkEventType(type: string): boolean {
  return STREAM_CHUNK_EVENT_TYPES.has(type);
}

/**
 * Allowlist of metric label keys permitted in telemetry attributes.
 * Keys outside this set are stripped before storage to prevent high-cardinality
 * label explosion in metrics backends (Prometheus, OTLP, etc.).
 */
export const METRIC_LABEL_ALLOWLIST = new Set<string>([
  // Core identifiers (bounded cardinality)
  'domain',
  'eventType',
  'source',
  'severity',
  // HTTP labels
  'method',
  'status_class',
  'path_pattern',
  // LLM labels
  'provider',
  'model',
  'status',
  'finish_reason',
  // Auth labels
  'auth_method',
  'auth_result',
  // Transport labels
  'transport_type',
  'reason',
  'protocol',
  // Session labels
  'session_type',
  // Error labels
  'category',
  'error_source',
  // Stream labels
  'stream_type',
  // Listener/event labels
  'event_type',
  // Jev judgment, sandbox, egress, codemode, MCP HTTP, channel, and rewind labels (all bounded cardinality)
  'decision_site',
  'outcome',
  'truth_kind',
  'sandbox_backend',
  'egress_action',
  'mcp_method',
  'channel',
  'operation',
]);
export const DEFAULT_ERROR_LIMIT = 250;
export const DEFAULT_SPAN_LIMIT = 250;

const AGGREGATION_TEMPORALITY_CUMULATIVE = 2;
const EMPTY_TRACE_DOCUMENT = { resourceSpans: [] };
const EMPTY_LOG_DOCUMENT = { resourceLogs: [] };
const EMPTY_METRIC_DOCUMENT = { resourceMetrics: [] };

/** Every runtime event domain, from the one canonical list so a new domain is recorded without a second edit. */
export const ALL_DOMAINS: readonly RuntimeEventDomain[] = RUNTIME_EVENT_DOMAINS;

export function appendBounded<T>(target: T[], value: T, limit: number, evict?: (value: T) => void): void {
  target.push(value);
  if (target.length > limit) {
    const removed = target.splice(0, target.length - limit);
    if (evict !== undefined) for (const entry of removed) evict(entry);
  }
}

function isDenseArray(arr: readonly unknown[]): boolean {
  for (let i = 0; i < arr.length; i++) {
    if (!(i in arr)) return false;
  }
  return true;
}

export function toAttributeValue(value: unknown): AttributeValue | undefined {
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    if (isDenseArray(value)) {
      if (value.every((item) => typeof item === 'string')) return value as string[];
      if (value.every((item) => typeof item === 'number' && Number.isFinite(item))) return value as number[];
      if (value.every((item) => typeof item === 'boolean')) return value as boolean[];
    }
    try {
      return JSON.stringify(value);
    } catch {
      return undefined;
    }
  }
  if (value === null || value === undefined) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function toOtlpAnyValue(value: AttributeValue): Record<string, unknown> {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'number') return Number.isFinite(value) ? { doubleValue: value } : { stringValue: String(value) };
  if (typeof value === 'boolean') return { boolValue: value };
  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map((item) => toOtlpAnyValue(item as AttributeValue)),
      },
    };
  }
  return { stringValue: String(value) };
}

export function toOtlpAttributes(attributes: Record<string, unknown>): Array<{ key: string; value: Record<string, unknown> }> {
  const otlpAttributes: Array<{ key: string; value: Record<string, unknown> }> = [];
  for (const [key, raw] of Object.entries(attributes)) {
    const value = toAttributeValue(raw);
    if (value === undefined) continue;
    otlpAttributes.push({ key, value: toOtlpAnyValue(value) });
  }
  return otlpAttributes;
}

function buildResource(serviceName = SERVICE_NAME): { attributes: Array<{ key: string; value: Record<string, unknown> }> } {
  return {
    attributes: [
      { key: 'service.name', value: { stringValue: serviceName } },
      { key: 'service.version', value: { stringValue: VERSION } },
    ],
  };
}

function msToUnixNanoString(ms: number): string {
  if (!Number.isFinite(ms)) return '0';
  return (BigInt(Math.max(0, Math.round(ms))) * 1_000_000n).toString();
}

/** The table entry for a type name; undefined for a name no event domain declares. */
function severityOfType(type: string): TelemetrySeverity | undefined {
  return Object.hasOwn(EVENT_SEVERITY, type) ? EVENT_SEVERITY[type as keyof typeof EVENT_SEVERITY] : undefined;
}

/**
 * An event's severity: 'error' when a normalized error is attached, otherwise
 * the event type's entry in {@link EVENT_SEVERITY}; a name no domain declares
 * is 'info'.
 */
export function inferSeverity(type: string, error?: NormalizedError): TelemetrySeverity {
  if (error) return 'error';
  return severityOfType(type) ?? 'info';
}

export function inferErrorSource(domain: RuntimeEventDomain): PlatformErrorSource {
  switch (domain) {
    case 'providers':
      return 'provider';
    case 'tools':
      return 'tool';
    case 'transport':
      return 'transport';
    case 'gate':
    case 'security':
      return 'permission';
    default:
      return 'runtime';
  }
}

export function summarizePayload(type: string, payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return type;
  const record = payload as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof record.provider === 'string') parts.push(`provider=${record.provider}`);
  if (typeof record.model === 'string') parts.push(`model=${record.model}`);
  if (typeof record.tool === 'string') parts.push(`tool=${record.tool}`);
  if (typeof record.callId === 'string') parts.push(`call=${record.callId.slice(0, 12)}`);
  if (typeof record.taskId === 'string') parts.push(`task=${record.taskId.slice(0, 12)}`);
  if (typeof record.agentId === 'string') parts.push(`agent=${record.agentId.slice(0, 12)}`);
  if (typeof record.message === 'string') parts.push(record.message);
  if (typeof record.error === 'string') parts.push(record.error);
  if (typeof record.reason === 'string') parts.push(record.reason);
  if (typeof record.durationMs === 'number') parts.push(`${record.durationMs}ms`);
  if (typeof record.progress === 'number') parts.push(`${record.progress}%`);
  return parts.length > 0 ? `${type} ${parts.join(' ')}` : type;
}

export function normalizePayload(payload: unknown): Record<string, unknown> {
  return typeof payload === 'object' && payload !== null ? { ...(payload as Record<string, unknown>) } : {};
}

export function extractProvider(payload: Record<string, unknown>): string | undefined {
  return typeof payload.provider === 'string' ? payload.provider : undefined;
}

export function extractErrorCandidate(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.error === 'string' && payload.error.trim().length > 0) return payload.error;
  if (typeof payload.message === 'string' && payload.message.trim().length > 0) return payload.message;
  if (typeof payload.reason === 'string' && payload.reason.trim().length > 0) return payload.reason;
  return undefined;
}

/** Whether the event type reports a failure; a name no domain declares is not one. */
export function isErrorEventType(type: string): boolean {
  return severityOfType(type) === 'error';
}

/**
 * Filter metric labels against the allowlist to prevent high-cardinality
 * label injection into metrics backends. Non-allowlisted keys are dropped.
 *
 * Note: full event attribute payloads (for telemetry records) are NOT filtered,
 * this is only applied when building metric instrument labels.
 */
export function filterMetricLabels(labels: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(labels)) {
    if (METRIC_LABEL_ALLOWLIST.has(key)) {
      out[key] = labels[key];
    }
  }
  return out;
}

/**
 * A record's attributes: the envelope's and the ambient correlation ids. The
 * payload is the record's `payload` and is not repeated here.
 */
export function buildAttributes(
  domain: RuntimeEventDomain,
  envelope: RuntimeEventEnvelope<AnyRuntimeEvent['type'], AnyRuntimeEvent>,
): Record<string, unknown> {
  // Merge correlation context so every event emitted from within a
  // correlationCtx.run() scope carries the ambient IDs.
  const ctx = getCorrelationContext();
  return {
    domain,
    eventType: envelope.type,
    source: envelope.source,
    traceId: envelope.traceId,
    sessionId: envelope.sessionId,
    ...(envelope.turnId ? { turnId: envelope.turnId } : {}),
    ...(envelope.agentId ? { agentId: envelope.agentId } : {}),
    ...(envelope.taskId ? { taskId: envelope.taskId } : {}),
    ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
    ...(ctx.runId ? { runId: ctx.runId } : {}),
  };
}

export function buildRecordId(
  domain: RuntimeEventDomain,
  envelope: RuntimeEventEnvelope<AnyRuntimeEvent['type'], AnyRuntimeEvent>,
  seq: number,
): string {
  return `${domain}:${envelope.type}:${envelope.ts}:${seq}`;
}

export function extractRecordSequence(record: TelemetryRecord): number {
  const lastColon = record.id.lastIndexOf(':');
  if (lastColon < 0) return 0;
  const parsed = Number.parseInt(record.id.slice(lastColon + 1), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function buildSpanCursor(span: ReadableSpan): string {
  return `${span.spanContext.traceId}:${span.spanContext.spanId}:${span.endTimeMs}`;
}

export function clampLimit(limit: number | undefined, fallback: number): number {
  return Math.max(1, Math.min(500, Math.floor(limit ?? fallback)));
}

/**
 * The safe view (see event-content.ts): content fields (prompts, chunks, tool
 * arguments and output, bodies, goals, plan titles), as each event type
 * declares them, are withheld; tool, provider, model, ids,
 * statuses, counts and error text are shown with credential-shaped text
 * masked. The raw view (an explicit opt-in) carries everything.
 */
export function sanitizeRecord(record: TelemetryRecord, view: TelemetryViewMode): TelemetryRecord {
  if (view === 'raw') return structuredClone(record);
  return {
    ...record,
    message: safeTelemetryText(record.message),
    payload: projectSafeTelemetryEventPayload(record.type, record.payload),
    attributes: projectSafeTelemetryValue(record.attributes) as Record<string, unknown>,
    ...(record.error ? { error: {
      ...record.error,
      message: safeTelemetryText(record.error.message),
      summary: safeTelemetryText(record.error.summary),
      ...(record.error.hint !== undefined ? { hint: safeTelemetryText(record.error.hint) } : {}),
    } } : {}),
  };
}

export function sanitizeSpan(span: ReadableSpan, view: TelemetryViewMode): ReadableSpan {
  if (view === 'raw') return structuredClone(span);
  return {
    ...span,
    name: safeTelemetryText(span.name),
    status: {
      ...span.status,
      ...(span.status.message !== undefined ? { message: safeTelemetryText(span.status.message) } : {}),
    },
    attributes: projectSafeTelemetryValue(span.attributes) as SpanAttributes,
    events: span.events.map((event) => ({
      ...event,
      name: safeTelemetryText(event.name),
      ...(event.attributes ? { attributes: projectSafeTelemetryValue(event.attributes) as Record<string, AttributeValue> } : {}),
    })),
  };
}

/** A payload's top-level text, number and boolean fields, for the attributes of an OTLP log record. */
function scalarPayloadFields(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return {};
  return Object.fromEntries(Object.entries(payload as Record<string, unknown>)
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'));
}

export function buildListResponse<T>(
  items: readonly T[],
  view: TelemetryViewMode,
  rawAccessible: boolean,
  pageInfo: TelemetryPageInfo,
): TelemetryListResponse<T> {
  return {
    version: 1,
    view,
    rawAccessible,
    items,
    pageInfo,
  };
}

export function toObjectMap(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

function toOtlpSeverityNumber(severity: TelemetrySeverity): number {
  switch (severity) {
    case 'debug':
      return 5;
    case 'warn':
      return 13;
    case 'error':
      return 17;
    case 'info':
    default:
      return 9;
  }
}

export function buildOtlpTraceDocumentFromSpans(
  spans: readonly ReadableSpan[],
  serviceName = SERVICE_NAME,
): Record<string, unknown> {
  if (spans.length === 0) return EMPTY_TRACE_DOCUMENT;

  const grouped = new Map<string, ReadableSpan[]>();
  for (const span of spans) {
    const scope = span.instrumentationScope || SERVICE_NAME;
    const bucket = grouped.get(scope) ?? [];
    bucket.push(span);
    grouped.set(scope, bucket);
  }

  return {
    resourceSpans: [
      {
        resource: buildResource(serviceName),
        scopeSpans: [...grouped.entries()].map(([scope, scopeSpans]) => ({
          scope: { name: scope },
          spans: scopeSpans.map((span) => ({
            traceId: span.spanContext.traceId,
            spanId: span.spanContext.spanId,
            ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
            name: span.name,
            // OTLP numbers span kinds from 1 (0 is UNSPECIFIED); the in-process constants follow the OTel API, from 0.
            kind: span.kind + 1,
            startTimeUnixNano: msToUnixNanoString(span.startTimeMs),
            endTimeUnixNano: msToUnixNanoString(span.endTimeMs),
            attributes: toOtlpAttributes(span.attributes),
            events: span.events.map((event) => ({
              name: event.name,
              timeUnixNano: msToUnixNanoString(event.timestamp),
              attributes: toOtlpAttributes(event.attributes ?? {}),
            })),
            status: {
              code: span.status.code,
              ...(span.status.message ? { message: span.status.message } : {}),
            },
          })),
        })),
      },
    ],
  };
}

export function buildOtlpLogDocumentFromRecords(records: readonly TelemetryRecord[]): Record<string, unknown> {
  if (records.length === 0) return EMPTY_LOG_DOCUMENT;

  return {
    resourceLogs: [
      {
        resource: buildResource(),
        scopeLogs: [
          {
            scope: { name: `${SERVICE_NAME}/telemetry` },
            logRecords: records.map((record) => ({
              timeUnixNano: msToUnixNanoString(record.timestamp),
              severityNumber: toOtlpSeverityNumber(record.severity),
              severityText: record.severity.toUpperCase(),
              body: { stringValue: record.message },
              traceId: record.traceId,
              attributes: toOtlpAttributes({
                ...scalarPayloadFields(record.payload),
                ...record.attributes,
                telemetryRecordId: record.id,
                severity: record.severity,
                ...(record.error ? {
                  errorCategory: record.error.category,
                  errorSource: record.error.source,
                  ...(record.error.code ? { errorCode: record.error.code } : {}),
                  ...(record.error.statusCode !== undefined ? { errorStatusCode: record.error.statusCode } : {}),
                  ...(record.error.provider ? { errorProvider: record.error.provider } : {}),
                  ...(record.error.operation ? { errorOperation: record.error.operation } : {}),
                  ...(record.error.phase ? { errorPhase: record.error.phase } : {}),
                  ...(record.error.requestId ? { errorRequestId: record.error.requestId } : {}),
                  ...(record.error.providerCode ? { errorProviderCode: record.error.providerCode } : {}),
                } : {}),
              }),
            })),
          },
        ],
      },
    ],
  };
}

export function buildOtlpMetricDocumentFromState(
  state: ReturnType<RuntimeStore['getState']>,
  aggregates: TelemetryAggregates,
  sessionMetrics: Pick<SessionMetrics, 'inputTokens' | 'outputTokens'>,
  /** Metrics posted to the OTLP metrics receiver, latest per name, served as received. */
  ingestedMetrics: readonly Record<string, unknown>[] = [],
): Record<string, unknown> {
  const now = Date.now();
  const nowUnixNano = msToUnixNanoString(now);
  const startedAt = typeof state.session.startedAt === 'number' && Number.isFinite(state.session.startedAt)
    ? state.session.startedAt
    : now;
  const startUnixNano = msToUnixNanoString(startedAt);
  const metrics = [
    {
      name: 'goodvibes.telemetry.events.total',
      description: 'Total telemetry events captured by the GoodVibes telemetry API.',
      unit: '1',
      sum: {
        aggregationTemporality: AGGREGATION_TEMPORALITY_CUMULATIVE,
        isMonotonic: true,
        dataPoints: [
          {
            startTimeUnixNano: startUnixNano,
            timeUnixNano: nowUnixNano,
            asInt: String(aggregates.totalEvents),
          },
        ],
      },
    },
    {
      name: 'goodvibes.telemetry.events.by_domain',
      description: 'Telemetry events grouped by runtime event domain.',
      unit: '1',
      sum: {
        aggregationTemporality: AGGREGATION_TEMPORALITY_CUMULATIVE,
        isMonotonic: true,
        dataPoints: Object.entries(aggregates.byDomain).map(([domain, count]) => ({
          startTimeUnixNano: startUnixNano,
          timeUnixNano: nowUnixNano,
          asInt: String(count),
          attributes: toOtlpAttributes({ domain }),
        })),
      },
    },
    {
      name: 'goodvibes.telemetry.errors.total',
      description: 'Telemetry errors grouped by normalized error category.',
      unit: '1',
      sum: {
        aggregationTemporality: AGGREGATION_TEMPORALITY_CUMULATIVE,
        isMonotonic: true,
        dataPoints: Object.entries(aggregates.errorsByCategory).map(([category, count]) => ({
          startTimeUnixNano: startUnixNano,
          timeUnixNano: nowUnixNano,
          asInt: String(count),
          attributes: toOtlpAttributes({ category }),
        })),
      },
    },
    {
      name: 'goodvibes.telemetry.spans.total',
      description: 'Total spans recorded by the GoodVibes telemetry API since it started.',
      unit: '1',
      sum: {
        aggregationTemporality: AGGREGATION_TEMPORALITY_CUMULATIVE,
        isMonotonic: true,
        dataPoints: [
          {
            startTimeUnixNano: startUnixNano,
            timeUnixNano: nowUnixNano,
            asInt: String(aggregates.totalSpans),
          },
        ],
      },
    },
    {
      name: 'goodvibes.runtime.tasks.active',
      description: 'Currently active runtime tasks.',
      unit: '1',
      gauge: {
        dataPoints: [
          {
            timeUnixNano: nowUnixNano,
            asInt: String(state.tasks.runningIds.length),
          },
        ],
      },
    },
    {
      name: 'goodvibes.runtime.agents.active',
      description: 'Currently active runtime agents.',
      unit: '1',
      gauge: {
        dataPoints: [
          {
            timeUnixNano: nowUnixNano,
            asInt: String(state.agents.activeAgentIds.length),
          },
        ],
      },
    },
    {
      name: 'goodvibes.session.tokens',
      description: 'Tokens the foreground session has used, by direction.',
      unit: '1',
      sum: {
        aggregationTemporality: AGGREGATION_TEMPORALITY_CUMULATIVE,
        isMonotonic: true,
        dataPoints: [
          {
            startTimeUnixNano: startUnixNano,
            timeUnixNano: nowUnixNano,
            asInt: String(sessionMetrics.inputTokens),
            attributes: toOtlpAttributes({ direction: 'input' }),
          },
          {
            startTimeUnixNano: startUnixNano,
            timeUnixNano: nowUnixNano,
            asInt: String(sessionMetrics.outputTokens),
            attributes: toOtlpAttributes({ direction: 'output' }),
          },
        ],
      },
    },
  ];

  return {
    resourceMetrics: [
      {
        resource: buildResource(),
        scopeMetrics: [
          {
            scope: { name: `${SERVICE_NAME}/telemetry` },
            metrics,
          },
          ...(ingestedMetrics.length > 0 ? [{ scope: { name: 'otlp-ingest' }, metrics: ingestedMetrics }] : []),
        ],
      },
    ],
  };
}
