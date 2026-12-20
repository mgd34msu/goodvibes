import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { matchesCondition, toObservation } from './extract.ts';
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

  test('numeric operators reject empty, whitespace-only, or non-numeric targetValue without coercing to 0', () => {
    const obs = toObservation(1);
    for (const op of ['gt', 'gte', 'lt', 'lte'] as const) {
      expect(matchesCondition({ operator: op, current: obs, targetValue: '' })).toBe(false);
      expect(matchesCondition({ operator: op, current: obs, targetValue: '   ' })).toBe(false);
      expect(matchesCondition({ operator: op, current: obs, targetValue: 'NaN' })).toBe(false);
      expect(matchesCondition({ operator: op, current: obs, targetValue: 'Infinity' })).toBe(false);
    }
    expect(matchesCondition({ operator: 'gt', current: obs, targetValue: '0' })).toBe(true);
    expect(matchesCondition({ operator: 'gte', current: obs, targetValue: ' 1 ' })).toBe(true);

    const db = new Database(':memory:');
    try {
      const eng = new TriggerEngine(db);
      for (const op of ['gt', 'gte', 'lt', 'lte'] as const) {
        expect(() =>
          eng.create({ name: 'blank', eventType: 'metric', operator: op, targetValue: '', actionPrompt: 'alert' }),
        ).toThrow(/finite numeric targetValue/i);
        expect(() =>
          eng.create({ name: 'spaces', eventType: 'metric', operator: op, targetValue: '   ', actionPrompt: 'alert' }),
        ).toThrow(/finite numeric targetValue/i);
        expect(() =>
          eng.create({ name: 'missing', eventType: 'metric', operator: op, actionPrompt: 'alert' }),
        ).toThrow(/finite numeric targetValue/i);
        expect(() =>
          eng.create({ name: 'nan', eventType: 'metric', operator: op, targetValue: 'abc', actionPrompt: 'alert' }),
        ).toThrow(/finite numeric targetValue/i);
      }
      const valid = eng.create({ name: 'valid', eventType: 'metric', operator: 'gt', targetValue: '5', actionPrompt: 'alert' });
      expect(valid.targetValue).toBe('5');
      expect(eng.evaluate('metric', '10', 1000)).toHaveLength(1);
      expect(eng.evaluate('metric', '2', 2000)).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
