import type { RuntimeEventDomain } from '../events/index.js';
import type { TelemetryRecord, TelemetrySeverity } from './api.js';
import type { AttributeValue, ReadableSpan, SpanAttributes, SpanEvent, SpanKind } from './types.js';
import type { TelemetryTraceIdentities } from './trace-identities.js';
import { SpanKind as SpanKinds, SpanStatusCode } from './types.js';
import { createSpanId } from './api-helpers.js';

interface IngestTelemetryBaseInput {
  readonly payload: Record<string, unknown>;
  readonly traceIdentities: TelemetryTraceIdentities;
  readonly appendRecord: (record: TelemetryRecord) => void;
  readonly recordEvent: (type: string, record: TelemetryRecord) => void;
  readonly nextSequence: () => number;
}

/**
 * Each OTLP log record becomes one telemetry record that reads as the log did:
 * its severity, time and body are the record's, so an ingested error log is in
 * the errors list and the severity filter finds it.
 */
export function ingestExternalTelemetryLogs(input: IngestTelemetryBaseInput): void {
  const resourceLogs = Array.isArray(input.payload['resourceLogs']) ? input.payload['resourceLogs'] as unknown[] : [];
  for (const resource of resourceLogs) {
    const serviceName = fromOtlpAttributes(objectRecord(objectRecord(resource)['resource'])['attributes'])['service.name'];
    const scopeLogs = listNestedArray(resource, 'scopeLogs');
    for (const scope of scopeLogs) {
      const logRecords = listNestedArray(scope, 'logRecords');
      for (const logRecord of logRecords) {
        const entry = objectRecord(logRecord);
        const severity = severityFromOtlp(entry['severityNumber'], entry['severityText']);
        const timestamp = parseUnixNanoToMs(entry['timeUnixNano']) ?? parseUnixNanoToMs(entry['observedTimeUnixNano']) ?? Date.now();
        const body = fromOtlpBody(entry['body']);
        const attributes: Record<string, unknown> = {
          ...fromOtlpAttributes(entry['attributes']),
          ...(typeof serviceName === 'string' ? { 'service.name': serviceName } : {}),
        };
        input.traceIdentities.capture(typeof entry['traceId'] === 'string' ? entry['traceId'] : undefined, traceId => {
          const record: TelemetryRecord = {
            ...buildIngestedTelemetryRecord('OTLP_LOG_INGEST', entry, input.nextSequence, traceId),
            timestamp,
            severity,
            message: body.length > 0 ? body : `OTLP log${typeof serviceName === 'string' ? ` from ${serviceName}` : ''}`,
            attributes,
          };
          input.appendRecord(record);
          input.recordEvent('OTLP_LOG_INGEST', record);
        });
      }
    }
  }
}

/** OTLP severity numbers: 1-8 trace and debug, 9-12 info, 13-16 warn, 17-24 error and fatal; else the text, else info. */
function severityFromOtlp(severityNumber: unknown, severityText: unknown): TelemetrySeverity {
  if (typeof severityNumber === 'number' && severityNumber >= 1) {
    return severityNumber >= 17 ? 'error' : severityNumber >= 13 ? 'warn' : severityNumber >= 9 ? 'info' : 'debug';
  }
  const text = typeof severityText === 'string' ? severityText.toLowerCase() : '';
  if (text.startsWith('err') || text.startsWith('fatal')) return 'error';
  if (text.startsWith('warn')) return 'warn';
  if (text.startsWith('debug') || text.startsWith('trace')) return 'debug';
  return 'info';
}

/** A log body is an OTLP AnyValue; text is used as it is, anything else as JSON. */
function fromOtlpBody(value: unknown): string {
  const body = objectRecord(value);
  if (typeof body['stringValue'] === 'string') return body['stringValue'];
  const decoded = fromOtlpAnyValue(value);
  if (decoded !== undefined) return String(decoded);
  if (Object.keys(body).length === 0) return '';
  try { return JSON.stringify(body); } catch { return ''; }
}

