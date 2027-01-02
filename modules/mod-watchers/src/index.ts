import type { Database } from 'bun:sqlite';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  defineModule,
  StartedFromSchema,
  StoppedError,
  unrefTimer,
  type GoodVibesModule,
  type ProjectResolver,
  type SessionEvent,
  type StartedFrom,
} from '@goodvibes/contracts';
import { MAX_DEBOUNCE_MS, WatcherRegistry, type WatcherChange, type WatcherChangeEvent, type WatcherRecord } from './registry.ts';

export * from './registry.ts';

/** So much of a long list is answered at once. */
const PAGE = 100;
/** So many of the last changes are listed. */
const CHANGES_LISTED = 20;

/** A watcher in the list, with the first of what it can't watch. */
function shown(registry: WatcherRegistry, record: WatcherRecord): WatcherRecord & Record<string, unknown> {
  const { notWatched = [], ...state } = registry.describe(record.id) ?? {};
  return { ...record, ...state, notWatched: notWatched.slice(0, 3), notWatchedCount: notWatched.length };
}

function lastChanges(registry: WatcherRegistry): object[] {
  const last: object[] = [];
  for (const { changes, timestamp } of [...registry.getRecentEvents()].reverse()) {
    for (const { watcherId, path, eventKind } of changes.slice(last.length - CHANGES_LISTED).reverse()) last.push({ watcherId, path, eventKind, at: timestamp });
    if (last.length >= CHANGES_LISTED) break;
  }
  return last;
}

