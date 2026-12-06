/**
 * User-owned outbound OTLP/HTTP JSON `v1/logs` exporter.
 *
 * Strictly opt-in: never ships any default or creator endpoint. Sends redacted
 * structured runtime log records ONLY to a collector endpoint explicitly
 * configured by the user, correlated with active W3C `traceId` / `spanId` when
 * emitted inside an active span.
 *
 * Non-blocking, bounded, and non-recursive: uses AsyncLocalStorage re-entrancy
 * scoping (so concurrent process logs are never dropped while a POST is in flight),
 * keeps pending logs inside a bounded buffer while draining one batch at a time,
 * redacts credentials, card shapes, OS username/home paths, and content fields,
 * and enforces a bounded shutdown drain timeout.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { VERSION } from '../../../version.js';
import { redactCardShapes } from '../../../security/card-shapes.js';
import { redactDiagnosticText, redactStructuredData } from '../../../utils/redaction.js';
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
  /** When true, treat `endpoint` as the exact target URL verbatim without appending `/v1/logs`. */
  readonly exactEndpoint?: boolean | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly serviceName?: string | undefined;
  readonly batchSize?: number | undefined;
  readonly flushIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly drainTimeoutMs?: number | undefined;
  readonly maxBuffered?: number | undefined;
  /** Optional sanitized collector URL prefixes to skip if echoed in OUTBOUND_HTTP logs. */
  readonly collectorUrlPrefixes?: readonly string[] | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

const DEFAULT_LOG_BATCH_SIZE = 64;
const DEFAULT_LOG_FLUSH_INTERVAL_MS = 3_000;
const DEFAULT_LOG_TIMEOUT_MS = 8_000;
const DEFAULT_LOG_DRAIN_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BUFFERED_LOGS = 512;

const exportReentrancyScope = new AsyncLocalStorage<boolean>();

/**
 * Derive an OTLP/HTTP JSON signal endpoint (`/v1/traces`, `/v1/metrics`, `/v1/logs`)
 * from a base collector URL or another signal URL while preserving query strings and
 * fragments. Returns `''` for empty/whitespace input.
 */
export function deriveOtlpSignalEndpoint(
  endpoint: string,
  signal: 'traces' | 'metrics' | 'logs',
): string {
  const trimmed = endpoint.trim();
  if (trimmed.length === 0) return '';
  try {
    const parsed = new URL(trimmed);
    const cleanedPath = parsed.pathname
      .replace(/\/+$/, '')
      .replace(/\/v1\/(?:traces|metrics|logs)$/i, '');
    parsed.pathname = `${cleanedPath}/v1/${signal}`;
    return parsed.toString();
  } catch {
    const cleaned = trimmed
      .replace(/\/+$/, '')
      .replace(/\/v1\/(?:traces|metrics|logs)$/i, '');
    return `${cleaned}/v1/${signal}`;
  }
}