/** Each OTLP span becomes one span in the trace list; the request body is not kept a second time. */
export function ingestExternalTelemetryTraces(
  input: Pick<IngestTelemetryBaseInput, 'payload' | 'traceIdentities'> & {
    readonly appendSpan: (span: ReadableSpan) => void;
  },
): void {
  const resourceSpans = Array.isArray(input.payload['resourceSpans']) ? input.payload['resourceSpans'] as unknown[] : [];
  for (const resource of resourceSpans) {
    const scopeSpans = listNestedArray(resource, 'scopeSpans');
    for (const scope of scopeSpans) {
      const spans = listNestedArray(scope, 'spans');
      for (const spanPayload of spans) {
        const entry = objectRecord(spanPayload);
        const spanId = typeof entry['spanId'] === 'string' ? entry['spanId'] : createSpanId();
        const name = typeof entry['name'] === 'string' ? entry['name'] : 'otlp.span';
        const startMs = parseUnixNanoToMs(entry['startTimeUnixNano']) ?? Date.now();
        const endMs = parseUnixNanoToMs(entry['endTimeUnixNano']) ?? startMs;
        const parentSpanId = typeof entry['parentSpanId'] === 'string' && entry['parentSpanId'] !== ''
          ? entry['parentSpanId']
          : undefined;
        const status = objectRecord(entry['status']);
        const rawStatusCode = status['code'];
        const statusCode = rawStatusCode === 1 ? SpanStatusCode.OK : rawStatusCode === 2 ? SpanStatusCode.ERROR : SpanStatusCode.UNSET;
        input.traceIdentities.capture(typeof entry['traceId'] === 'string' ? entry['traceId'] : undefined, traceId => input.appendSpan({
          name,
          kind: fromOtlpSpanKind(entry['kind']),
          spanContext: { traceId, spanId, isValid: true },
          ...(parentSpanId !== undefined ? { parentSpanId } : {}),
          startTimeMs: startMs,
          endTimeMs: endMs,
          durationMs: Math.max(0, endMs - startMs),
          attributes: fromOtlpAttributes(entry['attributes']),
          events: listNestedEntries(entry['events']).map((event): SpanEvent => ({
            name: typeof event['name'] === 'string' ? event['name'] : '',
            timestamp: parseUnixNanoToMs(event['timeUnixNano']) ?? startMs,
            attributes: fromOtlpAttributes(event['attributes']),
          })),
          status: {
            code: statusCode,
            ...(typeof status['message'] === 'string' && status['message'] !== '' ? { message: status['message'] } : {}),
          },
          instrumentationScope: 'otlp-ingest',
        }));
      }
    }
  }
}

/**
 * Each OTLP metric that carries data points, as received: its name, unit,
 * description and the one signal (sum, gauge, histogram, ...) holding its
 * points. The telemetry service keeps the latest per name and serves it from
 * the metrics route beside its own.
 */
export function readExternalTelemetryMetrics(payload: Record<string, unknown>): Record<string, unknown>[] {
  const resourceMetrics = Array.isArray(payload['resourceMetrics']) ? payload['resourceMetrics'] as unknown[] : [];
  const found: Record<string, unknown>[] = [];
  for (const resource of resourceMetrics) {
    const scopeMetrics = listNestedArray(resource, 'scopeMetrics');
    for (const scope of scopeMetrics) {
      const metrics = listNestedArray(scope, 'metrics');
      for (const metric of metrics) {
        const metricRecord = objectRecord(metric);
        if (typeof metricRecord['name'] !== 'string' || metricRecord['name'].length === 0) continue;
        for (const signalKey of ['sum', 'gauge', 'histogram', 'exponentialHistogram', 'summary']) {
          const signal = metricRecord[signalKey];
          if (typeof signal !== 'object' || signal === null) continue;
          const sanitizedSignal = sanitizeExternalMetricSignal(signal as Record<string, unknown>);
          if (!sanitizedSignal) continue;
          found.push({
            name: metricRecord['name'],
            ...(typeof metricRecord['description'] === 'string' ? { description: metricRecord['description'] } : {}),
            ...(typeof metricRecord['unit'] === 'string' ? { unit: metricRecord['unit'] } : {}),
            [signalKey]: sanitizedSignal,
          });
          break;
        }
      }
    }
  }
  return found;
}

