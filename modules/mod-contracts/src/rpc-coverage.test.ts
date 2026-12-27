import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { createContractsModule } from './index.ts';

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
        eventId: 'ev_contracts_test',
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

describe('mod-contracts RPC coverage', () => {
  test('contracts.amend, contracts.checks.list, and contracts.tasks.update mutate and inspect contracts properly', async () => {
    const db = new Database(':memory:');
    try {
      const mod = createContractsModule(db);
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      const created = await harness.call('contracts.create', {
        projectId: 'proj_1',
        title: 'Ship OAuth',
        goal: 'Add PKCE OAuth login flow',
        criteria: ['All unit tests pass', 'Zero lint errors'],
      });
      if (!isRecord(created) || typeof created.id !== 'string') {
        throw new Error('Unexpected contracts.create response');
      }
      const contractId = created.id;

      // contracts.checks.list returns empty checks array initially + policy drift boolean
      const initialChecks = await harness.call('contracts.checks.list', { contractId, limit: 10 });
      expect(isRecord(initialChecks)).toBe(true);
      if (isRecord(initialChecks)) {
        expect(initialChecks.checks).toEqual([]);
        expect(typeof initialChecks.needsRecheckForPolicy).toBe('boolean');
      }
      await expect(harness.call('contracts.checks.list', { contractId, limit: 0 })).rejects.toThrow();

      // contracts.amend adds criteria, updates stakes, and records amendment history
      const amended = await harness.call('contracts.amend', {
        contractId,
        instruction: 'Require strict redirect URI pinning',
        add: ['Redirect URI exact-match enforced'],
        stakes: 'critical',
      });
      expect(isRecord(amended)).toBe(true);
      if (isRecord(amended)) {
        expect(amended.contractId).toBe(contractId);
        expect(amended.instruction).toBe('Require strict redirect URI pinning');
      }

      const detail = await harness.call('contracts.detail', { contractId });
      expect(isRecord(detail) && isRecord(detail.contract)).toBe(true);
      if (isRecord(detail) && isRecord(detail.contract)) {
        expect(detail.contract.stakes).toBe('critical');
        expect(Array.isArray(detail.amendments) && detail.amendments.length).toBe(1);
      }

      // contracts.amend rejects unknown contractId and cancelled contracts
      await expect(
        harness.call('contracts.amend', { contractId: 'missing_contract', instruction: 'Update' }),
      ).rejects.toMatchObject({ code: 'CONTRACT_NOT_FOUND' });

      await expect(
        harness.call('contracts.amend', { contractId, instruction: '   ' }),
      ).rejects.toThrow();

      // contracts.tasks.update transitions task status and attaches evidence
      const task = await harness.call('contracts.tasks.add', {
        contractId,
        title: 'Implement PKCE verifier',
      });
      if (!isRecord(task) || typeof task.id !== 'string') {
        throw new Error('Unexpected contracts.tasks.add response');
      }

      expect(
        await harness.call('contracts.tasks.update', {
          taskId: task.id,
          status: 'completed',
          evidence: '24/24 unit tests passing',
        }),
      ).toEqual({ updated: true });

      const afterTask = await harness.call('contracts.detail', { contractId });
      if (isRecord(afterTask) && Array.isArray(afterTask.tasks)) {
        const updatedTask = afterTask.tasks.find((t) => isRecord(t) && t.id === task.id);
        expect(isRecord(updatedTask) && updatedTask.status).toBe('completed');
        expect(isRecord(updatedTask) && updatedTask.evidence).toBe('24/24 unit tests passing');
      }

      expect(
        await harness.call('contracts.tasks.update', {
          taskId: 'nonexistent_task',
          status: 'failed',
        }),
      ).toEqual({ updated: false });

      // Rejects invalid status enum
      await expect(
        harness.call('contracts.tasks.update', { taskId: task.id, status: 'unknown' }),
      ).rejects.toThrow();

      // Amending cancelled contract fails closed
      await harness.call('contracts.updateStatus', { contractId, status: 'cancelled' });
      await expect(
        harness.call('contracts.amend', { contractId, instruction: 'Too late' }),
      ).rejects.toThrow(/cancelled/i);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
