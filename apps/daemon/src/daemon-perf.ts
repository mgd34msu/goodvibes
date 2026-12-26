import type { ModuleContext, RpcCall, RpcMethodRegistration } from '@goodvibes/contracts';
import type { ModuleRegistry } from '@goodvibes/kernel';
import type { DaemonContext } from './daemon-context.ts';

export type DaemonBootPhase = 'lockMs' | 'vaultMs' | 'sqliteMs' | 'modulesMs' | 'listenMs';

export interface DaemonBootTiming {
  readonly lockMs: number;
  readonly vaultMs: number;
  readonly sqliteMs: number;
  readonly modulesMs: number;
  readonly listenMs: number;
  readonly totalBootMs: number;
  readonly startedAt: number;
}

export interface DaemonBootTimer {
  startPhase(phase: DaemonBootPhase): void;
  endPhase(phase: DaemonBootPhase): number;
  finish(): DaemonBootTiming;
  snapshot(): DaemonBootTiming;
}

function roundMs(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms * 100) / 100;
}

export function createDaemonBootTimer(
  clockNow: () => number = Date.now,
  perfNow: () => number = () => performance.now(),
): DaemonBootTimer {
  const bootStartPerf = perfNow();
  const phaseStarts = new Map<DaemonBootPhase, number>();
  const phaseDurations: Record<DaemonBootPhase, number> = {
    lockMs: 0,
    vaultMs: 0,
    sqliteMs: 0,
    modulesMs: 0,
    listenMs: 0,
  };
  let finalized: DaemonBootTiming | null = null;

  const startPhase = (phase: DaemonBootPhase): void => {
    phaseStarts.set(phase, perfNow());
  };

  const endPhase = (phase: DaemonBootPhase): number => {
    const started = phaseStarts.get(phase);
    phaseStarts.delete(phase);
    if (started === undefined) return phaseDurations[phase];
    const elapsed = roundMs(perfNow() - started);
    phaseDurations[phase] = roundMs(phaseDurations[phase] + elapsed);
    return elapsed;
  };

  const buildSnapshot = (): DaemonBootTiming => ({
    lockMs: phaseDurations.lockMs,
    vaultMs: phaseDurations.vaultMs,
    sqliteMs: phaseDurations.sqliteMs,
    modulesMs: phaseDurations.modulesMs,
    listenMs: phaseDurations.listenMs,
    totalBootMs: roundMs(perfNow() - bootStartPerf),
    startedAt: clockNow(),
  });

  const finish = (): DaemonBootTiming => {
    finalized = buildSnapshot();
    return finalized;
  };

  const snapshot = (): DaemonBootTiming => finalized ?? buildSnapshot();

  return {
    startPhase,
    endPhase,
    finish,
    snapshot,
  };
}

/**
 * Latency budgets (ms) for non-streaming control-plane RPCs.
 * Exceeding a budget logs a structured warning and records a violation in `daemon.perf.metrics`.
 */
export const CONTROL_PLANE_RPC_BUDGET_MS: Readonly<Record<string, number>> = {
  'shell.snapshot': 100,
  'session.detail': 100,
  'session.list': 100,
  'project.list': 100,
  'fleet.status': 100,
  'approval.resolve': 50,
  'autonomy.set': 50,
  'autonomy.get': 50,
  'settings.get': 50,
  'settings.set': 50,
  'modules.list': 50,
  'daemon.status': 50,
  'daemon.health': 50,
  'daemon.transport.metrics': 50,
  'daemon.perf.metrics': 50,
};

export interface RpcBudgetViolationRecord {
  readonly method: string;
  readonly elapsedMs: number;
  readonly budgetMs: number;
  readonly ts: number;
}

export interface ControlPlaneRpcLatencyMetric {
  readonly count: number;
  readonly budgetMs: number;
  readonly budgetExceededCount: number;
  readonly lastMs: number;
  readonly maxMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
}

export interface DaemonRpcBudgetMonitorOptions {
  readonly budgetsMs?: Readonly<Record<string, number>> | undefined;
  readonly clockNow?: (() => number) | undefined;
  readonly perfNow?: (() => number) | undefined;
  readonly onBudgetExceeded?: ((violation: RpcBudgetViolationRecord) => void) | undefined;
}

export interface DaemonRpcBudgetMonitor {
  wrapModuleContext(ctx: ModuleContext): ModuleContext;
  recordLatency(method: string, elapsedMs: number): void;
  getLocalLatencyMetrics(): Readonly<Record<string, ControlPlaneRpcLatencyMetric>>;
  getBudgetViolations(): readonly RpcBudgetViolationRecord[];
}

interface MethodSamplesBucket {
  count: number;
  budgetExceededCount: number;
  lastMs: number;
  maxMs: number;
  readonly samples: number[];
  sampleIdx: number;
}

const MAX_SAMPLES_PER_METHOD = 128;
const MAX_VIOLATION_HISTORY = 64;

function percentileFromSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[rank] ?? 0;
}

