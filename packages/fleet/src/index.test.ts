import { describe, expect, test } from 'bun:test';
import { EventSink } from '@goodvibes/kernel';
import { FleetCoordinator } from './index.ts';

describe('fleet', () => {
  test('hides always-on background services by default while showing active subagents & open harnesses', () => {
    const sink = new EventSink(':memory:');
    try {
      const fleet = new FleetCoordinator(sink);
      fleet.upsertNode({ label: 'Daemon heartbeat', kind: 'background-service', driverId: 'native', status: 'idle', isBackgroundService: true });
      fleet.upsertNode({ label: 'CI watch poller', kind: 'background-service', driverId: 'native', status: 'idle', isBackgroundService: true });
      const active = fleet.upsertNode({ label: 'Claude Code worker', kind: 'external-harness', driverId: 'claude-code', status: 'running' });

      // Default view shows ONLY active user work / open harnesses
      const defaultList = fleet.listNodes(false);
      expect(defaultList.length).toBe(1);
      expect(defaultList[0]?.label).toBe('Claude Code worker');

      // Opt-in toggle reveals background platform services
      expect(fleet.listNodes(true).length).toBe(3);

      const stopped = fleet.stopNode(active.id);
      expect(stopped?.status).toBe('done');
    } finally {
      sink.close();
    }
  });
});
