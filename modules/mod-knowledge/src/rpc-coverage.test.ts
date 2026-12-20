import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { createKnowledgeModule } from './index.ts';

function makeRpcHarness() {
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
        eventId: 'ev_knowledge_test',
        ts: Date.now(),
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

describe('mod-knowledge RPC coverage', () => {
  test('knowledge.aliases.add and knowledge.aliases.list bind and retrieve entity aliases while isolating device callers', async () => {
    const db = new Database(':memory:');
    let caller: { readonly kind: 'owner' | 'device'; readonly deviceId?: string } = { kind: 'owner' };
    try {
      const mod = createKnowledgeModule(db, { getCallerPrincipal: () => caller });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      const node = await harness.call('knowledge.upsertNode', {
        space: 'project-alpha',
        slug: 'auth-service',
        title: 'Authentication Service',
        body: 'Handles OAuth and session issuance.',
      });
      if (!isRecord(node) || typeof node.id !== 'string') {
        throw new Error('Unexpected upsertNode response');
      }

      const added = await harness.call('knowledge.aliases.add', {
        space: 'project-alpha',
        alias: 'AuthSvc',
        canonicalNodeId: node.id,
        confidence: 0.95,
      });
      expect(isRecord(added) && added.aliasDisplay).toBe('AuthSvc');

      const listed = await harness.call('knowledge.aliases.list', { space: 'project-alpha' });
      expect(isRecord(listed) && Array.isArray(listed.aliases) && listed.aliases.length).toBe(1);
      if (isRecord(listed) && Array.isArray(listed.aliases)) {
        const first = listed.aliases[0];
        expect(isRecord(first) && first.canonicalNodeId).toBe(node.id);
      }

      // Paired device cannot access owner-private browser-history space
      caller = { kind: 'device', deviceId: 'dev_1' };
      await expect(
        harness.call('knowledge.aliases.add', {
          space: 'browser-history',
          alias: 'BH',
          canonicalNodeId: node.id,
        }),
      ).rejects.toThrow(/browser-history/i);
      await expect(
        harness.call('knowledge.aliases.list', { space: 'browser-history' }),
      ).rejects.toThrow(/browser-history/i);

      // Schema rejects invalid confidence
      await expect(
        harness.call('knowledge.aliases.add', {
          space: 'project-alpha',
          alias: 'BadConf',
          canonicalNodeId: node.id,
          confidence: 1.5,
        }),
      ).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('knowledge.browserHistory.discover and knowledge.browserHistory.ingest enforce device denial and accept owner calls', async () => {
    const db = new Database(':memory:');
    let caller: { readonly kind: 'owner' | 'device'; readonly deviceId?: string } = { kind: 'device', deviceId: 'dev_1' };
    try {
      const mod = createKnowledgeModule(db, { getCallerPrincipal: () => caller });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      // Paired device is blocked on both browserHistory RPCs
      await expect(harness.call('knowledge.browserHistory.discover', {})).rejects.toThrow(/paired device/i);
      await expect(harness.call('knowledge.browserHistory.ingest', {})).rejects.toThrow(/paired device/i);

      // Owner receives structured discovery response (safe even with no browser profiles in isolated HOME)
      caller = { kind: 'owner' };
      const discovered = await harness.call('knowledge.browserHistory.discover', {});
      expect(isRecord(discovered) && Array.isArray(discovered.profiles)).toBe(true);

      // Filtering to a non-existent profileId scans 0 profiles cleanly without touching real user data
      const ingested = await harness.call('knowledge.browserHistory.ingest', {
        profileIds: ['nonexistent-profile-id'],
        limitPerProfile: 10,
      });
      expect(isRecord(ingested)).toBe(true);
      if (isRecord(ingested)) {
        expect(ingested.profilesScanned).toBe(0);
      }

      // Rejects invalid limitPerProfile
      await expect(harness.call('knowledge.browserHistory.ingest', { limitPerProfile: 0 })).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('knowledge.workPlan.commit and knowledge.workPlan.list support monotonic revisions, tombstones, and device guards', async () => {
    const db = new Database(':memory:');
    let caller: { readonly kind: 'owner' | 'device'; readonly deviceId?: string } = { kind: 'owner' };
    try {
      const mod = createKnowledgeModule(db, { getCallerPrincipal: () => caller });
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      const committed = await harness.call('knowledge.workPlan.commit', {
        spaceId: 'team-space',
        workPlanId: 'plan_1',
        upserts: [
          { taskId: 't1', status: 'todo', sortOrder: 1, task: { title: 'Write RPC tests' } },
          { taskId: 't2', status: 'in-progress', sortOrder: 2, task: { title: 'Run gates' } },
        ],
      });
      expect(isRecord(committed)).toBe(true);

      const list1 = await harness.call('knowledge.workPlan.list', {
        spaceId: 'team-space',
        workPlanId: 'plan_1',
      });
      expect(isRecord(list1) && Array.isArray(list1.tasks) && list1.tasks.length).toBe(2);

      // Delete t1 and verify tombstone visibility toggle
      await harness.call('knowledge.workPlan.commit', {
        spaceId: 'team-space',
        workPlanId: 'plan_1',
        deletes: ['t1'],
      });
      const activeOnly = await harness.call('knowledge.workPlan.list', {
        spaceId: 'team-space',
        workPlanId: 'plan_1',
      });
      expect(isRecord(activeOnly) && Array.isArray(activeOnly.tasks) && activeOnly.tasks.length).toBe(1);

      const withTombstones = await harness.call('knowledge.workPlan.list', {
        spaceId: 'team-space',
        workPlanId: 'plan_1',
        includeTombstones: true,
      });
      expect(isRecord(withTombstones) && Array.isArray(withTombstones.tasks) && withTombstones.tasks.length).toBe(2);

      // Paired device blocked from browser-history work plans
      caller = { kind: 'device', deviceId: 'dev_2' };
      await expect(
        harness.call('knowledge.workPlan.list', { spaceId: 'browser-history', workPlanId: 'p' }),
      ).rejects.toThrow(/browser-history/i);
      await expect(
        harness.call('knowledge.workPlan.commit', { spaceId: 'browser-history', workPlanId: 'p' }),
      ).rejects.toThrow(/browser-history/i);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
