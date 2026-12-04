/**
 * User-owned outbound OTLP/HTTP JSON `v1/logs` exporter.
 *
 * Strictly opt-in: never ships any default or creator endpoint. Sends redacted
 * structured runtime log records ONLY to a collector endpoint explicitly
 * configured by the user, correlated with active W3C `traceId` / `spanId` when
 * emitted inside an active span.
 *
 * Non-blocking and non-recursive: exporter diagnostics and outbound OTLP HTTP
 * log records are never re-exported.
 */
import { VERSION } from '../../../version.js';
import { redactCardShapes } from '../../../security/card-shapes.js';
import { redactDiagnosticText, redactActivityLogValue } from '../../../utils/redaction.js';
import type { StructuredLogRecord } from '../../../utils/logger.js';
import { getActiveTraceContext } from '../trace-context.js';
import { toOtlpAttributes } from '../api-helpers.js';

export interface OtlpLogRecordEntry {
  readonly timeUnixNano: string;
  readonly observedTimeUnixNano: string;
  readonly severityNumber: number;
  readonly severityText: string;
  readonly body: { readonly stringValue: string };
  readonly attributes: readonly { readonly key: string; readonly value: Record<string, unknown> }[];
  readonly traceId?: string | undefined;
  readonly spanId?: string | undefined;
}

export interface OtlpLogsDocument {
  readonly resourceLogs: readonly {
    readonly resource: {
      readonly attributes: readonly { readonly key: string; readonly value: { readonly stringValue: string } }[];
    };
    readonly scopeLogs: readonly {
      readonly scope: { readonly name: string; readonly version: string };
      readonly logRecords: readonly OtlpLogRecordEntry[];
    }[];
  }[];
}

export interface OtlpLogExporterOptions {
  /** User-configured OTLP collector URL (base URL or full `/v1/logs` URL). */
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly serviceName?: string | undefined;
  readonly batchSize?: number | undefined;
  readonly flushIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBuffered?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

const DEFAULT_LOG_BATCH_SIZE = 64;
const DEFAULT_LOG_FLUSH_INTERVAL_MS = 3_000;
const DEFAULT_LOG_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_BUFFERED_LOGS = 512;

/** Derive an OTLP/HTTP JSON `v1/logs` endpoint from a base collector URL or traces/metrics URL. */
export function deriveOtlpLogsEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  if (/\/v1\/logs$/i.test(trimmed)) return trimmed;
  if (/\/v1\/(?:traces|metrics)$/i.test(trimmed)) {
    return trimmed.replace(/\/v1\/(?:traces|metrics)$/i, '/v1/logs');
  }
  return `${trimmed}/v1/logs`;
}

function severityNumberOf(level: StructuredLogRecord['level']): number {
  switch (level) {
    case 'DEBUG': return 5;
    case 'INFO': return 9;
    case 'WARN': return 13;
    case 'ERROR': return 17;
  }
}

function msToUnixNano(ms: number): string {
  if (!Number.isFinite(ms)) return '0';
  return (BigInt(Math.max(0, Math.round(ms))) * 1_000_000n).toString();
}

/** Build an OTLP/HTTP JSON `v1/logs` document from redacted structured log records. */
export function buildOtlpLogsDocument(
  records: readonly (StructuredLogRecord & { readonly traceId?: string | undefined; readonly spanId?: string | undefined })[],
  serviceName = 'goodvibes',
): OtlpLogsDocument {
  const logRecords: OtlpLogRecordEntry[] = records.map((rec) => {
    const timeUnixNano = msToUnixNano(rec.timestampMs);
    const safeBody = redactDiagnosticText(redactCardShapes(rec.message), { anonymize: false });
    const safeData = rec.data ? (redactActivityLogValue(rec.data) as Record<string, unknown>) : {};
    return {
      timeUnixNano,
      observedTimeUnixNano: timeUnixNano,
      severityNumber: severityNumberOf(rec.level),
      severityText: rec.level,
      body: { stringValue: safeBody },
      attributes: toOtlpAttributes(safeData),
      ...(rec.traceId ? { traceId: rec.traceId } : {}),
      ...(rec.spanId ? { spanId: rec.spanId } : {}),
    };
  });

  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: serviceName } },
            { key: 'service.version', value: { stringValue: VERSION } },
          ],
        },
        scopeLogs: [
          {
            scope: { name: 'goodvibes-platform', version: VERSION },
            logRecords,
          },
        ],
      },
    ],
  };
}

