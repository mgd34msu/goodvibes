import { randomBytes } from 'node:crypto';
import { redactExportText, redactValue, type ExportRedactionContext } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

export interface OtlpConfig {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly serviceName: string;
  readonly exportIntervalMs: number;
  readonly timeoutMs: number;
  readonly maxQueueSize: number;
  readonly maxRetries: number;
}

export interface ObserveSpanRecord {
  readonly id: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | undefined;
  readonly name: string;
  readonly kind: 'turn' | 'tool' | 'judgment' | 'workflow' | 'system';
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly status: 'ok' | 'error';
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

export interface OtlpStatusSnapshot {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly serviceName: string;
  readonly queuedItems: number;
  readonly enqueuedTotal: number;
  readonly exportedTotal: number;
  readonly failedTotal: number;
  readonly droppedTotal: number;
  readonly lastExportAt?: number | undefined;
  readonly lastError?: string | undefined;
}

export interface OtlpConfigPatch {
  readonly enabled?: boolean | undefined;
  readonly endpoint?: string | undefined;
  readonly serviceName?: string | undefined;
  readonly exportIntervalMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxQueueSize?: number | undefined;
  readonly maxRetries?: number | undefined;
}
interface QueuedExport {
  readonly signal: 'metrics' | 'traces';
  readonly payload: Record<string, unknown>;
}

const SAFE_SPAN_ATTR_KEYS = new Set([
  'session.id',
  'turn.id',
  'driver.id',
  'model',
  'tool.name',
  'tool.risk',
  'status',
  'input.tokens',
  'output.tokens',
  'cache.read_tokens',
  'cost.usd',
  'duration.ms',
  'battery',
  'outcome',
  'error.kind',
]);

export function sanitizeTelemetryAttributes(
  raw: Readonly<Record<string, unknown>> | undefined,
  redactionContextOrSecrets?: ExportRedactionContext | readonly string[],
): Record<string, string | number | boolean> {
  if (!raw) return {};
  const ctx: ExportRedactionContext = Array.isArray(redactionContextOrSecrets)
    ? { secretValues: redactionContextOrSecrets }
    : ((redactionContextOrSecrets as ExportRedactionContext | undefined) ?? {});
  const scrubbed = redactValue(raw, 'export', ctx) as Record<string, unknown>;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(scrubbed)) {
    if (!SAFE_SPAN_ATTR_KEYS.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, 128);
    }
  }
  return out;
}

const W3C_TRACE_ID_RE = /^[0-9a-f]{32}$/i;
const W3C_SPAN_ID_RE = /^[0-9a-f]{16}$/i;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

export function normalizeTraceId(candidate: string | undefined): string | undefined {
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim().toLowerCase();
  if (!W3C_TRACE_ID_RE.test(trimmed) || trimmed === ZERO_TRACE_ID) return undefined;
  return trimmed;
}

export function normalizeSpanId(candidate: string | undefined): string | undefined {
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim().toLowerCase();
  if (!W3C_SPAN_ID_RE.test(trimmed) || trimmed === ZERO_SPAN_ID) return undefined;
  return trimmed;
}

export function generateTraceId(): string {
  let id = randomBytes(16).toString('hex');
  while (id === ZERO_TRACE_ID) id = randomBytes(16).toString('hex');
  return id;
}

export function generateSpanId(): string {
  let id = randomBytes(8).toString('hex');
  while (id === ZERO_SPAN_ID) id = randomBytes(8).toString('hex');
  return id;
}

function toOtlpAttributes(
  attrs: Readonly<Record<string, string | number | boolean>>,
  redactionContext?: ExportRedactionContext,
): Array<Record<string, unknown>> {
  return Object.entries(attrs).map(([key, val]) => {
    if (typeof val === 'boolean') return { key, value: { boolValue: val } };
    if (typeof val === 'number') {
      return Number.isInteger(val)
        ? { key, value: { intValue: String(val) } }
        : { key, value: { doubleValue: val } };
    }
    return { key, value: { stringValue: redactExportText(val, redactionContext).slice(0, 128) } };
  });
}

export function buildOtlpTracesPayload(
  spans: readonly ObserveSpanRecord[],
  serviceName = 'goodvibes-daemon',
  serviceVersion = '4.0.0-alpha.1',
  redactionContext?: ExportRedactionContext,
): Record<string, unknown> {
  const safeServiceName = redactExportText(serviceName, redactionContext).slice(0, 128);
  const safeServiceVersion = redactExportText(serviceVersion, redactionContext).slice(0, 128);
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: safeServiceName } },
            { key: 'service.version', value: { stringValue: safeServiceVersion } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'goodvibes.observe' },
            spans: spans.map((sp) => {
              const parentSpanId = normalizeSpanId(sp.parentSpanId);
              return {
                traceId: normalizeTraceId(sp.traceId) ?? generateTraceId(),
                spanId: normalizeSpanId(sp.spanId) ?? generateSpanId(),
                ...(parentSpanId ? { parentSpanId } : {}),
                name: redactExportText(sp.name, redactionContext).slice(0, 128),
                kind: 1,
                startTimeUnixNano: `${Math.max(0, Math.floor(sp.startTimeMs))}000000`,
                endTimeUnixNano: `${Math.max(0, Math.floor(sp.endTimeMs))}000000`,
                attributes: toOtlpAttributes(sp.attributes, redactionContext),
                status: { code: sp.status === 'ok' ? 1 : 2 },
              };
            }),
          },
        ],
      },
    ],
  };
}

