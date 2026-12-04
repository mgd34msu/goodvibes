/**
 * RuntimeMeter, lightweight OTel-compatible metric instruments.
 *
 * Provides Counter, Histogram, and Gauge instruments without depending
 * on the @opentelemetry/* packages.
 *
 * All operations are synchronous and allocation-light. Label sets are
 * serialised to a stable string key for Map lookups.
 */
import type {
  Counter,
  Gauge,
  Histogram,
  HistogramSnapshot,
  MeterConfig,
  MetricLabels,
} from './types.js';
import { filterMetricLabels } from './api-helpers.js';

// ── Label key serialisation ─────────────────────────────────────────────────────

interface NormalizedLabelSet {
  readonly key: string;
  readonly labels: Readonly<Record<string, string>>;
}

/**
 * Filter labels through the cardinality allowlist and produce both a lossless
 * collision-free Map key (`JSON.stringify` of sorted `[k, v]` pairs) and a
 * frozen string-map copy so commas or `=` inside values never collide or forge
 * non-allowlisted attributes on export.
 */
function normalizeRecordedLabels(labels?: MetricLabels): NormalizedLabelSet {
  if (!labels) return { key: '[]', labels: Object.freeze({}) };
  const filtered = filterMetricLabels(labels) as MetricLabels;
  const keys = Object.keys(filtered).sort();
  if (keys.length === 0) return { key: '[]', labels: Object.freeze({}) };
  const entries: [string, string][] = [];
  const copy: Record<string, string> = {};
  for (const k of keys) {
    const str = String(filtered[k]);
    entries.push([k, str]);
    copy[k] = str;
  }
  return { key: JSON.stringify(entries), labels: Object.freeze(copy) };
}

// ── CounterImpl ──────────────────────────────────────────────────────────────────

/** Snapshot of all recorded series in a {@link RuntimeMeter} (for OTLP `v1/metrics` export). */
export interface RuntimeMeterCounterSeries {
  readonly name: string;
  readonly points: readonly { readonly labels: Readonly<Record<string, string>>; readonly value: number }[];
}

export interface RuntimeMeterHistogramSeries {
  readonly name: string;
  readonly points: readonly { readonly labels: Readonly<Record<string, string>>; readonly snapshot: HistogramSnapshot }[];
}

export interface RuntimeMeterGaugeSeries {
  readonly name: string;
  readonly points: readonly { readonly labels: Readonly<Record<string, string>>; readonly value: number }[];
}

export interface RuntimeMeterSnapshot {
  readonly scope: string;
  /** Epoch milliseconds when this meter (or its last reset) began accumulating cumulative series. */
  readonly startedAtMs: number;
  readonly counters: readonly RuntimeMeterCounterSeries[];
  readonly histograms: readonly RuntimeMeterHistogramSeries[];
  readonly gauges: readonly RuntimeMeterGaugeSeries[];
}

interface CounterEntry {
  readonly labels: Readonly<Record<string, string>>;
  value: number;
}

class CounterImpl implements Counter {
  private readonly _values = new Map<string, CounterEntry>();

  add(delta = 1, labels?: MetricLabels): void {
    if (!Number.isFinite(delta) || delta < 0) return; // Counters are finite and monotonically increasing
    const { key, labels: normalized } = normalizeRecordedLabels(labels);
    const existing = this._values.get(key);
    if (existing === undefined) {
      this._values.set(key, { labels: normalized, value: delta });
    } else {
      existing.value += delta;
    }
  }

  value(labels?: MetricLabels): number {
    return this._values.get(normalizeRecordedLabels(labels).key)?.value ?? 0;
  }

  _entries(): { readonly labels: Readonly<Record<string, string>>; readonly value: number }[] {
    return [...this._values.values()].map((entry) => ({ labels: entry.labels, value: entry.value }));
  }

  /** reset all accumulated values (for test isolation). */
  _clear(): void {
    this._values.clear();
  }
}

// ── HistogramImpl ─────────────────────────────────────────────────────────────

interface HistogramAccumulator {
  readonly labels: Readonly<Record<string, string>>;
  count: number;
  sum: number;
  min: number;
  max: number;
}

class HistogramImpl implements Histogram {
  private readonly _accumulators = new Map<string, HistogramAccumulator>();

  record(value: number, labels?: MetricLabels): void {
    if (!Number.isFinite(value)) return;
    const { key, labels: normalized } = normalizeRecordedLabels(labels);
    const acc = this._accumulators.get(key);
    if (acc === undefined) {
      this._accumulators.set(key, { labels: normalized, count: 1, sum: value, min: value, max: value });
    } else {
      acc.count += 1;
      acc.sum += value;
      if (value < acc.min) acc.min = value;
      if (value > acc.max) acc.max = value;
    }
  }

  snapshot(labels?: MetricLabels): HistogramSnapshot {
    const acc = this._accumulators.get(normalizeRecordedLabels(labels).key);
    if (!acc) {
      return { count: 0, sum: 0, min: 0, max: 0, mean: 0 };
    }
    return {
      count: acc.count,
      sum: acc.sum,
      min: acc.min,
      max: acc.max,
      mean: acc.count > 0 ? acc.sum / acc.count : 0,
    };
  }

