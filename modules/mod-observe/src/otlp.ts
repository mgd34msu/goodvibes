import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { cantBeRead, firstChars, hasLineBreak, notEncrypted } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { runStatements } from '@goodvibes/kernel';
import { redactLocalText, redactLogText, redactValue, type ExportRedactionContext } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { unrefTimer } from '@goodvibes/contracts';
import { MOD_OBSERVE_WAITING_DDL } from './migrations.ts';
import { WaitingItems, type Signal, type WaitingItem } from './export-queue.ts';

/** The name of the secret that is sent as the Authorization header. */
export const OTLP_HEADER_KEY = 'OTEL_EXPORTER_OTLP_AUTH_HEADER';

export interface OtlpConfig {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly serviceName: string;
  readonly exportIntervalMs: number;
  readonly timeoutMs: number;
  /** How many may wait, of the metrics and of the traces. */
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
  /** Those that the receiver refused for good. What could not be sent for another reason is among the `queuedItems`. */
  readonly failedTotal: number;
  readonly droppedTotal: number;
  readonly lastExportAt?: number | undefined;
  readonly lastError?: string | undefined;
  /** The kind that the receiver takes when it doesn't take the other one. */
  readonly takesOnly?: Signal | undefined;
  /** Whether an Authorization header is saved. */
  readonly hasKey?: boolean | undefined;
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

interface Flushed {
  readonly exported: number;
  /** Those that the receiver refused for good. */
  readonly failed: number;
}

interface SentOfLane extends Flushed {
  /** The receiver has nothing for this kind at its address. */
  readonly isMissing: boolean;
}

type Outcome = { readonly ok: true; readonly refused?: Refused | undefined } | {
  readonly ok: false;
  readonly error: string;
  /** The receiver would refuse it again. */
  readonly isForGood?: true;
  /** The receiver has nothing for this kind at its address. */
  readonly isMissing?: true;
};

/** What a receiver left out of a request that it took. It wants it sent no second time. */
interface Refused {
  /** How many figures or spans. */
  readonly count: number;
  readonly why: string;
}

/** What is sent of one kind. Many receivers take only one of the two, so neither waits for the other. */
interface Lane {
  readonly signal: Signal;
  /** One stays here until it is sent or refused for good. */
  readonly waiting: WaitingItems;
  /** How many of them go into the next request. */
  atOnce: number;
  /** Why the last sending did not get everything through. */
  problem?: string | undefined;
  sending?: { readonly stop: AbortSignal; readonly done: Promise<SentOfLane> } | undefined;
}

/** Weeks of work, about 80 MB. An address at which nobody ever answers does not fill the disk. */
export const MOST_WAITING = 100_000;

/** After some days there are thousands of them. With one request for each that would take hours over a slow line. */
const MOST_AT_ONCE = 500;

function inMemory(): Database {
  const db = new Database(':memory:');
  runStatements(db, MOD_OBSERVE_WAITING_DDL);
  return db;
}

/** What each of them says, as the content of one request. */
function together(signal: Signal, items: readonly WaitingItem[]): string {
  const name = signal === 'metrics' ? 'resourceMetrics' : 'resourceSpans';
  return JSON.stringify({ [name]: items.flatMap(({ payload }) => (JSON.parse(payload) as Record<string, readonly unknown[]>)[name] ?? []) });
}

/** How many of these items went missing when the receiver left out so many of their figures or spans. Which ones it doesn't say. */
function itemsLost(items: readonly WaitingItem[], refused: number): number {
  let sent = 0;
  for (const { payload } of items) {
    JSON.parse(payload, (key, value: unknown) => {
      if ((key === 'dataPoints' || key === 'spans') && Array.isArray(value)) sent += value.length;
      return value;
    });
  }
  return Math.min(items.length, Math.ceil((refused * items.length) / Math.max(1, sent)));
}

const TakenSchema = z.object({
  partialSuccess: z.object({
    // In JSON the protocol has whole numbers of 64 bits as text.
    rejectedDataPoints: z.coerce.number().positive().optional().catch(undefined),
    rejectedSpans: z.coerce.number().positive().optional().catch(undefined),
    errorMessage: z.string().optional().catch(undefined),
  }),
});
const MOST_OF_ANSWER = 64 * 1024;
const MOST_OF_REASON = 500;

/** What the receiver says it left out of what it took. */
async function refusedIn(res: Response, host: string): Promise<Refused | undefined> {
  let answer: unknown;
  try {
    answer = JSON.parse((await readBoundedTextStream(res, MOST_OF_ANSWER)).text);
  } catch {
    // It has them, whatever else it says.
    return undefined;
  }
  const taken = TakenSchema.safeParse(answer);
  if (!taken.success) return undefined;
  const { rejectedDataPoints, rejectedSpans, errorMessage } = taken.data.partialSuccess;
  const count = rejectedDataPoints ?? rejectedSpans;
  if (count === undefined) return undefined;
  const reason = firstChars(errorMessage?.trim() ?? '', MOST_OF_REASON);
  return { count, why: reason ? `${host} did not take all measurements: ${reason}` : `${host} did not take all measurements and does not say why.` };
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

/** There is nothing at the address: it is wrong, or the receiver doesn't take this kind. */
const MISSING: ReadonlySet<number> = new Set([404, 501]);
/** The key or the address is wrong, and asking again at once changes nothing about that. */
const NOT_LET_IN: ReadonlySet<number> = new Set([401, 403, ...MISSING]);
/** The receiver has too much to do just now. */
const BUSY: ReadonlySet<number> = new Set([408, 429]);

/** Whether a receiver that answers this will never take what it was sent. */
const isRefusedForGood = (status: number): boolean =>
  status === 500 || (status >= 400 && status < 500 && !NOT_LET_IN.has(status) && !BUSY.has(status));

function noAnswerFor(host: string, ms: number): string {
  const seconds = ms / 1_000;
  return `${host} did not answer for ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
}

export class OtlpExporter {
  private config: OtlpConfig;
  private readonly lanes: Readonly<Record<Signal, Lane>>;
  private enqueuedTotal = 0;
  private exportedTotal = 0;
  private failedTotal = 0;
  private droppedTotal = 0;
  private lastExportAt: number | undefined;
  /** The kind that got through while there was nothing for the other one, since the address was set. */
  private takesOnly: Signal | undefined;
  private disposed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopController: AbortController | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly getAuthHeader?: (() => string | undefined | Promise<string | undefined>) | undefined;
  private readonly getAuthHeaderAsync?: (() => Promise<string | undefined>) | undefined;
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;

  constructor(options?: {
    /** With the tables of this module. Without it, what waits is gone when this process ends. */
    readonly db?: Database | undefined;
    readonly config?: Partial<OtlpConfig> | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly getAuthHeader?: (() => string | undefined | Promise<string | undefined>) | undefined;
    readonly getAuthHeaderAsync?: (() => Promise<string | undefined>) | undefined;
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
      maxQueueSize: clampFiniteIntRange(options?.config?.maxQueueSize, MOST_WAITING, 10, MOST_WAITING),
      maxRetries: clampFiniteIntRange(options?.config?.maxRetries, 2, 0, 5),
    };
    const db = options?.db ?? inMemory();
    this.lanes = {
      metrics: { signal: 'metrics', waiting: new WaitingItems(db, 'metrics'), atOnce: MOST_AT_ONCE },
      traces: { signal: 'traces', waiting: new WaitingItems(db, 'traces'), atOnce: MOST_AT_ONCE },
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
    if (endpoint !== this.config.endpoint) this.takesOnly = undefined;
    this.config = {
      enabled: patch.enabled ?? this.config.enabled,
      endpoint,
      serviceName: patch.serviceName ?? this.config.serviceName,
      exportIntervalMs: clampFiniteIntRange(patch.exportIntervalMs, this.config.exportIntervalMs, 1_000, MAX_OTLP_EXPORT_INTERVAL_MS),
      timeoutMs: clampFiniteIntRange(patch.timeoutMs, this.config.timeoutMs, 500, 60_000),
      maxQueueSize: clampFiniteIntRange(patch.maxQueueSize, this.config.maxQueueSize, 10, MOST_WAITING),
      maxRetries: clampFiniteIntRange(patch.maxRetries, this.config.maxRetries, 0, 5),
    };
    return this.config;
  }

  getConfig(): OtlpConfig {
    return this.config;
  }

  enqueue(signal: Signal, payload: Record<string, unknown>): boolean {
    if (this.disposed || !this.config.enabled || !this.config.endpoint) return false;
    const { waiting } = this.lanes[signal];
    if (waiting.count >= this.config.maxQueueSize) {
      this.droppedTotal += 1;
      return false;
    }
    waiting.add(payload);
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

  private async post(signal: Signal, body: string, stopSignal: AbortSignal): Promise<Outcome> {
    const targetUrl = resolveOtlpSignalUrl(this.config.endpoint, signal);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    let auth: string | undefined;
    try {
      const rawAuth = this.getAuthHeaderAsync
        ? await this.getAuthHeaderAsync()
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
      if (stopSignal.aborted) {
        return { ok: false, error: 'OTLP exporter stopped' };
      }
      // Re-validate DNS/SSRF on EVERY retry attempt and pin sockets to validated IPs to prevent DNS rebinding
      let dest;
      try {
        dest = await resolveSafeServiceDestination(targetUrl, 'the address', {
          ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
          signal: stopSignal,
        });
      } catch (err) {
        if (stopSignal.aborted) return { ok: false, error: 'OTLP exporter stopped' };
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
      const { timeoutMs } = this.config;
      const timeoutSig = AbortSignal.timeout(timeoutMs);
      try {
        const combinedSignal = AbortSignal.any([timeoutSig, stopSignal]);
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
        if (res.ok) {
          const refused = await refusedIn(res, dest.url.host);
          return { ok: true, refused: refused && { ...refused, why: this.redactError(refused.why, auth) } };
        }
        // Discard response body without buffering unbounded payloads into RAM
        try { await res.body?.cancel(); } catch { /* ignore */ }
        if (res.status >= 300 && res.status < 400) {
          return { ok: false, error: `${dest.url.host} sends to another address (HTTP ${res.status}). Enter that one instead.` };
        }
        lastErr = whyRefused(dest.url, res.status, auth !== undefined);
        if (isRefusedForGood(res.status)) return { ok: false, error: lastErr, isForGood: true };
        if (MISSING.has(res.status)) return { ok: false, error: lastErr, isMissing: true };
        if (NOT_LET_IN.has(res.status)) return { ok: false, error: lastErr };
      } catch (err) {
        lastErr = timeoutSig.aborted
          ? noAnswerFor(dest.url.host, timeoutMs)
          : this.redactError(err instanceof Error ? err.message : String(err), auth);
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

  /** Sends what waits. What does not get through goes on waiting, and is tried again with the next flush. */
  async flush(): Promise<Flushed> {
    const { endpoint } = this.config;
    const { metrics, traces } = this.lanes;
    const [ofMetrics, ofTraces] = await Promise.all([this.send(metrics), this.send(traces)]);
    await this.learnFrom(endpoint, ofMetrics, metrics, ofTraces, traces);
    await this.learnFrom(endpoint, ofTraces, traces, ofMetrics, metrics);
    return { exported: ofMetrics.exported + ofTraces.exported, failed: ofMetrics.failed + ofTraces.failed };
  }

  /**
   * Nothing is kept of a kind that the receiver doesn't take. That is known only when it takes the other kind at the same
   * time: while a receiver is away, the program in front of it answers both like this. What is measured later is tried
   * all the same, for the receiver may take it by then.
   */
  private async learnFrom(endpoint: string, sent: SentOfLane, lane: Lane, ofOther: SentOfLane, other: Lane): Promise<void> {
    const isKnown = this.takesOnly === other.signal;
    if (sent.exported > 0 && isKnown) this.takesOnly = undefined;
    if (!sent.isMissing || !(isKnown || await this.takes(other, ofOther))) return;
    // What the one before answered says nothing about another receiver.
    if (this.disposed || this.config.endpoint !== endpoint) return;
    this.takesOnly = other.signal;
    lane.waiting.removeAll();
    lane.problem = undefined;
  }

  /** Whether the receiver takes this kind now. When there was nothing of it to send, it is asked with an empty request. */
  private async takes({ signal, waiting }: Lane, { exported, isMissing }: SentOfLane): Promise<boolean> {
    if (exported > 0) return true;
    if (isMissing || waiting.count > 0 || !this.stopController) return false;
    return (await this.post(signal, together(signal, []), this.stopController.signal)).ok;
  }

  /** Whoever asks while it is being sent already gets what comes of that. */
  private async send(lane: Lane): Promise<SentOfLane> {
    // One that was stopped, because the address was changed for example, leaves the rest to the next one.
    while (lane.sending?.stop.aborted) await lane.sending.done;
    if (this.disposed || !this.config.enabled || !this.config.endpoint) return { exported: 0, failed: 0, isMissing: false };
    if (!lane.sending) {
      this.stopController ??= new AbortController();
      const { signal: stop } = this.stopController;
      lane.sending = { stop, done: this.sendWaiting(lane, stop).finally(() => { lane.sending = undefined; }) };
    }
    return lane.sending.done;
  }

  private async sendWaiting(lane: Lane, stop: AbortSignal): Promise<SentOfLane> {
    const { signal, waiting } = lane;
    let exported = 0;
    let failed = 0;
    let isMissing = false;
    let problem: string | undefined;
    for (let next = waiting.first(lane.atOnce); next.length > 0 && !stop.aborted; next = waiting.first(lane.atOnce)) {
      const outcome = await this.post(signal, together(signal, next), stop);
      // Being stopped says nothing about the receiver.
      if (this.disposed || (stop.aborted && !outcome.ok)) break;
      if (outcome.ok) {
        waiting.remove(next);
        const lost = outcome.refused ? itemsLost(next, outcome.refused.count) : 0;
        const taken = next.length - lost;
        exported += taken;
        this.exportedTotal += taken;
        failed += lost;
        this.failedTotal += lost;
        if (taken > 0) this.lastExportAt = Date.now();
        lane.atOnce = Math.min(MOST_AT_ONCE, lane.atOnce * 2);
        problem = outcome.refused?.why ?? problem;
        lane.problem = problem;
        continue;
      }
      // Fewer may be small enough for it, or done in time. Which of them it refuses shows with only one.
      lane.atOnce = Math.ceil(next.length / 2);
      if (outcome.isForGood && next.length > 1) continue;
      isMissing = outcome.isMissing === true;
      // It is known already that the receiver doesn't take this kind.
      if (isMissing && this.takesOnly !== undefined && this.takesOnly !== signal) break;
      problem = this.redactError(outcome.error);
      lane.problem = problem;
      if (!outcome.isForGood) break;
      waiting.remove(next);
      failed += 1;
      this.failedTotal += 1;
    }
    return { exported, failed, isMissing };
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
  }

  status(): OtlpStatusSnapshot {
    const { metrics, traces } = this.lanes;
    // Mostly the same for both.
    const problems = [...new Set([metrics.problem, traces.problem])].filter((problem) => problem !== undefined);
    return {
      enabled: this.config.enabled,
      endpoint: this.config.endpoint,
      serviceName: this.config.serviceName,
      // What is left then waits for the next start.
      queuedItems: this.disposed ? 0 : metrics.waiting.count + traces.waiting.count,
      enqueuedTotal: this.enqueuedTotal,
      exportedTotal: this.exportedTotal,
      failedTotal: this.failedTotal,
      droppedTotal: this.droppedTotal,
      ...(this.lastExportAt !== undefined ? { lastExportAt: this.lastExportAt } : {}),
      ...(problems.length > 0 ? { lastError: this.redactError(problems.join(' ')) } : {}),
      ...(this.takesOnly !== undefined ? { takesOnly: this.takesOnly } : {}),
    };
  }
}
