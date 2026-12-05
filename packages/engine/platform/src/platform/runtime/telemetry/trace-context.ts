/**
 * W3C Trace Context Level 1 (`traceparent` / `tracestate`) parsing, formatting,
 * and AsyncLocalStorage active span propagation across GoodVibes surfaces.
 *
 * Enables end-to-end distributed tracing across TUI/Agent ↔ Daemon HTTP/WS ↔
 * Remote Peers ↔ Streamable HTTP `/mcp` without requiring `@opentelemetry/api`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { registerNativeTraceContextProvider } from '@goodvibes/engine/transport-core';
import { registerJudgmentTraceHeaderProvider } from '@goodvibes/judgment';
import type { Span } from './types.js';

const TRACEPARENT_V00_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const TRACEPARENT_FUTURE_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-[\x21-\x2b\x2d-\x7e]+)?$/;
const ZERO_TRACE_ID = '00000000000000000000000000000000';
const ZERO_SPAN_ID = '0000000000000000';
const MAX_TRACESTATE_LEN = 512;
const MAX_TRACESTATE_MEMBERS = 32;
// W3C Trace Context §3.3.1.1 key and value ABNF:
// key = simple-key / multi-tenant-key
// value = 0*255(chr) nblk-chr (printable ASCII 0x20-0x7E excluding ',' (0x2C) and '=' (0x3D), no trailing space)
const TRACESTATE_KEY_RE = /^(?:[a-z][a-z0-9_*/-]{0,255}|[a-z0-9][a-z0-9_*/-]{0,240}@[a-z][a-z0-9_*/-]{0,13})$/;
const TRACESTATE_VALUE_RE = /^[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/;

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
  const members: string[] = [];
  const seenKeys = new Set<string>();
  let totalLen = 0;
  for (const part of raw.split(',')) {
    const trimmed = part.replace(/^[ \t]+|[ \t]+$/g, '');
    if (trimmed.length === 0) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx);
    const val = trimmed.slice(eqIdx + 1);
    if (!TRACESTATE_KEY_RE.test(key) || !TRACESTATE_VALUE_RE.test(val)) continue;
    if (seenKeys.has(key)) continue;
    const entry = `${key}=${val}`;
    const addedLen = members.length === 0 ? entry.length : entry.length + 1;
    if (members.length >= MAX_TRACESTATE_MEMBERS || totalLen + addedLen > MAX_TRACESTATE_LEN) {
      break;
    }
    seenKeys.add(key);
    members.push(entry);
    totalLen += addedLen;
  }
  return members.length > 0 ? members.join(',') : undefined;
}

/**
 * Parse a W3C `traceparent` header value strictly per W3C Trace Context Level 1.
 * Returns null if the header is absent, malformed, uses uppercase hex or reserved
 * version `ff`, or carries all-zero trace/span identifiers.
 */
export function parseTraceparent(header: string | null | undefined): W3cTraceContext | null {
  if (!header) return null;
  const trimmed = header.replace(/^[ \t]+|[ \t]+$/g, '');
  const v00 = TRACEPARENT_V00_RE.exec(trimmed);
  let traceId: string;
  let parentSpanId: string;
  let flagsHex: string;
  if (v00) {
    traceId = v00[1]!;
    parentSpanId = v00[2]!;
    flagsHex = v00[3]!;
  } else {
    const future = TRACEPARENT_FUTURE_RE.exec(trimmed);
    if (!future) return null;
    const version = future[1]!;
    if (version === '00' || version === 'ff') return null;
    traceId = future[2]!;
    parentSpanId = future[3]!;
    flagsHex = future[4]!;
  }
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
 * a plain header record (case-insensitive). Rejects duplicate `traceparent`
 * headers per W3C Trace Context Level 1 §3.2.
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
    let traceparentCount = 0;
    const tracestates: string[] = [];
    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      if (lower === 'traceparent' && v !== undefined) {
        traceparentCount += 1;
        if (traceparentCount > 1) return null;
        rawTraceparent = v;
      } else if (lower === 'tracestate' && v !== undefined) {
        tracestates.push(v);
      }
    }
    rawTracestate = tracestates.length > 0 ? tracestates.join(',') : undefined;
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
  const tracestate = sanitizeTracestate(ctx.tracestate);
  const normalized: ActiveTraceContext = {
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    sampled: ctx.sampled,
    ...(tracestate ? { tracestate } : {}),
  };
  return activeTraceStorage.run(normalized, fn);
}

/**
 * Run `fn` with `span` as the active AsyncLocalStorage trace context.
 * When `span` is a no-op / invalid span, `fn` runs directly without overwriting
 * any outer context.
 */
export function withActiveSpan<T>(
  span: Span,
  fn: () => T,
  options: { readonly tracestate?: string | undefined; readonly sampled?: boolean | undefined } = {},
): T {
  if (!span.spanContext.isValid) return fn();
  const traceId = normalizeHexTraceId(span.spanContext.traceId);
  const spanId = normalizeHexSpanId(span.spanContext.spanId);
  if (!traceId || !spanId) return fn();
  const outer = activeTraceStorage.getStore();
  const sameTrace = outer !== undefined && normalizeHexTraceId(outer.traceId) === traceId;
  const inheritedState = sanitizeTracestate(options.tracestate ?? (sameTrace ? outer?.tracestate : undefined));
  const sampled = options.sampled ?? (sameTrace ? outer?.sampled : undefined) ?? true;
  return activeTraceStorage.run(
    {
      traceId,
      spanId,
      sampled,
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
  const tracestate = sanitizeTracestate(ctx.tracestate);
  if (headers instanceof Headers) {
    // Do not pair ambient tracestate with a caller-supplied traceparent.
    if (headers.has('traceparent')) return;
    headers.set('traceparent', formatted);
    if (tracestate && !headers.has('tracestate')) headers.set('tracestate', tracestate);
    return;
  }
  const hasTraceparent = Object.keys(headers).some((k) => k.toLowerCase() === 'traceparent');
  if (hasTraceparent) return;
  headers['traceparent'] = formatted;
  if (tracestate) {
    const hasTracestate = Object.keys(headers).some((k) => k.toLowerCase() === 'tracestate');
    if (!hasTracestate) headers['tracestate'] = tracestate;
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
  const tracestate = sanitizeTracestate(ctx.tracestate);
  return {
    traceId,
    spanId,
    traceFlags: ctx.sampled ? 1 : 0,
    ...(tracestate ? { traceState: { serialize: () => tracestate } } : {}),
  };
});

// Register W3C trace header injection for outbound @goodvibes/judgment requests
// so Jev decision calls carry traceparent/tracestate without creating a package cycle.
registerJudgmentTraceHeaderProvider(() => {
  const headers: Record<string, string> = {};
  injectTraceContextHeaders(headers);
  return Object.keys(headers).length > 0 ? headers : undefined;
});
