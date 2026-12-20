import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { createClusterModule, createEphemeralClusterSecretStore, FakeClusterClock } from './index.ts';

function makeRpcHarness(now: () => number) {
  const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
  const ctx: ModuleContext = {
    registerRpc(reg) {
      handlers.set(reg.method, async (raw: unknown) => {
        const parsed = reg.inputSchema.parse(raw);
        return reg.handler(parsed);
      });
    },
    publishEvent(event, sessionId): EventEnvelope {
      return {
        seq: 1,
        eventId: 'ev_cluster_test',
        ts: now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
  };
  return {
    ctx,
    async call(method: string, raw?: unknown): Promise<unknown> {
      const fn = handlers.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return fn(raw);
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

describe('mod-cluster RPC coverage', () => {
  test('cluster.group.members, cluster.group.rename, cluster.group.leave, and cluster.mesh.stop operate cleanly', async () => {
    const db = new Database(':memory:');
    const clock = new FakeClusterClock(1_764_000_000_000);
    const secretStore = createEphemeralClusterSecretStore();
    try {
      const mod = createClusterModule(db, {
        nodeId: 'node-alpha',
        label: 'Alpha',
        clock,
        secretStore,
      });
      const harness = makeRpcHarness(() => clock.now());
      await mod.setup(harness.ctx);

      // Before joining a group, members is empty and rename rejects
      const emptyMembers = await harness.call('cluster.group.members', {});
      expect(emptyMembers).toEqual({ members: [] });
      await expect(harness.call('cluster.group.rename', { name: 'Orphan' })).rejects.toThrow(/not in a cluster group/i);

      // Create group
      await harness.call('cluster.group.create', {
        name: 'Primary Mesh',
        joinKey: ['cluster', 'join', 'test', '9999'].join('-'),
      });

      const membersRes = await harness.call('cluster.group.members', {});
      expect(isRecord(membersRes) && Array.isArray(membersRes.members)).toBe(true);
      if (isRecord(membersRes) && Array.isArray(membersRes.members)) {
        expect(membersRes.members.length).toBe(1);
        const self = membersRes.members[0];
        expect(isRecord(self) && self.nodeId).toBe('node-alpha');
      }

      // Rename group and verify status reflects new name
      expect(await harness.call('cluster.group.rename', { name: 'Renamed Mesh' })).toEqual({ ok: true });
      const statusAfterRename = await harness.call('cluster.status', {});
      expect(isRecord(statusAfterRename) && isRecord(statusAfterRename.group) && statusAfterRename.group.groupName).toBe('Renamed Mesh');

      // Strict schema rejects empty name and extra keys
      await expect(harness.call('cluster.group.rename', { name: '   ' })).rejects.toThrow();
      await expect(harness.call('cluster.group.rename', { name: 'Valid', extra: true })).rejects.toThrow();

      // cluster.mesh.stop is idempotent even when mesh was never started
      expect(await harness.call('cluster.mesh.stop', {})).toEqual({ ok: true });
      expect(await harness.call('cluster.mesh.stop', {})).toEqual({ ok: true });

      // Leave group clears membership and blocks subsequent rename
      expect(await harness.call('cluster.group.leave', {})).toEqual({ ok: true });
      expect(await harness.call('cluster.group.members', {})).toEqual({ members: [] });
      await expect(harness.call('cluster.group.rename', { name: 'After Leave' })).rejects.toThrow(/not in a cluster group/i);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
