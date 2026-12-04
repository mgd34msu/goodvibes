/**
 * RuntimeTracer, lightweight OTel-compatible span factory.
 *
 * Implements span creation, parent/child relationships, attributes, events,
 * and export without depending on the @opentelemetry/* packages.
 *
 * Design principles:
 * - All public methods are synchronous; export is async fire-and-forget
 * - End-after-end is a no-op (spans are immutable once ended)
 * - Export failures are caught and logged; they never block the runtime
 */
import type {
  Span,
  SpanAttributes,
  SpanContext,
  SpanEvent,
  SpanExporter,
  SpanStatus,
  ReadableSpan,
  TracerConfig,
  AttributeValue,
} from './types.js';
import { SpanKind, SpanStatusCode } from './types.js';
import { summarizeError } from '../../utils/error-display.js';
import { logger } from '../../utils/logger.js';
import { generateSpanId, generateTraceId } from './ids.js';
import { getActiveTraceContext } from './trace-context.js';

// ── ID generation ───────────────────────────────────────────────────────────────

/** Check if a hex string is non-zero. */
function isNonZeroHex(hex: string): boolean {
  return /[1-9a-f]/i.test(hex);
}

/** Normalize a UUID or 32-hex trace id to lowercase 32-hex for OTLP/W3C. */
function otlpTraceId(traceId: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(traceId)) {
    return traceId.replace(/-/g, '').toLowerCase();
  }
  return /^[0-9a-f]{32}$/i.test(traceId) ? traceId.toLowerCase() : traceId;
}

// ── In-process span readers ───────────────────────────────────────────────────

const spanEndListeners = new Set<(span: ReadableSpan) => void>();

/**
 * Hear every span any tracer in this process ends, beside its exporters. This
 * is how the telemetry API shows the spans `telemetry.otelMode` records: the
 * same spans a collector receives, not a second copy built from events.
 * Returns the function that stops listening.
 */
export function onSpanEnded(listener: (span: ReadableSpan) => void): () => void {
  spanEndListeners.add(listener);
  return () => {
    spanEndListeners.delete(listener);
  };
}

// ── SpanImpl ──────────────────────────────────────────────────────────────────────

class SpanImpl implements Span {
  readonly spanContext: SpanContext;
  readonly parentSpanId?: string | undefined;
  private _ended = false;
  private _attributes: SpanAttributes = {};
  private _events: SpanEvent[] = [];
  private _status: SpanStatus = { code: SpanStatusCode.UNSET };
  private _startTimeMs: number;
  private _endTimeMs = 0;
  private readonly _name: string;
  private readonly _kind: SpanKind;
  private readonly _scope: string;
  private readonly _onEnd: (span: ReadableSpan) => void;

  constructor(opts: {
    name: string;
    kind: SpanKind;
    traceId: string;
    parentSpanId?: string | undefined;
    startTimeMs?: number | undefined;
    scope: string;
    onEnd: (span: ReadableSpan) => void;
  }) {
    this._name = opts.name;
    this._kind = opts.kind;
    this._scope = opts.scope;
    this._startTimeMs = opts.startTimeMs ?? Date.now();
    this._onEnd = opts.onEnd;
    this.parentSpanId = opts.parentSpanId;
    const spanId = generateSpanId();
    this.spanContext = {
      traceId: opts.traceId,
      spanId,
      isValid: isNonZeroHex(opts.traceId) && isNonZeroHex(spanId),
    };
  }

  get ended(): boolean {
    return this._ended;
  }

  setAttribute(key: string, value: AttributeValue): this {
    if (this._ended) return this;
    this._attributes[key] = value;
    return this;
  }

  setAttributes(attrs: SpanAttributes): this {
    if (this._ended) return this;
    Object.assign(this._attributes, attrs);
    return this;
  }

  addEvent(name: string, attributes?: SpanAttributes): this {
    if (this._ended) return this;
    this._events.push({ name, timestamp: Date.now(), attributes });
    return this;
  }

  setStatus(status: SpanStatus): this {
    if (this._ended) return this;
    // Only downgrade if current is UNSET; ERROR takes priority over OK
    if (this._status.code === SpanStatusCode.UNSET || status.code === SpanStatusCode.ERROR) {
      this._status = status;
    }
    return this;
  }

  recordException(error: Error): this {
    if (this._ended) return this;
    this.addEvent('exception', {
      'exception.type': error.name,
      'exception.message': error.message,
      'exception.stacktrace': error.stack ?? '',
    });
    this.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
    return this;
  }

  end(endTimeMs?: number): void {
    if (this._ended) return;
    this._ended = true;
    this._endTimeMs = endTimeMs ?? Date.now();
    this._onEnd(this.toReadable());
  }

  toReadable(): ReadableSpan {
    const endMs = this._endTimeMs > 0 ? this._endTimeMs : Date.now();
    return Object.freeze({
      name: this._name,
      kind: this._kind,
      spanContext: this.spanContext,
      parentSpanId: this.parentSpanId,
      startTimeMs: this._startTimeMs,
      endTimeMs: endMs,
      durationMs: endMs - this._startTimeMs,
      attributes: { ...this._attributes },
      events: [...this._events],
      status: this._status,
      instrumentationScope: this._scope,
    });
  }
}

// ── RuntimeTracer ──────────────────────────────────────────────────────────────

/**
 * RuntimeTracer, creates spans and routes completed spans to exporters.
 *
 * Usage:
 * ```ts
 * const span = tracer.startSpan('turn.lifecycle', { traceId, parentSpanId });
 * span.setAttribute('turn.id', turnId);
 * span.end();
 * ```
 */
