import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { MAX_LEASE_TTL_MS, MIN_LEASE_TTL_MS } from './keep-awake-remote.ts';
import { PowerManager, type PowerManagerOptions } from './manager.ts';
import type { PowerSleepEdgeEvent } from './types.ts';

export * from './types.ts';
export * from './child-hygiene.ts';
export * from './linux-logind.ts';
export * from './darwin-caffeinate.ts';
export * from './sleep-edge-watch.ts';
export * from './work-signals.ts';
export * from './keep-awake-remote.ts';
export * from './manager.ts';

const KeepAwakePolicyModeSchema = z.enum([
  'off',
  'while-active',
  'always-while-remote-enabled',
  'manual',
]);

const PowerInhibitModeSchema = z.enum(['block', 'delay']);

const WorkSignalKindSchema = z.enum([
  'activeTurns',
  'activeRemoteSessions',
  'activeClusterWork',
  'activeSchedules',
]);

const PowerKeepAwakeAcquireSchema = z.object({
  leaseId: z.string().trim().min(1).max(120).optional(),
  reason: z.string().trim().min(1).max(200).optional(),
  ttlMs: z.number().int().min(MIN_LEASE_TTL_MS).max(MAX_LEASE_TTL_MS).optional(),
  source: z.string().trim().min(1).max(64).optional(),
}).strict().optional();

const PowerKeepAwakeReleaseSchema = z.object({
  leaseId: z.string().trim().min(1).max(120).optional(),
  all: z.boolean().optional(),
}).strict().optional();

const PowerKeepAwakeSetSchema = z.object({
  enabled: z.boolean(),
}).strict();

const PowerPolicySetSchema = z.object({
  mode: KeepAwakePolicyModeSchema.optional(),
  allowOnBattery: z.boolean().optional(),
  inhibitWhileWorking: z.boolean().optional(),
  workInhibitMaxMinutes: z.number().int().min(1).max(1_440).optional(),
  defaultLeaseTtlMs: z.number().int().min(MIN_LEASE_TTL_MS).max(MAX_LEASE_TTL_MS).optional(),
  maxLeaseTtlMs: z.number().int().min(MIN_LEASE_TTL_MS).max(MAX_LEASE_TTL_MS).optional(),
  inhibitMode: PowerInhibitModeSchema.optional(),
  remoteEnabled: z.boolean().optional(),
}).strict();

const PowerSleepHistorySchema = z.object({
  limit: z.number().int().min(1).max(200).optional(),
}).strict().optional();

const PowerWorkSignalSetSchema = z.object({
  signal: WorkSignalKindSchema,
  action: z.enum(['set', 'increment', 'decrement']).optional(),
  count: z.number().int().min(0).max(10_000).optional(),
  id: z.string().trim().min(1).max(120).optional(),
  reason: z.string().trim().min(1).max(200).optional(),
}).strict();

export interface PowerModuleOptions {
  readonly managerOptions?: PowerManagerOptions | undefined;
  readonly onBeforeSleep?: ((event: PowerSleepEdgeEvent) => void | Promise<void>) | undefined;
  readonly onWake?: ((event: PowerSleepEdgeEvent) => void | Promise<void>) | undefined;
}

/**
 * Create the strictly lazy `mod-power` opt-in module.
 * Zero timers, zero child processes, and zero SQLite tables are allocated while
 * disabled; `setup()` starts the `PowerManager` and registers the full RPC
 * surface; `dispose()` gracefully stops all watchers, timers, and OS inhibitors.
 */