export function createWatchersModule(
  registryOrDb?: WatcherRegistry | Database,
  options?: {
    readonly onChanges?: ((changes: readonly WatcherChange[]) => Promise<void> | void) | undefined;
    readonly onChange?: ((change: WatcherChange) => Promise<void> | void) | undefined;
    readonly publishWatcherEvent?: ((event: WatcherChangeEvent) => Promise<void> | void) | undefined;
    readonly mapToSessionEvent?: ((event: WatcherChangeEvent) => SessionEvent | null) | undefined;
    readonly pollIntervalMs?: number | undefined;
    readonly isOn?: (() => boolean) | undefined;
    readonly enableLiveWatch?: boolean | undefined;
    readonly onReady?: ((registry: WatcherRegistry | null) => void) | undefined;
    readonly resolveProject?: ProjectResolver | undefined;
  },
): GoodVibesModule {
  /** A folder outside every project may be watched too, but then the watcher belongs to none. */
  const projectOfRoot = (workspaceRoot: string): string | undefined => {
    try {
      return options?.resolveProject?.({ cwd: workspaceRoot });
    } catch {
      return undefined;
    }
  };
  const projectForNew = (asked: string | undefined, from: StartedFrom | undefined, workspaceRoot: string): string | undefined => {
    if (!options?.resolveProject) return asked;
    if (asked) return options.resolveProject({ projectId: asked });
    return from ? options.resolveProject(from) : projectOfRoot(workspaceRoot);
  };
  const injectedRegistry = registryOrDb instanceof WatcherRegistry ? registryOrDb : undefined;
  let registry: WatcherRegistry | undefined = injectedRegistry;
  const db: Database | undefined = registryOrDb && !(registryOrDb instanceof WatcherRegistry) ? registryOrDb : undefined;
  let poller: ReturnType<typeof setInterval> | null = null;
  let unsubscribeEvents: (() => void) | null = null;
  let disposed = false;
  let generation = 0;
  const getRegistry = (): WatcherRegistry => {
    registry ??= new WatcherRegistry(db, {
      onChanges: options?.onChanges,
      onChange: options?.onChange,
      publishWatcherEvent: options?.publishWatcherEvent,
      isOn: options?.isOn,
      enableLiveWatch: options?.enableLiveWatch ?? true,
    });
    return registry;
  };
  return defineModule({
    manifest: {
      id: 'mod-watchers',
      name: 'Workspace Watchers',
      version: '4.7.2',
      kind: 'tool-pack',
      description: 'Watches files, folders of any size and name patterns in your projects, tells apart what GoodVibes wrote itself, and names what it can\'t watch',
      capabilities: [
        'watchers.register',
        'watchers.list',
        'watchers.notWatched',
        'watchers.poll',
        'watchers.pause',
        'watchers.resume',
        'watchers.remove',
      ],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      const ns = ctx.getStorageNamespace?.();
      ns?.registerOwnedTables(['mod_watchers']);
      if (poller) { clearInterval(poller); poller = null; }
      if (unsubscribeEvents) { unsubscribeEvents(); unsubscribeEvents = null; }
      const reg = getRegistry();
      reg.onListChanged = () => ctx.listChanged?.('watchers');
      if (injectedRegistry) {
        injectedRegistry.reattachAllLiveWatches();
      }
      const assertActive = (): WatcherRegistry => {
        if (disposed || gen !== generation || !registry) {
          throw new Error('The watchers were switched off meanwhile, or GoodVibes stopped.');
        }
        return reg;
      };
      // Bridge watcher change events to ModuleContext.publishEvent (and module callbacks for injected registries)
      // even when mod-triggers / onChanges is disabled.
      unsubscribeEvents = reg.subscribe((event) => {
        if (disposed || gen !== generation) return;
        if (injectedRegistry) {
          if (options?.onChanges) {
            const cb = options.onChanges;
            void Promise.resolve().then(() => cb(event.changes)).catch(() => {});
          }
          if (options?.onChange) {
            const cb = options.onChange;
            for (const change of event.changes) {
              void Promise.resolve().then(() => cb(change)).catch(() => {});
            }
          }
          if (options?.publishWatcherEvent) {
            const cb = options.publishWatcherEvent;
            void Promise.resolve().then(() => cb(event)).catch(() => {});
          }
        }
        if (options?.mapToSessionEvent) {
          const mapped = options.mapToSessionEvent(event);
          if (mapped) {
            try {
              ctx.publishEvent(mapped);
            } catch {
              // Ignore publish errors during teardown
            }
          }
        }
      });
      if (options?.resolveProject) reg.assignProjects(projectOfRoot);
      options?.onReady?.(reg);
      if (options?.pollIntervalMs && options.pollIntervalMs >= 1_000) {
        poller = setInterval(() => {
          if (!disposed && gen === generation) return reg.lookAgain().catch(() => {});
        }, options.pollIntervalMs);
        unrefTimer(poller);
      }
      ctx.registerRpc({
        method: 'watchers.register',
        riskClass: 'admin',
        description: 'Register a live file, directory, or glob workspace watcher',
        inputSchema: z.object({
          projectId: z.string().trim().min(1).max(128).optional(),
          from: StartedFromSchema.optional(),
          workspaceRoot: z.string().min(1, 'The folder of the project is missing').describe('The full path of the project. Any other is seen from the folder the service runs in'),
          path: z.string().min(1),
          label: z.string().optional(),
          kind: z.enum(['file', 'directory', 'glob']).optional(),
          globPattern: z.string().min(1).optional(),
          recursive: z.boolean().optional(),
          debounceMs: z.number().int().min(0).max(MAX_DEBOUNCE_MS).optional(),
        }),
        handler: async ({ from, ...input }) => {
          const active = assertActive();
          const workspaceRoot = resolve(input.workspaceRoot);
          return shown(active, active.register({
            ...input,
            workspaceRoot,
            projectId: projectForNew(input.projectId, from, workspaceRoot),
          }));
        },
      });
      ctx.registerRpc({
        method: 'watchers.list',
        riskClass: 'read',
        description: 'List the watchers, how many files each of them watches, what it can\'t watch, and the last changes',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const active = assertActive();
          return {
            watchers: active.list().map((record) => shown(active, record)),
            activeHandles: active.activeHandleCount(),
            recentChanges: lastChanges(active),
          };
        },
      });
      ctx.registerRpc({
        method: 'watchers.notWatched',
        riskClass: 'read',
        description: 'List everything below the folder of a watcher that it can\'t watch, with the reason',
        inputSchema: z.object({ id: z.string().min(1), offset: z.number().int().min(0).optional() }),
        handler: async ({ id, offset = 0 }) => {
          const { notWatched } = assertActive().describe(id) ?? {};
          if (!notWatched) throw new Error(`Watcher not found: ${id}`);
          return { notWatched: notWatched.slice(offset, offset + PAGE), total: notWatched.length };
        },
      });
      ctx.registerRpc({
        method: 'watchers.poll',
        riskClass: 'write',
        description: 'Look through everything that is watched now, and report the changed files',
        inputSchema: z.object({}).optional(),
        handler: async (_input, call) => {
          const changes = await assertActive().pollAsync(call?.signal);
          assertActive().emitChanges(changes);
          if (call?.signal.aborted) {
            const found = changes.length.toLocaleString('en-US');
            throw new StoppedError(`Stopped before everything was looked through.${changes.length > 0 ? ` Changes found until then: ${found}` : ''}`);
          }
          return { changes: changes.slice(0, PAGE), total: changes.length };
        },
      });
      ctx.registerRpc({
        method: 'watchers.pause',
        riskClass: 'admin',
        description: 'Pause a workspace watcher and release its OS handles',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const watcher = assertActive().pause(p.id);
          if (!watcher) throw new Error(`Watcher not found: ${p.id}`);
          return watcher;
        },
      });
      ctx.registerRpc({
        method: 'watchers.resume',
        riskClass: 'admin',
        description: 'Resume a paused workspace watcher',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const watcher = assertActive().resume(p.id);
          if (!watcher) throw new Error(`Watcher not found: ${p.id}`);
          return watcher;
        },
      });
      ctx.registerRpc({
        method: 'watchers.remove',
        riskClass: 'admin',
        description: 'Remove a watcher and close its OS handles',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: assertActive().remove(p.id) }),
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      if (poller) { clearInterval(poller); poller = null; }
      if (unsubscribeEvents) { unsubscribeEvents(); unsubscribeEvents = null; }
      options?.onReady?.(null);
      if (injectedRegistry) {
        injectedRegistry.detachAllLiveWatches();
      } else {
        registry?.clear();
        registry = undefined;
      }
    },
  });
}
