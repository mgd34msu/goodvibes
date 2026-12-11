import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ExposureTracker } from '@goodvibes/policy-jev';
import { ChannelManager } from './index.ts';

describe('mod-channels', () => {
  test('marks target session exposed on inbound channel messages and sends outbound', async () => {
    const db = new Database(':memory:');
    try {
      const exposure = new ExposureTracker();
      const delivered: string[] = [];
      const mgr = new ChannelManager(db, exposure, async (_p, text) => { delivered.push(text); return { delivered: true }; });
      const ch = mgr.upsertProfile({ kind: 'slack', label: 'Ops', target: '#ops' });
      mgr.receiveInbound({ channelId: ch.id, sender: 'external-user', content: 'Deploy now', sessionId: 'sess-1' });
      expect(exposure.isExposed('sess-1')).toBe(true);
      await mgr.send(ch.id, 'Ack');
      expect(delivered).toEqual(['Ack']);
    } finally {
      db.close();
    }
  });
});
