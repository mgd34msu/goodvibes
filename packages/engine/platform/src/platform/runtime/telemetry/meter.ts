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

/**
 * Serialise a label set to a stable, deterministic string key.
 * Sorts keys to ensure `{a:1,b:2}` and `{b:2,a:1}` produce the same key.
 */
function labelKey(labels?: MetricLabels): string {
  if (!labels || Object.keys(labels).length === 0) return '__default__';
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${labels[k]}`)
    .join(',');
}

/** Writes and reads key on the same allowlisted labels, so a read of a recorded series finds it. */
function recordedLabelKey(labels?: MetricLabels): string {
  return labelKey(labels ? (filterMetricLabels(labels) as MetricLabels) : labels);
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
  readonly counters: readonly RuntimeMeterCounterSeries[];
  readonly histograms: readonly RuntimeMeterHistogramSeries[];
  readonly gauges: readonly RuntimeMeterGaugeSeries[];
}

function parseLabelKey(key: string): Record<string, string> {
  if (!key || key === '__default__') return {};
  const out: Record<string, string> = {};
  for (const part of key.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

class CounterImpl implements Counter {
  private readonly _values = new Map<string, number>();

  add(delta = 1, labels?: MetricLabels): void {
    if (delta < 0) return; // Counters are monotonically increasing
    const key = recordedLabelKey(labels);
    this._values.set(key, (this._values.get(key) ?? 0) + delta);
  }

  value(labels?: MetricLabels): number {
    return this._values.get(recordedLabelKey(labels)) ?? 0;
  }

  _entries(): { readonly labels: Readonly<Record<string, string>>; readonly value: number }[] {
    return [...this._values.entries()].map(([k, value]) => ({ labels: parseLabelKey(k), value }));
  }

  /** reset all accumulated values (for test isolation). */
  _clear(): void {
    this._values.clear();
  }
}

// ── HistogramImpl ─────────────────────────────────────────────────────────────

interface HistogramAccumulator {
  count: number;
  sum: number;
  min: number;
  max: number;
}

class HistogramImpl implements Histogram {
  private readonly _accumulators = new Map<string, HistogramAccumulator>();

  record(value: number, labels?: MetricLabels): void {
    const key = recordedLabelKey(labels);
    const acc = this._accumulators.get(key);
    if (acc === undefined) {
      this._accumulators.set(key, { count: 1, sum: value, min: value, max: value });
    } else {
      acc.count += 1;
      acc.sum += value;
      if (value < acc.min) acc.min = value;
      if (value > acc.max) acc.max = value;
    }
  }

  snapshot(labels?: MetricLabels): HistogramSnapshot {
    const acc = this._accumulators.get(recordedLabelKey(labels));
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
    return [...this._accumulators.entries()].map(([k, acc]) => ({
      labels: parseLabelKey(k),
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

class GaugeImpl implements Gauge {
  private readonly _values = new Map<string, number>();

  set(value: number, labels?: MetricLabels): void {
    this._values.set(recordedLabelKey(labels), value);
  }

  value(labels?: MetricLabels): number {
    return this._values.get(recordedLabelKey(labels)) ?? 0;
  }

  _entries(): { readonly labels: Readonly<Record<string, string>>; readonly value: number }[] {
    return [...this._values.entries()].map(([k, value]) => ({ labels: parseLabelKey(k), value }));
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
    return { scope: this.config.scope, counters, histograms, gauges };
  }

  /**
   * Reset all accumulated values on every registered instrument.
   * Intended for test isolation only, clears counter sums, histogram accumulators,
   * and gauge values on the singleton meter so tests do not bleed state.
   */
  reset(): void {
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