export function createPowerModule(
  providedManager?: PowerManager,
  onManagerReady?: (mgr: PowerManager | null) => void,
  options?: PowerModuleOptions,
): GoodVibesModule {
  let activeManager: PowerManager | null = null;
  let unsubSleepEdge: (() => void) | null = null;
  let pendingDispose: Promise<void> | null = null;
  let lifecycleGen = 0;
  let managerReadyNotified = false;

  const requireManager = (): PowerManager => {
    if (!activeManager) {
      throw new Error('mod-power is not active');
    }
    return activeManager;
  };

  const trackTeardown = (target: PowerManager): Promise<void> => {
    const teardown = target.dispose().catch(() => undefined);
    const prev = pendingDispose;
    const chained = Promise.allSettled([
      prev ?? Promise.resolve(),
      teardown,
    ]).then(() => undefined).finally(() => {
      if (pendingDispose === chained) pendingDispose = null;
    });
    pendingDispose = chained;
    return teardown;
  };

  return defineModule({
    manifest: {
      id: 'mod-power',
      name: 'Power & Keep-Awake',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description:
        'OS sleep inhibition via Linux logind (systemd-inhibit/D-Bus) or macOS caffeinate, sleep-edge monitoring, work-signal refcounting, and remote keep-awake policy',
      capabilities: [
        'power.status',
        'power.keepAwake.acquire',
        'power.keepAwake.release',
        'power.keepAwake.list',
        'power.keepAwake.set',
        'power.policy.get',
        'power.policy.set',
        'power.sleepHistory',
        'power.workSignal.set',
      ],
    },

    async setup(ctx) {
      const setupGen = ++lifecycleGen;
      const prevManager = activeManager;
      const prevUnsub = unsubSleepEdge;
      unsubSleepEdge = null;
      activeManager = null;
      if (prevUnsub) {
        try {
          prevUnsub();
        } catch {
          // Best-effort cleanup of superseded sleep-edge subscription
        }
      }
      if (prevManager && prevManager !== providedManager) {
        if (onManagerReady && managerReadyNotified) {
          managerReadyNotified = false;
          try {
            onManagerReady(null);
          } catch {
            // Best-effort cleanup notification for superseded manager
          }
        }
        await trackTeardown(prevManager);
        if (lifecycleGen !== setupGen) {
          return;
        }
      }

      const mgr = providedManager ?? new PowerManager(options?.managerOptions);
      activeManager = mgr;
      let localUnsubSleepEdge: (() => void) | null = null;
      let notifiedReady = false;
      try {
        await mgr.start();
        if (activeManager !== mgr || lifecycleGen !== setupGen) {
          if (!providedManager) {
            await trackTeardown(mgr);
          }
          return;
        }
        if (options?.onBeforeSleep || options?.onWake) {
          localUnsubSleepEdge = mgr.onSleepEdge({
            onBeforeSleep: options.onBeforeSleep,
            onWake: options.onWake,
          });
          unsubSleepEdge = localUnsubSleepEdge;
        }
        if (onManagerReady) {
          managerReadyNotified = true;
          try {
            onManagerReady(mgr);
          } catch (err) {
            if (activeManager === mgr && lifecycleGen === setupGen) {
              managerReadyNotified = false;
            }
            throw err;
          }
          if (activeManager === mgr && lifecycleGen === setupGen) {
            notifiedReady = true;
          }
        }
        if (activeManager !== mgr || lifecycleGen !== setupGen) {
          if (localUnsubSleepEdge) {
            if (unsubSleepEdge === localUnsubSleepEdge) {
              unsubSleepEdge = null;
            }
            try {
              localUnsubSleepEdge();
            } catch {
              // Best-effort cleanup of superseded sleep-edge subscription
            }
          }
          if (!providedManager) {
            await trackTeardown(mgr);
          }
          return;
        }

        ctx.registerRpc({
          method: 'power.status',
          riskClass: 'read',
          description: 'Inspect current OS sleep-inhibition state, policy, work signals, leases, and sleep-edge status',
          inputSchema: z.object({}).strict().optional(),
          handler: async () => requireManager().status(),
        });

        ctx.registerRpc({
          method: 'power.keepAwake.acquire',
          riskClass: 'admin',
          description: 'Acquire or renew a bounded-TTL (max 24h) keep-awake lease',
          inputSchema: PowerKeepAwakeAcquireSchema,
          handler: async (p) => {
            const cleanReason = p?.reason ? redactLocalText(p.reason) : undefined;
            return requireManager().acquireKeepAwake({
              leaseId: p?.leaseId,
              reason: cleanReason,
              ttlMs: p?.ttlMs,
              source: p?.source ?? 'rpc:keepAwake',
            });
          },
        });

        ctx.registerRpc({
          method: 'power.keepAwake.release',
          riskClass: 'admin',
          description: 'Release one keep-awake lease by leaseId or all active keep-awake leases',
          inputSchema: PowerKeepAwakeReleaseSchema,
          handler: async (p) => requireManager().releaseKeepAwake({
            leaseId: p?.leaseId,
            all: p?.all,
          }),
        });

        ctx.registerRpc({
          method: 'power.keepAwake.list',
          riskClass: 'read',
          description: 'List active keep-awake leases with redacted reasons and expiration timestamps',
          inputSchema: z.object({}).strict().optional(),
          handler: async () => ({
            leases: requireManager().listKeepAwakeLeases(),
          }),
        });

        ctx.registerRpc({
          method: 'power.keepAwake.set',
          riskClass: 'admin',
          description: 'Toggle the owner daemon-held keep-awake switch',
          inputSchema: PowerKeepAwakeSetSchema,
          handler: async (p) => requireManager().setKeepAwake(p.enabled),
        });

        ctx.registerRpc({
          method: 'power.policy.get',
          riskClass: 'read',
          description: 'Inspect current keep-awake and battery power policy',
          inputSchema: z.object({}).strict().optional(),
          handler: async () => requireManager().getPolicy(),
        });

        ctx.registerRpc({
          method: 'power.policy.set',
          riskClass: 'admin',
          description: 'Update keep-awake policy mode, battery allowance, work cap, or remote-enabled flag',
          inputSchema: PowerPolicySetSchema,
          handler: async (p) => requireManager().setPolicy(p),
        });

        ctx.registerRpc({
          method: 'power.sleepHistory',
          riskClass: 'read',
          description: 'Inspect bounded sleep/wake transition timestamps for reconnection diagnostics',
          inputSchema: PowerSleepHistorySchema,
          handler: async (p) => ({
            events: requireManager().getSleepHistory(p?.limit),
          }),
        });

        ctx.registerRpc({
          method: 'power.workSignal.set',
          riskClass: 'admin',
          description: 'Update reference-counted work signals (activeTurns, activeRemoteSessions, activeClusterWork, activeSchedules)',
          inputSchema: PowerWorkSignalSetSchema,
          handler: async (p) => requireManager().setWorkSignal({
            signal: p.signal,
            action: p.action,
            count: p.count,
            id: p.id,
            reason: p.reason ? redactLocalText(p.reason) : undefined,
          }),
        });
      } catch (err) {
        if (localUnsubSleepEdge) {
          if (unsubSleepEdge === localUnsubSleepEdge) {
            unsubSleepEdge = null;
          }
          try {
            localUnsubSleepEdge();
          } catch {
            // Best-effort rollback of sleep-edge subscription
          }
        }
        if (notifiedReady && activeManager === mgr && lifecycleGen === setupGen) {
          managerReadyNotified = false;
          try {
            onManagerReady?.(null);
          } catch {
            // Best-effort rollback notification
          }
        }
        if (!providedManager || (activeManager === mgr && lifecycleGen === setupGen)) {
          await trackTeardown(mgr);
        }
        if (activeManager === mgr && lifecycleGen === setupGen) {
          activeManager = null;
        }
        throw err;
      }
    },

    async dispose() {
      lifecycleGen += 1;
      const unsub = unsubSleepEdge;
      unsubSleepEdge = null;
      const mgr = activeManager;
      activeManager = null;

      let firstError: unknown;
      let hasError = false;
      const recordError = (err: unknown): void => {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
      };

      if (unsub) {
        try {
          unsub();
        } catch (err) {
          recordError(err);
        }
      }

      if (onManagerReady && managerReadyNotified) {
        managerReadyNotified = false;
        try {
          onManagerReady(null);
        } catch (err) {
          recordError(err);
        }
      }

      if (mgr) {
        const prev = pendingDispose;
        const p = (async () => {
          const results = await Promise.allSettled([
            prev ?? Promise.resolve(),
            mgr.dispose(),
          ]);
          const firstFailure = results.find(
            (r): r is PromiseRejectedResult => r.status === 'rejected',
          );
          if (firstFailure) {
            throw firstFailure.reason;
          }
        })().finally(() => {
          if (pendingDispose === p) pendingDispose = null;
        });
        pendingDispose = p;
        try {
          await p;
        } catch (err) {
          recordError(err);
        }
      } else if (pendingDispose) {
        try {
          await pendingDispose;
        } catch (err) {
          recordError(err);
        }
      }

      if (hasError) {
        throw firstError;
      }
    },
  });
}