/**
 * Non-blocking, batched, redacted OTLP/HTTP JSON `v1/logs` exporter.
 * Uses direct `fetch` (never `instrumentedFetch` or `logger`) so it can never
 * recurse on its own transport activity or failures.
 */
export class OtlpLogExporter {
  readonly endpoint: string;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly serviceName: string;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly maxBuffered: number;
  private readonly fetchImpl: typeof fetch;
  private readonly pending: Array<StructuredLogRecord & { readonly traceId?: string | undefined; readonly spanId?: string | undefined }> = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> = Promise.resolve();
  private closed = false;
  private exportingNow = false;

  constructor(options: OtlpLogExporterOptions) {
    this.endpoint = deriveOtlpLogsEndpoint(options.endpoint);
    this.headers = options.headers ?? {};
    this.serviceName = options.serviceName ?? 'goodvibes';
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_LOG_BATCH_SIZE);
    this.flushIntervalMs = Math.max(100, options.flushIntervalMs ?? DEFAULT_LOG_FLUSH_INTERVAL_MS);
    this.timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_LOG_TIMEOUT_MS);
    this.maxBuffered = Math.max(this.batchSize, options.maxBuffered ?? DEFAULT_MAX_BUFFERED_LOGS);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Accept one redacted structured log record from `ActivityLogger.addSink`. */
  record(entry: StructuredLogRecord): void {
    if (this.closed || this.exportingNow) return;
    // Skip OTLP exporter self-diagnostics and OUTBOUND_HTTP records targeting the collector.
    if (entry.message.startsWith('[Otlp') || entry.message.startsWith('[telemetry]')) return;
    if (entry.message === 'OUTBOUND_HTTP' && typeof entry.data?.['url'] === 'string') {
      const targetUrl = entry.data['url'];
      if (targetUrl.includes('/v1/traces') || targetUrl.includes('/v1/metrics') || targetUrl.includes('/v1/logs')) {
        return;
      }
    }
    const active = getActiveTraceContext();
    this.pending.push({
      ...entry,
      ...(active ? { traceId: active.traceId, spanId: active.spanId } : {}),
    });
    if (this.pending.length > this.maxBuffered) {
      this.pending.splice(0, this.pending.length - this.maxBuffered);
    }
    if (this.pending.length >= this.batchSize) {
      void this.flush();
    } else {
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined || this.closed || this.pending.length === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.pending.length === 0) {
      await this.inFlight;
      return;
    }
    const batch = this.pending.splice(0, this.pending.length);
    const send = this.inFlight.then(() => this.postBatch(batch));
    this.inFlight = send.catch(() => {});
    await send;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await this.flush();
  }

  private async postBatch(
    batch: readonly (StructuredLogRecord & { readonly traceId?: string | undefined; readonly spanId?: string | undefined })[],
  ): Promise<void> {
    if (batch.length === 0 || this.endpoint.length === 0) return;
    const doc = buildOtlpLogsDocument(batch, this.serviceName);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    this.exportingNow = true;
    try {
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.headers,
        },
        body: JSON.stringify(doc),
        signal: controller.signal,
      });
      if (res.body !== null) {
        try { await res.body.cancel(); } catch { /* ignore body cancel errors */ }
      }
    } catch {
      // Never throw or log back into ActivityLogger (prevents infinite recursion).
    } finally {
      this.exportingNow = false;
      clearTimeout(timer);
    }
  }
}