export function createDaemonRpcBudgetMonitor(
  opts: DaemonRpcBudgetMonitorOptions = {},
): DaemonRpcBudgetMonitor {
  const budgets = opts.budgetsMs ?? CONTROL_PLANE_RPC_BUDGET_MS;
  const clockNow = opts.clockNow ?? Date.now;
  const perfNow = opts.perfNow ?? (() => performance.now());
  const onBudgetExceeded = opts.onBudgetExceeded ?? ((violation: RpcBudgetViolationRecord) => {
    console.warn(JSON.stringify({
      level: 'warn',
      event: 'rpc.budget_exceeded',
      method: violation.method,
      elapsedMs: violation.elapsedMs,
      budgetMs: violation.budgetMs,
      ts: violation.ts,
    }));
  });

  const buckets = new Map<string, MethodSamplesBucket>();
  const violations: RpcBudgetViolationRecord[] = [];

  const recordLatency = (method: string, rawElapsedMs: number): void => {
    const budgetMs = budgets[method];
    if (budgetMs === undefined) return;
    const elapsedMs = roundMs(rawElapsedMs);
    let bucket = buckets.get(method);
    if (!bucket) {
      bucket = {
        count: 0,
        budgetExceededCount: 0,
        lastMs: 0,
        maxMs: 0,
        samples: [],
        sampleIdx: 0,
      };
      buckets.set(method, bucket);
    }
    bucket.count += 1;
    bucket.lastMs = elapsedMs;
    if (elapsedMs > bucket.maxMs) {
      bucket.maxMs = elapsedMs;
    }
    if (bucket.samples.length < MAX_SAMPLES_PER_METHOD) {
      bucket.samples.push(elapsedMs);
    } else {
      bucket.samples[bucket.sampleIdx] = elapsedMs;
      bucket.sampleIdx = (bucket.sampleIdx + 1) % MAX_SAMPLES_PER_METHOD;
    }
    if (elapsedMs > budgetMs) {
      bucket.budgetExceededCount += 1;
      const violation: RpcBudgetViolationRecord = {
        method,
        elapsedMs,
        budgetMs,
        ts: clockNow(),
      };
      violations.push(violation);
      if (violations.length > MAX_VIOLATION_HISTORY) {
        violations.shift();
      }
      try {
        onBudgetExceeded(violation);
      } catch {
        // Structured warning emission never disrupts RPC responses
      }
    }
  };

  const wrapModuleContext = (ctx: ModuleContext): ModuleContext => ({
    ...ctx,
    registerRpc: <TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) => {
      if (budgets[reg.method] === undefined) {
        ctx.registerRpc(reg);
        return;
      }
      ctx.registerRpc({
        ...reg,
        handler: async (input: TInput, call?: RpcCall): Promise<TOutput> => {
          const started = perfNow();
          try {
            return await reg.handler(input, call);
          } finally {
            recordLatency(reg.method, perfNow() - started);
          }
        },
      });
    },
  });

  const getLocalLatencyMetrics = (): Readonly<Record<string, ControlPlaneRpcLatencyMetric>> => {
    const out: Record<string, ControlPlaneRpcLatencyMetric> = {};
    for (const [method, bucket] of buckets.entries()) {
      const budgetMs = budgets[method] ?? 0;
      const sorted = [...bucket.samples].sort((a, b) => a - b);
      out[method] = {
        count: bucket.count,
        budgetMs,
        budgetExceededCount: bucket.budgetExceededCount,
        lastMs: bucket.lastMs,
        maxMs: bucket.maxMs,
        p50Ms: percentileFromSorted(sorted, 0.5),
        p95Ms: percentileFromSorted(sorted, 0.95),
      };
    }
    return out;
  };

  const getBudgetViolations = (): readonly RpcBudgetViolationRecord[] => [...violations];

  return {
    wrapModuleContext,
    recordLatency,
    getLocalLatencyMetrics,
    getBudgetViolations,
  };
}

function isZeroArgMethod(value: unknown): value is () => unknown {
  return typeof value === 'function';
}

export function readRegistryRpcLatencyMetrics(registry: ModuleRegistry): unknown {
  const candidate: unknown = Reflect.get(registry, 'getRpcLatencyMetrics');
  if (isZeroArgMethod(candidate)) {
    return candidate.call(registry);
  }
  return undefined;
}

export function buildTransportMetricsSnapshot(daemon: DaemonContext): Record<string, unknown> {
  const registryRpcLatency = readRegistryRpcLatencyMetrics(daemon.registry);
  return {
    ws: daemon.live.hub?.getMetrics() ?? {
      connectedClients: 0,
      subscribedClients: 0,
      memoizedSerializationHits: 0,
      memoizedSerializationMisses: 0,
      broadcastDeliveries: 0,
    },
    sseClients: daemon.auth.activeSseClients.size,
    wsOutboxes: daemon.auth.activeWsOutboxes.size,
    wsEventsDropped: daemon.auth.getWsEventsDropped(),
    outboxWorker: daemon.engine.getOutboxWorkerStats(),
    bootTiming: daemon.getBootTiming(),
    rpcLatency: registryRpcLatency ?? {
      methods: daemon.rpcBudgetMonitor.getLocalLatencyMetrics(),
    },
  };
}

export function buildDaemonPerfMetricsSnapshot(daemon: DaemonContext): Record<string, unknown> {
  const registryRpcLatency = readRegistryRpcLatencyMetrics(daemon.registry);
  const localControlPlaneLatency = daemon.rpcBudgetMonitor.getLocalLatencyMetrics();
  return {
    bootTiming: daemon.getBootTiming(),
    rpcLatency: registryRpcLatency ?? {
      methods: localControlPlaneLatency,
    },
    controlPlaneBudgetsMs: CONTROL_PLANE_RPC_BUDGET_MS,
    controlPlaneLatency: localControlPlaneLatency,
    budgetViolations: daemon.rpcBudgetMonitor.getBudgetViolations(),
  };
}