const MAX_EXTERNAL_METRIC_DEPTH = 16;
const MAX_UNIX_NANO_DIGITS = 30;
const UNSAFE_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const NON_FINITE_NUMERIC_STRINGS: ReadonlySet<string> = new Set(['nan', 'infinity', '+infinity', '-infinity']);

function isNonFiniteNumericValue(value: unknown): boolean {
  if (typeof value === 'number') return !Number.isFinite(value);
  if (typeof value === 'string') return NON_FINITE_NUMERIC_STRINGS.has(value.trim().toLowerCase());
  return false;
}

function isFiniteNumericEntry(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0 || NON_FINITE_NUMERIC_STRINGS.has(trimmed.toLowerCase())) return false;
    return Number.isFinite(Number(trimmed));
  }
  return false;
}

function hasInvalidNumericArray(value: unknown): boolean {
  if (value === undefined) return false;
  if (!Array.isArray(value)) return true;
  return !value.every(isFiniteNumericEntry);
}

function hasInvalidQuantileValues(value: unknown): boolean {
  if (value === undefined) return false;
  if (!Array.isArray(value)) return true;
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return true;
    const rec = entry as Record<string, unknown>;
    if (rec['quantile'] !== undefined && !isFiniteNumericEntry(rec['quantile'])) return true;
    if (rec['value'] !== undefined && !isFiniteNumericEntry(rec['value'])) return true;
  }
  return false;
}

function sanitizeExternalMetricValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_EXTERNAL_METRIC_DEPTH) return undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const sanitized = sanitizeExternalMetricValue(item, depth + 1);
      if (sanitized !== undefined) out.push(sanitized);
    }
    return out;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(record)) {
      if (raw === undefined || UNSAFE_ATTRIBUTE_KEYS.has(key)) continue;
      const sanitized = sanitizeExternalMetricValue(raw, depth + 1);
      if (sanitized !== undefined) out[key] = sanitized;
    }
    return out;
  }
  return value;
}

function sanitizeExternalMetricDataPoint(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  // Reject data points with non-finite numeric values (numbers or JSON string encodings "NaN"/"Infinity"/"-Infinity").
  for (const field of ['asDouble', 'asInt', 'sum', 'min', 'max', 'count', 'zeroCount'] as const) {
    if (isNonFiniteNumericValue(record[field])) return undefined;
  }
  // Reject histogram/summary points whose bucket/bound/quantile arrays contain non-finite values instead of compacting.
  if (hasInvalidNumericArray(record['explicitBounds'])) return undefined;
  if (hasInvalidNumericArray(record['bucketCounts'])) return undefined;
  if (hasInvalidQuantileValues(record['quantileValues'])) return undefined;
  const sanitized = sanitizeExternalMetricValue(record) as Record<string, unknown> | undefined;
  if (!sanitized) return undefined;
  if (Array.isArray(sanitized['attributes'])) {
    sanitized['attributes'] = (sanitized['attributes'] as unknown[]).filter((attr) => {
      if (typeof attr !== 'object' || attr === null) return false;
      const val = (attr as Record<string, unknown>)['value'];
      if (typeof val !== 'object' || val === null) return false;
      return Object.keys(val as Record<string, unknown>).length > 0;
    });
  }
  return sanitized;
}

function sanitizeExternalMetricSignal(signal: Record<string, unknown>): Record<string, unknown> | undefined {
  const rawPoints = signal['dataPoints'];
  if (!Array.isArray(rawPoints) || rawPoints.length === 0) return undefined;
  const dataPoints: Record<string, unknown>[] = [];
  for (const point of rawPoints) {
    const sanitizedPoint = sanitizeExternalMetricDataPoint(point);
    if (sanitizedPoint) dataPoints.push(sanitizedPoint);
  }
  if (dataPoints.length === 0) return undefined;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(signal)) {
    if (key === 'dataPoints' || value === undefined || UNSAFE_ATTRIBUTE_KEYS.has(key)) continue;
    const sanitized = sanitizeExternalMetricValue(value);
    if (sanitized !== undefined) rest[key] = sanitized;
  }
  return { ...rest, dataPoints };
}

