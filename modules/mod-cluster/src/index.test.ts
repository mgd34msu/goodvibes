import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ClusterCoordinator } from './index.ts';

describe('mod-cluster', () => {
  test('routes jobs to lowest-load online capable node and skips draining or stale nodes', () => {
    const db = new Database(':memory:');
    try {
      let now = 1_000_000;
      const coord = new ClusterCoordinator(db, () => now);
      const a = coord.registerNode({ id: 'n-a', label: 'A', endpoint: 'https://a.tail.ts.net', capabilities: ['gpu', 'docker'], loadScore: 40 });
      const b = coord.registerNode({ id: 'n-b', label: 'B', endpoint: 'https://b.tail.ts.net', capabilities: ['gpu', 'docker'], loadScore: 15 });
      expect(coord.routeJob({ requiredCapabilities: ['gpu'] })?.id).toBe(b.id);

      coord.setDraining(b.id, true);
      expect(coord.routeJob({ requiredCapabilities: ['gpu'] })?.id).toBe(a.id);

      now += 120_000;
      expect(coord.routeJob({ requiredCapabilities: ['gpu'], staleAfterMs: 60_000 })).toBeNull();
      coord.heartbeat(a.id, 10);
      expect(coord.routeJob({ requiredCapabilities: ['gpu'], staleAfterMs: 60_000 })?.id).toBe(a.id);
    } finally {
      db.close();
    }
  });
});