  _entries(): { readonly labels: Readonly<Record<string, string>>; readonly snapshot: HistogramSnapshot }[] {
    return [...this._accumulators.values()].map((acc) => ({
      labels: acc.labels,
      snapshot: {
        count: acc.count,
        sum: acc.sum,
        min: acc.min,
        max: acc.max,
        mean: acc.count > 0 ? acc.sum / acc.count : 0,
      },
    }));
  }

  /** reset all accumulated values (for test isolation). */
  _clear(): void {
    this._accumulators.clear();
  }
}

// ── GaugeImpl ───────────────────────────────────────────────────────────────────

interface GaugeEntry {
  readonly labels: Readonly<Record<string, string>>;
  value: number;
}

class GaugeImpl implements Gauge {
  private readonly _values = new Map<string, GaugeEntry>();

  set(value: number, labels?: MetricLabels): void {
    if (!Number.isFinite(value)) return;
    const { key, labels: normalized } = normalizeRecordedLabels(labels);
    const existing = this._values.get(key);
    if (existing === undefined) {
      this._values.set(key, { labels: normalized, value });
    } else {
      existing.value = value;
    }
  }

  value(labels?: MetricLabels): number {
    return this._values.get(normalizeRecordedLabels(labels).key)?.value ?? 0;
  }

  _entries(): { readonly labels: Readonly<Record<string, string>>; readonly value: number }[] {
    return [...this._values.values()].map((entry) => ({ labels: entry.labels, value: entry.value }));
  }

  /** reset all accumulated values (for test isolation). */
  _clear(): void {
    this._values.clear();
  }
}

// ── RuntimeMeter ────────────────────────────────────────────────────────────

/**
 * RuntimeMeter, creates and caches named metric instruments.
 *
 * Usage:
 * ```ts
 * const turns = meter.counter('turn.completed');
 * turns.add(1, { provider: 'anthropic' });
 *
 * const latency = meter.histogram('llm.latency.ms');
 * latency.record(342, { model: 'claude-3-5-sonnet' });
 *
 * const activeConns = meter.gauge('mcp.connections.active');
 * activeConns.set(3);
 * ```
 */
export class RuntimeMeter {
  private readonly config: MeterConfig;
  private readonly _counters = new Map<string, Counter>();
  private readonly _histograms = new Map<string, Histogram>();
  private readonly _gauges = new Map<string, Gauge>();
  private _startedAtMs = Date.now();

  constructor(config: MeterConfig) {
    this.config = config;
  }

  /** Return the meter's instrumentation scope name. */
  get scope(): string {
    return this.config.scope;
  }

  /**
   * Get or create a named counter (monotonically increasing).
   * Repeated calls with the same name return the same instrument.
   */
  counter(name: string): Counter {
    let c = this._counters.get(name);
    if (!c) {
      c = new CounterImpl();
      this._counters.set(name, c);
    }
    return c;
  }

  /**
   * Get or create a named histogram (distribution of values).
   * Repeated calls with the same name return the same instrument.
   */
  histogram(name: string): Histogram {
    let h = this._histograms.get(name);
    if (!h) {
      h = new HistogramImpl();
      this._histograms.set(name, h);
    }
    return h;
  }

  /**
   * Get or create a named gauge (point-in-time value).
   * Repeated calls with the same name return the same instrument.
   */
  gauge(name: string): Gauge {
    let g = this._gauges.get(name);
    if (!g) {
      g = new GaugeImpl();
      this._gauges.set(name, g);
    }
    return g;
  }

  /** Return a read-only snapshot of every recorded counter, histogram, and gauge series. */
  snapshotAll(): RuntimeMeterSnapshot {
    const counters: RuntimeMeterCounterSeries[] = [];
    for (const [name, c] of this._counters) {
      const points = (c as CounterImpl)._entries();
      if (points.length > 0) counters.push({ name, points });
    }
    const histograms: RuntimeMeterHistogramSeries[] = [];
    for (const [name, h] of this._histograms) {
      const points = (h as HistogramImpl)._entries();
      if (points.length > 0) histograms.push({ name, points });
    }
    const gauges: RuntimeMeterGaugeSeries[] = [];
    for (const [name, g] of this._gauges) {
      const points = (g as GaugeImpl)._entries();
      if (points.length > 0) gauges.push({ name, points });
    }
    return { scope: this.config.scope, startedAtMs: this._startedAtMs, counters, histograms, gauges };
  }

  /**
   * Reset all accumulated values on every registered instrument.
   * Intended for test isolation only, clears counter sums, histogram accumulators,
   * and gauge values on the singleton meter so tests do not bleed state.
   */
  reset(): void {
    this._startedAtMs = Date.now();
    for (const c of this._counters.values()) {
      (c as CounterImpl)._clear();
    }
    for (const h of this._histograms.values()) {
      (h as HistogramImpl)._clear();
    }
    for (const g of this._gauges.values()) {
      (g as GaugeImpl)._clear();
    }
  }
}
