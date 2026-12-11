import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  defineModule,
  DriverIdSchema,
  type DriverId,
  type FleetNodeRecord,
  type GoodVibesModule,
} from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';

/**
 * Fleet Coordinator: tracks active subagents, open external CLI harnesses, and
 * background platform services. Always-on upkeep (daemon heartbeat, CI poller,
 * watcher loops) is tagged `isBackgroundService: true` so the UI hides it by
 * default behind an explicit toggle.
 */
export class FleetCoordinator {
  constructor(
    private readonly sink: EventSink,
    private readonly onStopNode?: (node: FleetNodeRecord) => void,
  ) {}

  upsertNode(input: {
    readonly id?: string | undefined;
    readonly parentId?: string | undefined;
    readonly label: string;
    readonly kind: FleetNodeRecord['kind'];
    readonly driverId?: DriverId | undefined;
    readonly status: FleetNodeRecord['status'];
    readonly isBackgroundService?: boolean | undefined;
    readonly sessionId?: string | undefined;
  }): FleetNodeRecord {
    const node: FleetNodeRecord = {
      id: input.id ?? `fleet_${randomUUID().slice(0, 8)}`,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      label: input.label,
      kind: input.kind,
      ...(input.driverId !== undefined ? { driverId: input.driverId } : {}),
      status: input.status,
      isBackgroundService: input.isBackgroundService ?? input.kind === 'background-service',
      updatedAt: Date.now(),
    };
    this.sink.commit([{ event: { type: 'fleet.upserted', node } }]);
    return node;
  }

  listNodes(includeBackground = false): FleetNodeRecord[] {
    const all = this.sink.listFleetNodes();
    return includeBackground ? all : all.filter((n) => !n.isBackgroundService);
  }

  /** Mark a node finished (e.g. turn settled) without firing operator cancellation. */
  finishNode(nodeId: string): FleetNodeRecord | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const finished: FleetNodeRecord = { ...existing, status: 'done', updatedAt: Date.now() };
    this.sink.commit([{ event: { type: 'fleet.upserted', node: finished } }]);
    return finished;
  }

  /** Operator-initiated stop: fires `onStopNode` cancellation callback and marks done. */
  stopNode(nodeId: string): FleetNodeRecord | undefined {
    const existing = this.sink.listFleetNodes().find((n) => n.id === nodeId);
    if (!existing) return undefined;
    this.onStopNode?.(existing);
    const stopped: FleetNodeRecord = { ...existing, status: 'done', updatedAt: Date.now() };
    this.sink.commit([{ event: { type: 'fleet.upserted', node: stopped } }]);
    return stopped;
  }

  removeNode(nodeId: string): void {
    this.sink.commit([{ event: { type: 'fleet.removed', nodeId } }]);
  }

  cleanFinishedNodes(): number {
    const finished = this.listNodes(false).filter((n) => n.status === 'done' || n.status === 'error');
    for (const node of finished) {
      this.removeNode(node.id);
    }
    return finished.length;
  }
}

export function createFleetModule(fleet: FleetCoordinator): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'fleet',
      name: 'Agent Fleet & Harnesses',
      version: '4.0.0-alpha.1',
      kind: 'core',
      description: 'Active subagents and external CLI harnesses (background services hidden by default)',
      capabilities: ['fleet.list', 'fleet.register', 'fleet.stop', 'fleet.clean'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'fleet.list',
        riskClass: 'read',
        description: 'List active fleet nodes (hiding background services unless requested)',
        inputSchema: z.object({ includeBackground: z.boolean().optional() }).optional(),
        handler: async (p) => ({ nodes: fleet.listNodes(p?.includeBackground ?? false) }),
      });
      ctx.registerRpc({
        method: 'fleet.register',
        riskClass: 'write',
        description: 'Register or update a fleet node',
        inputSchema: z.object({
          id: z.string().optional(),
          parentId: z.string().optional(),
          label: z.string().min(1),
          kind: z.enum(['session', 'subagent', 'external-harness', 'background-service']),
          driverId: DriverIdSchema.optional(),
          status: z.enum(['running', 'idle', 'waiting', 'done', 'error']),
          isBackgroundService: z.boolean().optional(),
          sessionId: z.string().optional(),
        }),
        handler: async (p) => fleet.upsertNode(p),
      });
      ctx.registerRpc({
        method: 'fleet.stop',
        riskClass: 'exec',
        description: 'Stop an active fleet worker',
        inputSchema: z.object({ nodeId: z.string().min(1) }),
        handler: async (p) => {
          const stopped = fleet.stopNode(p.nodeId);
          return { ok: Boolean(stopped), node: stopped };
        },
      });
      ctx.registerRpc({
        method: 'fleet.clean',
        riskClass: 'write',
        description: 'Remove finished (done/error) non-background fleet nodes',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ cleaned: fleet.cleanFinishedNodes() }),
      });
    },
  });
}