/** Derive an OTLP/HTTP JSON `v1/logs` endpoint from a base collector URL or traces/metrics URL. */
export function deriveOtlpLogsEndpoint(endpoint: string): string {
  return deriveOtlpSignalEndpoint(endpoint, 'logs');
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

/**
 * Run `fn` inside the OTLP log export suppression scope so collector self-traffic
 * (such as `OUTBOUND_HTTP` logs from `OtlpExporter` / `OtlpMetricsExporter`) never
 * echoes back into `OtlpLogExporter`.
 */
export function runWithoutOtlpLogExport<T>(fn: () => T): T {
  return exportReentrancyScope.run(true, fn);
}

function scrubCardShapesRecursive(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > 8) return '[REDACTED]';
  if (typeof value === 'string') return redactCardShapes(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => scrubCardShapesRecursive(item, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, redactCardShapes(k), {
        value: scrubCardShapesRecursive(v, depth + 1, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function normalizedOriginPath(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Build an OTLP/HTTP JSON `v1/logs` document from redacted structured log records.
 * Applies strict outbound redaction: masks credentials, card shapes, OS username/home
 * paths (`anonymize: true`), and raw content fields (`prompt`, `response`, `stdout`,
 * `stderr`, `body`, `arguments`, `output`, `text`, etc.).
 */
export function buildOtlpLogsDocument(
  records: readonly (StructuredLogRecord & { readonly traceId?: string | undefined; readonly spanId?: string | undefined })[],
  serviceName = 'goodvibes',
): OtlpLogsDocument {
  const logRecords: OtlpLogRecordEntry[] = records.map((rec) => {
    const timeUnixNano = msToUnixNano(rec.timestampMs);
    const rawMessage = typeof rec.message === 'string' ? rec.message : String(rec.message ?? '');
    const safeBody = redactDiagnosticText(redactCardShapes(rawMessage));
    const redactedData = rec.data
      ? scrubCardShapesRecursive(redactStructuredData(rec.data))
      : undefined;
    const safeData = redactedData !== null && typeof redactedData === 'object' && !Array.isArray(redactedData)
      ? (redactedData as Record<string, unknown>)
      : {};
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

type BufferedLogRecord = StructuredLogRecord & {
  readonly traceId?: string | undefined;
  readonly spanId?: string | undefined;
};

/**
 * Non-blocking, bounded, redacted OTLP/HTTP JSON `v1/logs` exporter.
 * Uses direct `fetch` inside an `AsyncLocalStorage` re-entrancy scope so
 * unrelated concurrent logs are never dropped while an export POST is in flight.
 */
export class OtlpLogExporter {
  readonly endpoint: string;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly serviceName: string;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly drainTimeoutMs: number;
  private readonly maxBuffered: number;
  private readonly collectorPrefixes: readonly string[];
  private readonly fetchImpl: typeof fetch;
  private readonly pending: BufferedLogRecord[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private drainPromise: Promise<void> | null = null;
  private activeController: AbortController | null = null;
  private closed = false;

  constructor(options: OtlpLogExporterOptions) {
    this.endpoint = options.exactEndpoint === true
      ? options.endpoint.trim()
      : deriveOtlpLogsEndpoint(options.endpoint);
    this.headers = options.headers ?? {};
    this.serviceName = options.serviceName ?? 'goodvibes';
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_LOG_BATCH_SIZE);
    this.flushIntervalMs = Math.max(100, options.flushIntervalMs ?? DEFAULT_LOG_FLUSH_INTERVAL_MS);
    this.timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_LOG_TIMEOUT_MS);
    this.drainTimeoutMs = Math.max(250, options.drainTimeoutMs ?? DEFAULT_LOG_DRAIN_TIMEOUT_MS);
    this.maxBuffered = Math.max(this.batchSize, options.maxBuffered ?? DEFAULT_MAX_BUFFERED_LOGS);
    const prefixes = new Set<string>();
    const ownPrefix = normalizedOriginPath(this.endpoint);
    if (ownPrefix) prefixes.add(ownPrefix);
    for (const extra of options.collectorUrlPrefixes ?? []) {
      const normalized = normalizedOriginPath(extra);
      if (normalized) prefixes.add(normalized);
    }
    this.collectorPrefixes = [...prefixes];
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Accept one redacted structured log record from `ActivityLogger.addSink`. */
  record(entry: StructuredLogRecord): void {
    if (this.closed || exportReentrancyScope.getStore() === true) return;
    // Skip OTLP/ExportQueue/decision-otlp self-diagnostics and OUTBOUND_HTTP records targeting the collector.
    if (
      entry.message.startsWith('[Otlp')
      || entry.message.startsWith('[telemetry]')
      || entry.message.startsWith('[ExportQueue]')
      || entry.message.startsWith('[decision-otlp]')
    ) {
      return;
    }
    if (entry.message === 'OUTBOUND_HTTP' && typeof entry.data?.['url'] === 'string') {
      const lowerUrl = entry.data['url'].toLowerCase();
      if (
        lowerUrl.includes('/v1/traces')
        || lowerUrl.includes('/v1/metrics')
        || lowerUrl.includes('/v1/logs')
        || this.collectorPrefixes.some((prefix) => lowerUrl.startsWith(prefix))
      ) {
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
      void this.ensureDraining();
    } else {
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined || this.closed || this.pending.length === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.ensureDraining();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private ensureDraining(): Promise<void> {
    if (this.drainPromise !== null) return this.drainPromise;
    this.drainPromise = (async () => {
      try {
        while (this.pending.length > 0) {
          const batch = this.pending.splice(0, this.batchSize);
          await this.postBatch(batch);
        }
      } finally {
        this.drainPromise = null;
        if (!this.closed && this.pending.length > 0) {
          this.scheduleFlush();
        }
      }
    })();
    return this.drainPromise;
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.pending.length === 0 && this.drainPromise === null) return;
    await this.ensureDraining();
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.pending.length === 0 && this.drainPromise === null) return;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const drain = this.ensureDraining();
    const timeout = new Promise<void>((resolve) => {
      deadlineTimer = setTimeout(() => {
        // Bound shutdown: drop remaining unsent logs and abort any hung in-flight POST.
        this.pending.length = 0;
        this.activeController?.abort();
        resolve();
      }, this.drainTimeoutMs);
      deadlineTimer.unref?.();
    });
    try {
      await Promise.race([drain, timeout]);
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    }
  }

  private async postBatch(batch: readonly BufferedLogRecord[]): Promise<void> {
    if (batch.length === 0 || this.endpoint.length === 0) return;
    const controller = new AbortController();
    this.activeController = controller;
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    try {
      const doc = buildOtlpLogsDocument(batch, this.serviceName);
      const res = await exportReentrancyScope.run(true, () =>
        this.fetchImpl(this.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...this.headers,
          },
          body: JSON.stringify(doc),
          redirect: 'manual',
          signal: controller.signal,
        }),
      );
      if (res.body !== null) {
        try { await res.body.cancel(); } catch { /* ignore body cancel errors */ }
      }
    } catch {
      // Never throw or log back into ActivityLogger (prevents infinite recursion).
    } finally {
      if (this.activeController === controller) this.activeController = null;
      clearTimeout(timer);
    }
  }
}
