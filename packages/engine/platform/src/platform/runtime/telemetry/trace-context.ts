/**
 * W3C Trace Context Level 1 (`traceparent` / `tracestate`) parsing, formatting,
 * and AsyncLocalStorage active span propagation across GoodVibes surfaces.
 *
 * Enables end-to-end distributed tracing across TUI/Agent ↔ Daemon HTTP/WS ↔
 * Remote Peers ↔ Streamable HTTP `/mcp` without requiring `@opentelemetry/api`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { registerNativeTraceContextProvider } from '@goodvibes/engine/transport-core';
import type { Span } from './types.js';

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';
const MAX_TRACESTATE_LEN = 512;

export interface W3cTraceContext {
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly traceFlags: number;
  readonly sampled: boolean;
  readonly tracestate?: string | undefined;
}

export interface ActiveTraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled: boolean;
  readonly tracestate?: string | undefined;
}

const activeTraceStorage = new AsyncLocalStorage<ActiveTraceContext>();

function normalizeHexTraceId(traceId: string): string {
  const cleaned = traceId.trim().toLowerCase().replace(/-/g, '');
  return /^[0-9a-f]{32}$/.test(cleaned) && cleaned !== ZERO_TRACE_ID ? cleaned : '';
}

function normalizeHexSpanId(spanId: string): string {
  const cleaned = spanId.trim().toLowerCase();
  return /^[0-9a-f]{16}$/.test(cleaned) && cleaned !== ZERO_SPAN_ID ? cleaned : '';
}

function sanitizeTracestate(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/[\r\n]/g, '');
  if (trimmed.length === 0) return undefined;
  return trimmed.length > MAX_TRACESTATE_LEN ? trimmed.slice(0, MAX_TRACESTATE_LEN) : trimmed;
}

/**
 * Parse a W3C `traceparent` header value strictly per W3C Trace Context Level 1.
 * Returns null if the header is absent, malformed, uses reserved version `ff`,
 * or carries all-zero trace/span identifiers.
 */
export function parseTraceparent(header: string | null | undefined): W3cTraceContext | null {
  if (!header) return null;
  const trimmed = header.trim().toLowerCase();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) return null;
  const version = match[1]!;
  const traceId = match[2]!;
  const parentSpanId = match[3]!;
  const flagsHex = match[4]!;
  if (version === 'ff') return null;
  if (traceId === ZERO_TRACE_ID || parentSpanId === ZERO_SPAN_ID) return null;
  const traceFlags = Number.parseInt(flagsHex, 16);
  return {
    traceId,
    parentSpanId,
    traceFlags,
    sampled: (traceFlags & 0x01) === 0x01,
  };
}

/**
 * Format a W3C `traceparent` header string (`00-<traceId>-<spanId>-<flags>`).
 * Returns null if the traceId or spanId is not valid non-zero hex.
 */
export function formatTraceparent(ctx: {
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled?: boolean | undefined;
}): string | null {
  const traceId = normalizeHexTraceId(ctx.traceId);
  const spanId = normalizeHexSpanId(ctx.spanId);
  if (!traceId || !spanId) return null;
  const flags = ctx.sampled === false ? '00' : '01';
  return `00-${traceId}-${spanId}-${flags}`;
}

/**
 * Extract W3C `traceparent` (and optional `tracestate`) from Fetch `Headers` or
 * a plain header record (case-insensitive).
 */
export function extractTraceContextFromHeaders(
  headers: Headers | Readonly<Record<string, string | undefined>>,
): W3cTraceContext | null {
  let rawTraceparent: string | null | undefined;
  let rawTracestate: string | null | undefined;
  if (headers instanceof Headers) {
    rawTraceparent = headers.get('traceparent');
    rawTracestate = headers.get('tracestate');
  } else {
    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      if (lower === 'traceparent') rawTraceparent = v;
      else if (lower === 'tracestate') rawTracestate = v;
    }
  }
  const parsed = parseTraceparent(rawTraceparent);
  if (!parsed) return null;
  const tracestate = sanitizeTracestate(rawTracestate);
  return tracestate ? { ...parsed, tracestate } : parsed;
}

/** Return the active AsyncLocalStorage trace context, if any. */
export function getActiveTraceContext(): ActiveTraceContext | undefined {
  return activeTraceStorage.getStore();
}

/** Run `fn` with `ctx` bound as the active trace context for child spans and outbound requests. */
export function withActiveTraceContext<T>(ctx: ActiveTraceContext, fn: () => T): T {
  return activeTraceStorage.run(ctx, fn);
}

/**
 * Run `fn` with `span` as the active AsyncLocalStorage trace context.
 * When `span` is a no-op / invalid span, `fn` runs directly without overwriting
 * any outer context.
 */
export function withActiveSpan<T>(
  span: Span,
  fn: () => T,
  options: { readonly tracestate?: string | undefined } = {},
): T {
  if (!span.spanContext.isValid) return fn();
  const traceId = normalizeHexTraceId(span.spanContext.traceId);
  const spanId = normalizeHexSpanId(span.spanContext.spanId);
  if (!traceId || !spanId) return fn();
  const inheritedState = options.tracestate ?? activeTraceStorage.getStore()?.tracestate;
  return activeTraceStorage.run(
    {
      traceId,
      spanId,
      sampled: true,
      ...(inheritedState ? { tracestate: inheritedState } : {}),
    },
    fn,
  );
}

/**
 * Inject W3C `traceparent` (and `tracestate` if present) into a mutable header
 * map or `Headers` object when an active trace context exists and the caller
 * did not already supply `traceparent`.
 */
export function injectTraceContextHeaders(
  headers: Record<string, string> | Headers,
  override?: ActiveTraceContext,
): void {
  const ctx = override ?? activeTraceStorage.getStore();
  if (!ctx) return;
  const formatted = formatTraceparent(ctx);
  if (!formatted) return;
  if (headers instanceof Headers) {
    if (!headers.has('traceparent')) headers.set('traceparent', formatted);
    if (ctx.tracestate && !headers.has('tracestate')) headers.set('tracestate', ctx.tracestate);
    return;
  }
  const hasTraceparent = Object.keys(headers).some((k) => k.toLowerCase() === 'traceparent');
  if (!hasTraceparent) headers['traceparent'] = formatted;
  if (ctx.tracestate) {
    const hasTracestate = Object.keys(headers).some((k) => k.toLowerCase() === 'tracestate');
    if (!hasTracestate) headers['tracestate'] = ctx.tracestate;
  }
}

// Register our native AsyncLocalStorage trace context with transport-core so
// transport-http, transport-realtime (WebSocket), and SSE clients propagate
// W3C traceparent headers automatically whenever a GoodVibes span is active.
registerNativeTraceContextProvider(() => {
  const ctx = activeTraceStorage.getStore();
  if (!ctx) return undefined;
  const traceId = normalizeHexTraceId(ctx.traceId);
  const spanId = normalizeHexSpanId(ctx.spanId);
  if (!traceId || !spanId) return undefined;
  return {
    traceId,
    spanId,
    traceFlags: ctx.sampled ? 1 : 0,
    ...(ctx.tracestate ? { traceState: { serialize: () => ctx.tracestate! } } : {}),
  };
});
