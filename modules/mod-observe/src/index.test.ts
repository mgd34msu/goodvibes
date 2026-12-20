import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ObserveService } from './index.ts';

describe('mod-observe', () => {
  test('aggregates token/cost usage and exports redacted diagnostic support bundles', () => {
    const db = new Database(':memory:');
    try {
      const secret = ['gv', 'support', 'secret', '999999'].join('_');
      const svc = new ObserveService(db, () => [secret]);
      svc.recordUsage({ sessionId: 's1', driverId: 'native', model: 'openai/gpt-5.4', inputTokens: 1000, outputTokens: 500, costUsd: 0.0075 });
      const sum = svc.summary(24);
      expect(sum.totalInputTokens).toBe(1000);
      expect(sum.totalOutputTokens).toBe(500);
      expect(sum.totalCostUsd).toBe(0.0075);

      const bundle = svc.exportSupportBundle(`Issue with key ${secret}`);
      expect(JSON.stringify(bundle)).not.toContain(secret);
    } finally {
      db.close();
    }
  });

  test('redacts secrets and credentialed URLs from recordUsage fields before persistence and in summary()', () => {
    const db = new Database(':memory:');
    try {
      const secret = ['gv', 'usage', 'secret', '776655'].join('_');
      const syntheticPass = ['demo', 'pass', '9988'].join('_');
      const credModelUrl = ['https', '//alice', `${syntheticPass}@llm.local/v1/${secret}`].join(':');
      const svc = new ObserveService(db, () => [secret]);
      svc.recordUsage({
        sessionId: `sess-${secret}`,
        driverId: `driver-${secret}`,
        model: credModelUrl,
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.01,
      });

      const stored = db.query<{ session_id: string; driver_id: string; model: string }, []>(
        'SELECT session_id, driver_id, model FROM mod_usage_ledger',
      ).get();
      expect(stored).toBeDefined();
      expect(stored!.session_id).not.toContain(secret);
      expect(stored!.driver_id).not.toContain(secret);
      expect(stored!.model).not.toContain(secret);
      expect(stored!.model).not.toContain(syntheticPass);

      const sum = svc.summary(24);
      expect(sum.byModel).toHaveLength(1);
      expect(sum.byModel[0]?.model).not.toContain(secret);
      expect(sum.byModel[0]?.model).not.toContain(syntheticPass);
    } finally {
      db.close();
    }
  });
});