function buildIngestedTelemetryRecord(
  type: string,
  payload: Record<string, unknown>,
  nextSequence: () => number,
  traceId: string,
): TelemetryRecord {
  const domain: RuntimeEventDomain = 'ops';
  const now = Date.now();
  const seq = nextSequence();
  return {
    id: `${domain}:${type}:${now}:${seq}`,
    domain,
    type,
    timestamp: now,
    severity: 'info',
    traceId,
    sessionId: '',
    source: 'otlp-ingest',
    message: `OTLP ingest: ${type}`,
    payload,
    attributes: {},
  };
}

/**
 * OTLP/JSON writes 64-bit nanosecond times as decimal strings (a plain number
 * is tolerated); a value that is neither is absent, not zero.
 */
function parseUnixNanoToMs(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.floor(value / 1_000_000) : undefined;
  if (typeof value === 'string' && value.length <= MAX_UNIX_NANO_DIGITS && /^\d+$/.test(value)) {
    const ms = Number(BigInt(value) / 1_000_000n);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

/** OTLP span kinds count from 1 (0 is UNSPECIFIED); the in-process kinds count from 0. */
function fromOtlpSpanKind(value: unknown): SpanKind {
  switch (value) {
    case 3: return SpanKinds.CLIENT;
    case 2: return SpanKinds.SERVER;
    case 4: return SpanKinds.PRODUCER;
    case 5: return SpanKinds.CONSUMER;
    default: return SpanKinds.INTERNAL;
  }
}

const MAX_ANY_VALUE_DEPTH = 32;

export function fromOtlpAnyValue(value: unknown, depth = 0): AttributeValue | undefined {
  if (depth >= MAX_ANY_VALUE_DEPTH) return undefined;
  const any = objectRecord(value);
  if (typeof any['stringValue'] === 'string') return any['stringValue'];
  if (typeof any['boolValue'] === 'boolean') return any['boolValue'];
  if (typeof any['doubleValue'] === 'number') {
    return Number.isFinite(any['doubleValue']) ? any['doubleValue'] : undefined;
  }
  if (typeof any['intValue'] === 'number') {
    return Number.isFinite(any['intValue']) ? any['intValue'] : undefined;
  }
  if (typeof any['intValue'] === 'string' && /^-?\d+$/.test(any['intValue'])) {
    const parsed = Number(any['intValue']);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const values = objectRecord(any['arrayValue'])['values'];
  if (Array.isArray(values)) {
    const items = values.map((entry) => fromOtlpAnyValue(entry, depth + 1));
    if (items.every((item): item is string => typeof item === 'string')) return items;
    if (items.every((item): item is number => typeof item === 'number' && Number.isFinite(item))) return items;
    if (items.every((item): item is boolean => typeof item === 'boolean')) return items;
  }
  return undefined;
}

function fromOtlpAttributes(value: unknown): SpanAttributes {
  const attributes: SpanAttributes = {};
  for (const entry of listNestedEntries(value)) {
    const key = entry['key'];
    if (typeof key !== 'string' || UNSAFE_ATTRIBUTE_KEYS.has(key)) continue;
    const decoded = fromOtlpAnyValue(entry['value']);
    if (decoded !== undefined) attributes[key] = decoded;
  }
  return attributes;
}

function listNestedEntries(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(objectRecord) : [];
}

function listNestedArray(value: unknown, key: string): unknown[] {
  return typeof value === 'object' && value !== null && Array.isArray((value as Record<string, unknown>)[key])
    ? (value as Record<string, unknown>)[key] as unknown[]
    : [];
}

function objectRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}
