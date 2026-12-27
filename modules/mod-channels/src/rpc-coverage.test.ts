import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { ExposureTracker } from '@goodvibes/policy';
import { createChannelsModule } from './index.ts';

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
        eventId: 'ev_channels_test',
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

describe('mod-channels RPC coverage', () => {
  test('channels.dlq.replay replays failed outbound messages and enforces toCurrent when target changed', async () => {
    const db = new Database(':memory:');
    let shouldFail = true;
    const delivered: Array<{ id: string; target: string; text: string }> = [];
    try {
      const mod = createChannelsModule(
        db,
        new ExposureTracker(),
        async (profile, text) => {
          if (shouldFail) return { delivered: false };
          delivered.push({ id: profile.id, target: profile.target, text });
          return { delivered: true };
        },
      );
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      const profile = await harness.call('channels.upsertProfile', {
        id: 'ops_slack',
        kind: 'slack',
        label: 'Ops',
        target: '#ops',
      });
      if (!isRecord(profile) || typeof profile.id !== 'string') {
        throw new Error('Unexpected upsertProfile response');
      }

      // First send fails and lands in DLQ
      const sendRes = await harness.call('channels.send', { channelId: profile.id, text: 'Deploy alert' });
      expect(isRecord(sendRes) && sendRes.delivered).toBe(false);

      const queuedRes = await harness.call('channels.dlq.list', { status: 'queued' });
      expect(isRecord(queuedRes) && Array.isArray(queuedRes.items) && queuedRes.items.length === 1).toBe(true);
      const item1 = isRecord(queuedRes) && Array.isArray(queuedRes.items) ? queuedRes.items[0] : undefined;
      if (!isRecord(item1) || typeof item1.id !== 'string') {
        throw new Error('Unexpected DLQ item');
      }

      // Replay succeeds once destination recovers
      shouldFail = false;
      const replayRes = await harness.call('channels.dlq.replay', { id: item1.id });
      expect(isRecord(replayRes) && replayRes.delivered).toBe(true);
      expect(delivered).toEqual([{ id: 'ops_slack', target: '#ops', text: 'Deploy alert' }]);

      // Replaying an already replayed or unknown item fails
      await expect(harness.call('channels.dlq.replay', { id: item1.id })).rejects.toThrow(/already sent/);
      await expect(harness.call('channels.dlq.replay', { id: 'missing-dlq' })).rejects.toThrow(/already sent, or it is no longer kept/);

      // Second failed send, then retarget profile -> replay refuses without toCurrent: true
      shouldFail = true;
      await harness.call('channels.send', { channelId: profile.id, text: 'Moved alert' });
      const queued2 = await harness.call('channels.dlq.list', { status: 'queued' });
      const item2 = isRecord(queued2) && Array.isArray(queued2.items) ? queued2.items[0] : undefined;
      if (!isRecord(item2) || typeof item2.id !== 'string') {
        throw new Error('Unexpected second DLQ item');
      }

      await harness.call('channels.upsertProfile', {
        id: 'ops_slack',
        kind: 'slack',
        label: 'Ops',
        target: '#ops-new',
      });
      shouldFail = false;
      await expect(harness.call('channels.dlq.replay', { id: item2.id })).rejects.toMatchObject({ code: 'CHANNEL_MOVED' });

      const replayToCurrent = await harness.call('channels.dlq.replay', { id: item2.id, toCurrent: true });
      expect(isRecord(replayToCurrent) && replayToCurrent.delivered).toBe(true);
      expect(delivered[1]).toEqual({ id: 'ops_slack', target: '#ops-new', text: 'Moved alert' });

      // One the user does not want sent any more never goes out
      shouldFail = true;
      await harness.call('channels.send', { channelId: profile.id, text: 'Dropped alert' });
      shouldFail = false;
      const queued3 = await harness.call('channels.dlq.list', { status: 'queued' });
      const item3 = isRecord(queued3) && Array.isArray(queued3.items) ? queued3.items[0] : undefined;
      if (!isRecord(item3) || typeof item3.id !== 'string') {
        throw new Error('Unexpected third DLQ item');
      }
      await harness.call('channels.dlq.discard', { id: item3.id });
      await expect(harness.call('channels.dlq.replay', { id: item3.id, toCurrent: true })).rejects.toThrow(/no longer kept/);
      expect(delivered).toHaveLength(2);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('channels.removeProfile deletes configured profile and reports false when absent', async () => {
    const db = new Database(':memory:');
    try {
      const mod = createChannelsModule(db, new ExposureTracker());
      const harness = makeRpcHarness();
      await mod.setup(harness.ctx);

      expect(await harness.call('channels.removeProfile', { id: 'nonexistent' })).toEqual({ removed: false });

      await harness.call('channels.upsertProfile', {
        id: 'alerts_ch',
        kind: 'slack',
        label: 'Alerts',
        target: '#alerts',
      });
      const before = await harness.call('channels.listProfiles', {});
      expect(isRecord(before) && Array.isArray(before.profiles) && before.profiles.length).toBe(1);

      expect(await harness.call('channels.removeProfile', { id: 'alerts_ch' })).toEqual({ removed: true });
      expect(await harness.call('channels.removeProfile', { id: 'alerts_ch' })).toEqual({ removed: false });

      const after = await harness.call('channels.listProfiles', {});
      expect(isRecord(after) && Array.isArray(after.profiles) && after.profiles.length).toBe(0);

      await expect(harness.call('channels.removeProfile', { id: '' })).rejects.toThrow();

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
