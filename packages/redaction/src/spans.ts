/** Parts of a text that are hidden, all measured against the text as it was given. */

export interface RedactionSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
  readonly priority: number;
  readonly quotePrefix?: '"' | "'" | '\\"' | "\\'" | '`' | undefined;
}

export interface Interval {
  readonly start: number;
  readonly end: number;
}

export function mergeSpanIntervals(spans: readonly RedactionSpan[]): readonly Interval[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Interval[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    if (!prev || s.start > prev.end) {
      out.push({ start: s.start, end: s.end });
    } else if (s.end > prev.end) {
      out[out.length - 1] = { start: prev.start, end: s.end };
    }
  }
  return out;
}

export function overlapsMergedIntervals(start: number, end: number, intervals: readonly Interval[]): boolean {
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const iv = intervals[mid]!;
    if (iv.end <= start) {
      lo = mid + 1;
    } else if (iv.start >= end) {
      hi = mid - 1;
    } else {
      return true;
    }
  }
  return false;
}

const TEMPLATE_FIELD_RE = /\{\{\s*[A-Za-z0-9_.-]+\s*\}\}/g;
/** What joins the fields of a template: names, schemes and punctuation. Everything else between them is a value. */
const BETWEEN_FIELDS_RE = /[\w.-]{1,64}=|\b(?:Bearer|Basic|Token|ApiKey)\b|[^\s;,&"'`:@=()[\]{}\\/|]+/gi;

/** A template's `{{field}}` is a name to fill in later and stays; the text around it is hidden as before. */
function hideAroundFields(text: string, span: RedactionSpan, out: RedactionSpan[]): boolean {
  const raw = text.slice(span.start, span.end);
  if (!raw.includes('{{')) return false;
  const fields = [...raw.matchAll(TEMPLATE_FIELD_RE)];
  if (fields.length === 0) return false;
  let from = 0;
  for (const field of [...fields, undefined]) {
    const to = field ? field.index : raw.length;
    for (const piece of raw.slice(from, to).matchAll(BETWEEN_FIELDS_RE)) {
      if (piece[0].endsWith('=') || !/[A-Za-z0-9]/.test(piece[0]) || /^(?:Bearer|Basic|Token|ApiKey)$/i.test(piece[0])) continue;
      const start = span.start + from + piece.index;
      out.push({ start, end: start + piece[0].length, replacement: '[REDACTED]', priority: span.priority });
    }
    from = to + (field ? field[0].length : 0);
  }
  return true;
}

/** Joins spans that overlap, so that each part of the text is replaced once. */
export function mergeSpans(text: string, spans: readonly RedactionSpan[]): readonly RedactionSpan[] {
  if (spans.length === 0) return spans;
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end || b.priority - a.priority);
  const merged: RedactionSpan[] = [];
  for (const span of sorted) {
    const prev = merged[merged.length - 1];
    if (!prev || span.start >= prev.end) {
      merged.push(span);
      continue;
    }
    if (span.end <= prev.end) continue;
    merged[merged.length - 1] = {
      start: prev.start,
      end: span.end,
      replacement: prev.quotePrefix !== undefined ? `${prev.quotePrefix}[REDACTED]` : '[REDACTED]',
      priority: Math.max(prev.priority, span.priority),
      quotePrefix: prev.quotePrefix,
    };
  }
  if (!text.includes('{{')) return merged;
  const out: RedactionSpan[] = [];
  for (const span of merged) {
    if (!hideAroundFields(text, span, out)) out.push(span);
  }
  return out;
}

/** Where a place in the text is once `applySpans` has replaced its spans. One inside of a span is behind what stands there then. */
export function placeAfterSpans(at: number, merged: readonly RedactionSpan[]): number {
  let moved = at;
  for (const { start, end, replacement } of merged) {
    if (start >= at) break;
    moved += replacement.length - (Math.min(end, at) - start);
  }
  return moved;
}

export function applySpans(text: string, merged: readonly RedactionSpan[]): string {
  if (merged.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const span of merged) {
    if (span.start > cursor) out += text.slice(cursor, span.start);
    out += span.replacement;
    cursor = span.end;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}