export interface OtlpDeltaMetricsParams {
  readonly startMs: number;
  readonly endMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

export function buildOtlpDeltaMetricsPayload(
  params: OtlpDeltaMetricsParams,
  serviceName = 'goodvibes-daemon',
  serviceVersion = '4.0.0-alpha.1',
  redactionContext?: ExportRedactionContext,
): Record<string, unknown> {
  const startNano = `${Math.max(0, Math.floor(params.startMs))}000000`;
  const endNano = `${Math.max(Math.floor(params.startMs), Math.floor(params.endMs))}000000`;
  const safeServiceName = redactExportText(serviceName, redactionContext).slice(0, 128);
  const safeServiceVersion = redactExportText(serviceVersion, redactionContext).slice(0, 128);
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: safeServiceName } },
            { key: 'service.version', value: { stringValue: safeServiceVersion } },
          ],
        },
        scopeMetrics: [
          {
            scope: { name: 'goodvibes.observe' },
            metrics: [
              {
                name: 'goodvibes.tokens.input',
                sum: {
                  aggregationTemporality: 1, // AGGREGATION_TEMPORALITY_DELTA (rolling window / per-turn delta)
                  isMonotonic: true,
                  dataPoints: [{ startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(params.inputTokens) }],
                },
              },
              {
                name: 'goodvibes.tokens.output',
                sum: {
                  aggregationTemporality: 1, // AGGREGATION_TEMPORALITY_DELTA
                  isMonotonic: true,
                  dataPoints: [{ startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(params.outputTokens) }],
                },
              },
              {
                name: 'goodvibes.cost.usd',
                gauge: {
                  dataPoints: [{ timeUnixNano: endNano, asDouble: params.costUsd }],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

function normalizeSafeOtlpEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const safe = assertSafeServiceBaseUrl(trimmed, 'OTLP collector endpoint');
  const parsed = new URL(safe);
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

function resolveOtlpSignalUrl(endpoint: string, signal: 'metrics' | 'traces'): string {
  const base = endpoint.replace(/\/+$/, '');
  if (base.endsWith(`/v1/${signal}`)) return base;
  if (base.endsWith('/v1/metrics') || base.endsWith('/v1/traces')) {
    return `${base.slice(0, base.lastIndexOf('/v1/'))}/v1/${signal}`;
  }
  return `${base}/v1/${signal}`;
}

export class OtlpExporter {
  private config: OtlpConfig;
  private readonly queue: QueuedExport[] = [];
  private enqueuedTotal = 0;
  private exportedTotal = 0;
  private failedTotal = 0;
  private droppedTotal = 0;
  private lastExportAt: number | undefined;
  private lastError: string | undefined;
  private flushing = false;
  private disposed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopController: AbortController | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly getAuthHeader?: (() => string | undefined) | undefined;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;

  constructor(options?: {
    readonly config?: Partial<OtlpConfig> | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly getAuthHeader?: (() => string | undefined) | undefined;
    readonly sleepImpl?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
  }) {
    const initialEndpoint = options?.config?.endpoint ? normalizeSafeOtlpEndpoint(options.config.endpoint) : '';
    this.config = {
      enabled: options?.config?.enabled ?? false,
      endpoint: initialEndpoint,
      serviceName: options?.config?.serviceName ?? 'goodvibes-daemon',
      exportIntervalMs: Math.max(1_000, options?.config?.exportIntervalMs ?? 30_000),
      timeoutMs: Math.max(500, Math.min(options?.config?.timeoutMs ?? 10_000, 60_000)),
      maxQueueSize: Math.max(10, Math.min(options?.config?.maxQueueSize ?? 200, 2_000)),
      maxRetries: Math.max(0, Math.min(options?.config?.maxRetries ?? 2, 5)),
    };
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.getAuthHeader = options?.getAuthHeader;
    this.dnsLookupFn = options?.dnsLookupFn;
    this.sleepImpl = options?.sleepImpl ?? ((ms, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('OTLP exporter stopped'));
        return;
      }
      const t = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      (t as unknown as { unref?: () => void }).unref?.();
      const onAbort = (): void => {
        clearTimeout(t);
        reject(new Error('OTLP exporter stopped'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    }));
  }

  configure(patch: OtlpConfigPatch): OtlpConfig {
    const endpoint = patch.endpoint !== undefined
      ? normalizeSafeOtlpEndpoint(patch.endpoint)
      : this.config.endpoint;
    this.config = {
      enabled: patch.enabled ?? this.config.enabled,
      endpoint,
      serviceName: patch.serviceName ?? this.config.serviceName,
      exportIntervalMs: Math.max(1_000, patch.exportIntervalMs ?? this.config.exportIntervalMs),
      timeoutMs: Math.max(500, Math.min(patch.timeoutMs ?? this.config.timeoutMs, 60_000)),
      maxQueueSize: Math.max(10, Math.min(patch.maxQueueSize ?? this.config.maxQueueSize, 2_000)),
      maxRetries: Math.max(0, Math.min(patch.maxRetries ?? this.config.maxRetries, 5)),
    };
    return this.config;
  }

  getConfig(): OtlpConfig {
    return this.config;
  }

  enqueue(signal: 'metrics' | 'traces', payload: Record<string, unknown>): boolean {
    if (this.disposed || !this.config.enabled || !this.config.endpoint) return false;
    if (this.queue.length >= this.config.maxQueueSize) {
      this.droppedTotal += 1;
      return false;
    }
    this.queue.push({ signal, payload });
    this.enqueuedTotal += 1;
    return true;
  }

  private async postItem(item: QueuedExport, stopSignal?: AbortSignal): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const targetUrl = resolveOtlpSignalUrl(this.config.endpoint, item.signal);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const auth = this.getAuthHeader?.();
    if (auth) headers['Authorization'] = auth;

    let lastErr = 'Unknown OTLP export error';
    const attempts = this.config.maxRetries + 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (stopSignal?.aborted) {
        return { ok: false, error: 'OTLP exporter stopped' };
      }
      // Re-validate DNS/SSRF on EVERY retry attempt and pin sockets to validated IPs to prevent DNS rebinding
      let dest;
      try {
        dest = await resolveSafeServiceDestination(targetUrl, 'OTLP collector endpoint', {
          ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
        });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      try {
        const timeoutSig = AbortSignal.timeout(this.config.timeoutMs);
        const combinedSignal = stopSignal ? AbortSignal.any([timeoutSig, stopSignal]) : timeoutSig;
        const body = JSON.stringify(item.payload);
        const res = this.fetchImpl === fetch && dest.addresses.length > 0
          ? await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
              method: 'POST',
              headers,
              body,
              signal: combinedSignal,
            })
          : await this.fetchImpl(targetUrl, {
              method: 'POST',
              headers,
              body,
              redirect: 'error',
              signal: combinedSignal,
            });
        // Discard response body without buffering unbounded payloads into RAM
        try { await res.body?.cancel(); } catch { /* ignore */ }
        if (res.status >= 300 && res.status < 400) {
          return { ok: false, error: 'OTLP collector redirects are not allowed' };
        }
        if (res.ok) return { ok: true };
        lastErr = `OTLP HTTP ${res.status}`;
        if (res.status < 500 && res.status !== 429) {
          return { ok: false, error: lastErr };
        }
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
      if (attempt < attempts - 1) {
        try {
          await this.sleepImpl(Math.min(200 * (2 ** attempt), 2_000), stopSignal);
        } catch {
          return { ok: false, error: 'OTLP exporter stopped' };
        }
      }
    }
    return { ok: false, error: lastErr };
  }

  async flush(): Promise<{ readonly exported: number; readonly failed: number }> {
    if (this.disposed || this.flushing || !this.config.enabled || !this.config.endpoint) {
      return { exported: 0, failed: 0 };
    }
    this.flushing = true;
    const ctrl = this.stopController ?? new AbortController();
    this.stopController = ctrl;
    let exported = 0;
    let failed = 0;
    try {
      while (this.queue.length > 0 && !ctrl.signal.aborted && !this.disposed) {
        const item = this.queue.shift()!;
        const res = await this.postItem(item, ctrl.signal);
        if (this.disposed || ctrl.signal.aborted) break;
        if (res.ok) {
          exported += 1;
          this.exportedTotal += 1;
          this.lastExportAt = Date.now();
          this.lastError = undefined;
        } else {
          failed += 1;
          this.failedTotal += 1;
          this.lastError = res.error;
        }
      }
    } finally {
      this.flushing = false;
    }
    return { exported, failed };
  }

  start(): void {
    if (this.disposed) return;
    this.stop();
    if (!this.config.enabled || !this.config.endpoint) return;
    this.stopController = new AbortController();
    this.timer = setInterval(() => {
      void this.flush().catch(() => {});
    }, this.config.exportIntervalMs);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.stopController) {
      try { this.stopController.abort(); } catch { /* ignore */ }
      this.stopController = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.queue.length = 0;
  }

  status(): OtlpStatusSnapshot {
    return {
      enabled: this.config.enabled,
      endpoint: this.config.endpoint,
      serviceName: this.config.serviceName,
      queuedItems: this.queue.length,
      enqueuedTotal: this.enqueuedTotal,
      exportedTotal: this.exportedTotal,
      failedTotal: this.failedTotal,
      droppedTotal: this.droppedTotal,
      ...(this.lastExportAt !== undefined ? { lastExportAt: this.lastExportAt } : {}),
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    };
  }
}
