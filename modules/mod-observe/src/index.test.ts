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
});
