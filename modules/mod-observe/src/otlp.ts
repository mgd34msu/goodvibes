import { randomBytes } from 'node:crypto';
import { cantBeRead, firstChars, hasLineBreak, notEncrypted } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { redactLocalText, redactLogText, redactValue, type ExportRedactionContext } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { unrefTimer } from '@goodvibes/contracts';

/** The name of the secret that is sent as the Authorization header. */
export const OTLP_HEADER_KEY = 'OTEL_EXPORTER_OTLP_AUTH_HEADER';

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
  /** The address that the saved Authorization header is for. Missing when none is saved. */
  readonly headerIsFor?: string | undefined;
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
  const scrubbed = redactValue(raw, 'log', ctx) as Record<string, unknown>;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(scrubbed)) {
    if (!SAFE_SPAN_ATTR_KEYS.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    } else if (typeof v === 'string') {
      out[k] = firstChars(v, 128);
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
    return { key, value: { stringValue: firstChars(redactLogText(val, redactionContext), 128) } };
  });
}

// Maximum epoch milliseconds representable as unsigned 64-bit nanoseconds
// (uint64 max = 18_446_744_073_709_551_615 ns -> 18_446_744_073_709 ms).
const MAX_OTLP_EPOCH_MS = 18_446_744_073_709;
const MAX_OTLP_EXPORT_INTERVAL_MS = 3_600_000;

function clampFiniteEpochMs(value: number, fallbackMs: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallbackMs;
  return Math.max(0, Math.min(MAX_OTLP_EPOCH_MS, Math.floor(value)));
}

function formatEpochMsAsUnixNano(epochMs: number): string {
  if (epochMs <= 0) return '0';
  return (BigInt(epochMs) * 1_000_000n).toString();
}

function clampFiniteIntRange(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function clampFiniteInt(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value)));
}

function clampFiniteNonNegDouble(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

export function buildOtlpTracesPayload(
  spans: readonly ObserveSpanRecord[],
  serviceName = 'goodvibes-daemon',
  serviceVersion = GOODVIBES_VERSION,
  redactionContext?: ExportRedactionContext,
): Record<string, unknown> {
  const safeServiceName = redactLogText(serviceName, redactionContext).slice(0, 128);
  const safeServiceVersion = redactLogText(serviceVersion, redactionContext).slice(0, 128);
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
              const fallbackNow = Date.now();
              const startClamped = clampFiniteEpochMs(sp.startTimeMs, fallbackNow);
              const endClamped = Math.max(startClamped, clampFiniteEpochMs(sp.endTimeMs, startClamped));
              return {
                traceId: normalizeTraceId(sp.traceId) ?? generateTraceId(),
                spanId: normalizeSpanId(sp.spanId) ?? generateSpanId(),
                ...(parentSpanId ? { parentSpanId } : {}),
                name: firstChars(redactLogText(sp.name, redactionContext), 128),
                kind: 1,
                startTimeUnixNano: formatEpochMsAsUnixNano(startClamped),
                endTimeUnixNano: formatEpochMsAsUnixNano(endClamped),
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
  /** Left out of the metrics when it is not known. */
  readonly costUsd?: number | undefined;
}

export function buildOtlpDeltaMetricsPayload(
  params: OtlpDeltaMetricsParams,
  serviceName = 'goodvibes-daemon',
  serviceVersion = GOODVIBES_VERSION,
  redactionContext?: ExportRedactionContext,
): Record<string, unknown> {
  const fallbackNow = Date.now();
  const startClamped = clampFiniteEpochMs(params.startMs, fallbackNow);
  const endClamped = Math.max(startClamped, clampFiniteEpochMs(params.endMs, startClamped));
  const startNano = formatEpochMsAsUnixNano(startClamped);
  const endNano = formatEpochMsAsUnixNano(endClamped);
  const safeInputTokens = clampFiniteInt(params.inputTokens);
  const safeOutputTokens = clampFiniteInt(params.outputTokens);
  const safeServiceName = redactLogText(serviceName, redactionContext).slice(0, 128);
  const safeServiceVersion = redactLogText(serviceVersion, redactionContext).slice(0, 128);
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
                  dataPoints: [{ startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(safeInputTokens) }],
                },
              },
              {
                name: 'goodvibes.tokens.output',
                sum: {
                  aggregationTemporality: 1, // AGGREGATION_TEMPORALITY_DELTA
                  isMonotonic: true,
                  dataPoints: [{ startTimeUnixNano: startNano, timeUnixNano: endNano, asInt: String(safeOutputTokens) }],
                },
              },
              ...(params.costUsd === undefined ? [] : [{
                name: 'goodvibes.cost.usd',
                sum: {
                  aggregationTemporality: 1, // AGGREGATION_TEMPORALITY_DELTA (rolling window / per-turn delta)
                  isMonotonic: true,
                  dataPoints: [{ startTimeUnixNano: startNano, timeUnixNano: endNano, asDouble: clampFiniteNonNegDouble(params.costUsd) }],
                },
              }]),
            ],
          },
        ],
      },
    ],
  };
}