export class RuntimeTracer {
  private readonly config: TracerConfig;

  constructor(config: TracerConfig) {
    this.config = config;
  }

  /** Whether spans are recorded. A disabled tracer hands out no-op spans. */
  get enabled(): boolean {
    return this.config.enabled;
  }

  /** Where recorded spans are sent: each exporter that names an endpoint. */
  exportEndpoints(): string[] {
    if (!this.config.enabled) return [];
    return this.config.exporters.flatMap((exporter) => {
      const endpoint = (exporter as { readonly endpoint?: unknown }).endpoint;
      return typeof endpoint === 'string' ? [endpoint] : [];
    });
  }

  /** The endpoints whose collector is down now (its last batch failed after all retries). */
  unreachableEndpoints(): string[] {
    if (!this.config.enabled) return [];
    return this.config.exporters.flatMap((exporter) => {
      const { endpoint, reachable } = exporter as { readonly endpoint?: unknown; readonly reachable?: unknown };
      return typeof endpoint === 'string' && reachable === false ? [endpoint] : [];
    });
  }

  /**
   * Start a new span.
   *
   * @param name - Human-readable span name.
   * @param opts - Optional trace/parent context and kind.
   */
  startSpan(
    name: string,
    opts?: {
      /** Existing trace ID to join. If omitted, inherits ambient context or starts a new trace. */
      traceId?: string | undefined;
      /** Parent span ID. Makes this span a child of the parent. */
      parentSpanId?: string | undefined;
      /** When true, ignore any ambient AsyncLocalStorage trace context and start a fresh root span. */
      root?: boolean | undefined;
      /** Span kind (defaults to INTERNAL). */
      kind?: SpanKind | undefined;
      /** Override start time in epoch ms (defaults to Date.now()). */
      startTimeMs?: number | undefined;
      /** Initial attributes. */
      attributes?: SpanAttributes | undefined;
    }
  ): Span {
    if (!this.config.enabled) {
      return new NoopSpan();
    }

    // An empty id (an envelope with no trace) is absent, not a valid trace id.
    const explicitTraceId = opts?.traceId?.trim() || undefined;
    const explicitParentSpanId = opts?.parentSpanId?.trim() || undefined;
    // Inherit ambient W3C / AsyncLocalStorage trace context unless caller forces a root span.
    const ambient = opts?.root ? undefined : getActiveTraceContext();
    const traceId = explicitTraceId
      ? otlpTraceId(explicitTraceId)
      : ambient?.traceId
        ? otlpTraceId(ambient.traceId)
        : generateTraceId();
    const sameAmbientTrace = ambient?.traceId !== undefined && otlpTraceId(ambient.traceId) === traceId;
    // Respect unsampled W3C traces (`sampled: false`) when joining the ambient trace.
    if (ambient?.sampled === false && (explicitTraceId === undefined || sameAmbientTrace)) {
      return new NoopSpan();
    }
    const parentSpanId = explicitParentSpanId
      ?? (explicitTraceId === undefined || sameAmbientTrace ? ambient?.spanId : undefined);
    const span = new SpanImpl({
      name,
      kind: opts?.kind ?? SpanKind.INTERNAL,
      traceId,
      parentSpanId,
      startTimeMs: opts?.startTimeMs,
      scope: this.config.scope,
      onEnd: (readable) => this._export([readable]),
    });

    if (opts?.attributes) {
      span.setAttributes(opts.attributes);
    }

    return span;
  }

  /**
   * Flush all exporters. Call during graceful shutdown.
   */
  async flush(): Promise<void> {
    await Promise.allSettled(this.config.exporters.map((e) => e.flush()));
  }

  /**
   * Shut down all exporters.
   */
  async shutdown(): Promise<void> {
    await Promise.allSettled(this.config.exporters.map((e) => e.shutdown()));
  }

  /** Hand ended spans to the in-process readers, then fire-and-forget to every exporter. */
  private _export(spans: ReadableSpan[]): void {
    for (const listener of spanEndListeners) {
      for (const span of spans) {
        try {
          listener(span);
        } catch {
          // A reader must never break the span's owner.
        }
      }
    }
    for (const exporter of this.config.exporters) {
      exporter.export(spans).catch((error: unknown) => {
        logger.warn('[telemetry] span exporter failed', {
          exporter: exporter.name,
          error: summarizeError(error),
          spanCount: spans.length,
        });
      });
    }
  }
}

// ── NoopSpan ───────────────────────────────────────────────────────────────────────

/** No-op span returned when tracing is disabled. All operations are safe no-ops. */
class NoopSpan implements Span {
  readonly spanContext: SpanContext = {
    traceId: '00000000000000000000000000000000',
    spanId: '0000000000000000',
    isValid: false,
  };
  readonly parentSpanId: undefined;
  readonly ended = false;
  setAttribute(_key: string, _value: AttributeValue): this { return this; }
  setAttributes(_attrs: SpanAttributes): this { return this; }
  addEvent(_name: string, _attributes?: SpanAttributes): this { return this; }
  setStatus(_status: SpanStatus): this { return this; }
  recordException(_error: Error): this { return this; }
  end(_endTimeMs?: number): void { /* no-op */ }
  toReadable(): ReadableSpan {
    return {
      name: 'noop',
      kind: SpanKind.INTERNAL,
      spanContext: this.spanContext,
      parentSpanId: undefined,
      startTimeMs: 0,
      endTimeMs: 0,
      durationMs: 0,
      attributes: {},
      events: [],
      status: { code: SpanStatusCode.UNSET },
      instrumentationScope: 'noop',
    };
  }
}
