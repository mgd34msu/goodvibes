import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { TriggerEngine } from './index.ts';

describe('mod-triggers', () => {
  test('matches event rules and respects bounded cooldown windows', () => {
    const db = new Database(':memory:');
    try {
      const eng = new TriggerEngine(db);
      eng.create({ name: 'CI fail', eventType: 'ci.failed', contains: 'lint', actionPrompt: 'Fix lint', cooldownMs: 60_000 });
      expect(eng.evaluate('ci.failed', 'lint error', 1000).length).toBe(1);
      expect(eng.evaluate('ci.failed', 'lint error', 5000).length).toBe(0);
      expect(eng.evaluate('ci.failed', 'lint error', 70_000).length).toBe(1);
    } finally {
      db.close();
    }
  });
});