function isStrictLoopbackAddress(rawAddr: string): boolean {
  const stripped = rawAddr.trim().replace(/^\[|\]$/g, '').split('%')[0]?.toLowerCase() ?? '';
  if (!stripped) return false;
  if (/^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(stripped)) {
    const octets = stripped.split('.').map(Number);
    return octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  }
  if (!stripped.includes(':')) return false;
  let canonical = stripped;
  try {
    canonical = new URL(`http://[${stripped}]`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  if (canonical === '::1') return true;
  if (canonical.startsWith('::ffff:')) {
    const tail = canonical.slice('::ffff:'.length);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      return ((hi >> 8) & 0xff) === 127;
    }
    if (/^127\.(?:\d{1,3})\.(?:\d{1,3})\.(?:\d{1,3})$/.test(tail)) {
      const octets = tail.split('.').map(Number);
      return octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
    }
  }
  return false;
}

function normalizeSafeOtlpEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!/^https?:\/\//i.test(trimmed) || !URL.canParse(trimmed)) throw new Error('The address has to look like http://127.0.0.1:4318.');
  const safe = assertSafeServiceBaseUrl(trimmed, 'the address');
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

/**
 * Matches any external URI secret reference (`op://`, `vault://`, `aws-sm://`, etc.)
 * as well as `env:` and `file:` secret references inside an Authorization header.
 */
const UNRESOLVED_AUTH_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function extractAuthSecrets(auth: string | undefined): string[] {
  if (!auth) return [];
  const secrets: string[] = [auth];
  const spaceIdx = auth.indexOf(' ');
  if (spaceIdx > 0) {
    const tokenPart = auth.slice(spaceIdx + 1).trim();
    if (tokenPart.length >= 4) secrets.push(tokenPart);
  }
  return secrets;
}

function whyRefused({ host, href }: URL, status: number, hasHeader: boolean): string {
  if (status === 401 || status === 403) {
    return `${host} ${hasHeader ? 'did not accept the key' : 'asks for a key'} (HTTP ${status}).`;
  }
  return status === 404 ? `There is nothing at ${href} (HTTP 404).` : `${host} did not take the measurements (HTTP ${status}).`;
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
  private readonly getAuthHeader?: (() => string | undefined | Promise<string | undefined>) | undefined;
  private readonly getAuthHeaderAsync?: ((goesTo: string) => Promise<string | undefined>) | undefined;
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;

  constructor(options?: {
    readonly config?: Partial<OtlpConfig> | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly getAuthHeader?: (() => string | undefined | Promise<string | undefined>) | undefined;
    readonly getAuthHeaderAsync?: ((goesTo: string) => Promise<string | undefined>) | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly sleepImpl?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
  }) {
    const initialEndpoint = options?.config?.endpoint ? normalizeSafeOtlpEndpoint(options.config.endpoint) : '';
    this.config = {
      enabled: options?.config?.enabled ?? false,
      endpoint: initialEndpoint,
      serviceName: options?.config?.serviceName ?? 'goodvibes-daemon',
      exportIntervalMs: clampFiniteIntRange(options?.config?.exportIntervalMs, 30_000, 1_000, MAX_OTLP_EXPORT_INTERVAL_MS),
      timeoutMs: clampFiniteIntRange(options?.config?.timeoutMs, 10_000, 500, 60_000),
      maxQueueSize: clampFiniteIntRange(options?.config?.maxQueueSize, 200, 10, 2_000),
      maxRetries: clampFiniteIntRange(options?.config?.maxRetries, 2, 0, 5),
    };
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.getAuthHeader = options?.getAuthHeader;
    this.getAuthHeaderAsync = options?.getAuthHeaderAsync;
    this.getExtraSecrets = options?.getExtraSecrets;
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
      unrefTimer(t);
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
      exportIntervalMs: clampFiniteIntRange(patch.exportIntervalMs, this.config.exportIntervalMs, 1_000, MAX_OTLP_EXPORT_INTERVAL_MS),
      timeoutMs: clampFiniteIntRange(patch.timeoutMs, this.config.timeoutMs, 500, 60_000),
      maxQueueSize: clampFiniteIntRange(patch.maxQueueSize, this.config.maxQueueSize, 10, 2_000),
      maxRetries: clampFiniteIntRange(patch.maxRetries, this.config.maxRetries, 0, 5),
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

  private redactError(raw: string, auth?: string): string {
    const extra: string[] = [...extractAuthSecrets(auth)];
    const vaultSecrets = this.getExtraSecrets?.();
    if (vaultSecrets) {
      for (const s of vaultSecrets) {
        if (s) extra.push(s);
      }
    }
    return redactLocalText(raw, extra.length > 0 ? extra : undefined);
  }

  private async postItem(item: QueuedExport, stopSignal?: AbortSignal): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const targetUrl = resolveOtlpSignalUrl(this.config.endpoint, item.signal);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    let auth: string | undefined;
    try {
      const rawAuth = this.getAuthHeaderAsync
        ? await this.getAuthHeaderAsync(targetUrl)
        : await this.getAuthHeader?.();
      auth = rawAuth?.trim() || undefined;
    } catch (err) {
      return { ok: false, error: this.redactError(err instanceof Error ? err.message : String(err)) };
    }
    if (auth) {
      if (/[\r\n\0]/.test(auth)) {
        return { ok: false, error: hasLineBreak(OTLP_HEADER_KEY) };
      }
      if (UNRESOLVED_AUTH_SECRET_REF_RE.test(auth)) {
        return { ok: false, error: cantBeRead(OTLP_HEADER_KEY) };
      }
      headers['Authorization'] = auth;
    }

    let lastErr = '';
    const attempts = this.config.maxRetries + 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (stopSignal?.aborted) {
        return { ok: false, error: 'OTLP exporter stopped' };
      }
      // Re-validate DNS/SSRF on EVERY retry attempt and pin sockets to validated IPs to prevent DNS rebinding
      let dest;
      try {
        dest = await resolveSafeServiceDestination(targetUrl, 'address', {
          ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
          signal: stopSignal,
        });
      } catch (err) {
        if (stopSignal?.aborted) return { ok: false, error: 'OTLP exporter stopped' };
        return { ok: false, error: this.redactError(err instanceof Error ? err.message : String(err), auth) };
      }
      if (auth && dest.url.protocol === 'http:') {
        const allLoopback = dest.addresses.length > 0 && dest.addresses.every((addr) => isStrictLoopbackAddress(addr));
        if (!allLoopback) {
          return {
            ok: false,
            error: notEncrypted(OTLP_HEADER_KEY, dest.url.host),
          };
        }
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
          return { ok: false, error: `${dest.url.host} sends to another address (HTTP ${res.status}). Enter that one instead.` };
        }
        if (res.ok) return { ok: true };
        lastErr = whyRefused(dest.url, res.status, auth !== undefined);
        if (res.status < 500 && res.status !== 429) {
          return { ok: false, error: lastErr };
        }
      } catch (err) {
        lastErr = this.redactError(err instanceof Error ? err.message : String(err), auth);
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
    const ctrl = (this.stopController && !this.stopController.signal.aborted)
      ? this.stopController
      : new AbortController();
    this.stopController = ctrl;
    let exported = 0;
    let failed = 0;
    try {
      while (this.queue.length > 0 && !ctrl.signal.aborted && !this.disposed) {
        const item = this.queue.shift()!;
        const res = await this.postItem(item, ctrl.signal);
        if (this.disposed) break;
        if (ctrl.signal.aborted) {
          if (res.ok) {
            exported += 1;
            this.exportedTotal += 1;
            this.lastExportAt = Date.now();
            this.lastError = undefined;
          } else if (this.queue.length < this.config.maxQueueSize) {
            // Re-queue the interrupted item at the front so stop/reconfigure never silently drops telemetry
            this.queue.unshift(item);
          } else {
            this.droppedTotal += 1;
          }
          break;
        }
        if (res.ok) {
          exported += 1;
          this.exportedTotal += 1;
          this.lastExportAt = Date.now();
          this.lastError = undefined;
        } else {
          failed += 1;
          this.failedTotal += 1;
          this.lastError = res.error !== undefined ? this.redactError(res.error) : undefined;
        }
      }
    } finally {
      this.flushing = false;
    }
    return { exported, failed };
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  rescheduleTimer(): void {
    if (this.disposed) return;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.config.enabled || !this.config.endpoint) return;
    if (!this.stopController || this.stopController.signal.aborted) {
      this.stopController = new AbortController();
    }
    this.timer = setInterval(() => {
      void this.flush().catch(() => {});
    }, this.config.exportIntervalMs);
    unrefTimer(this.timer);
  }

  start(): void {
    if (this.disposed) return;
    this.stop();
    if (!this.config.enabled || !this.config.endpoint) return;
    this.stopController = new AbortController();
    this.timer = setInterval(() => {
      void this.flush().catch(() => {});
    }, this.config.exportIntervalMs);
    unrefTimer(this.timer);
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
      ...(this.lastError !== undefined ? { lastError: this.redactError(this.lastError) } : {}),
    };
  }
}
