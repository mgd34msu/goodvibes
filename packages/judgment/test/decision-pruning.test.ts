// Proves: Deleting old decisions keeps every newer one and every one the user answered or was found right or wrong, each with its questions and notes, also when it was left in the middle.
// Red when: Such a decision, its notes, or a question set it still names is deleted with the old ones.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isoTime, OWNER_ANSWERS, SqliteDecisionLog, type DecisionNote, type NewDecisionEntry } from '../src/index.ts';

const LIMIT = '2026-11-01T00:00:00.000Z';
const OLD = '2026-10-01T00:00:00.000Z';
const NEW = '2026-11-20T00:00:00.000Z';

const answered = (at: string, question: string): NewDecisionEntry => ({
  at: isoTime(new Date(at)), context: { battery: 'engine.gate.exec', site: 'gate.exec' }, requestedModel: 'jev-latest',
  questions: { network: { type: 'noul', question } }, latencyMs: 210, requestId: 'req', status: 'answered', model: 'jev-1.13',
  answers: { network: { type: 'noul', noul: 0.91 } }, usage: { inputTokens: 120, outputTokens: 3 },
});
const action = (text: string): DecisionNote => ({ kind: 'action', action: text });
const truth: DecisionNote = {
  kind: 'truth',
  truth: { source: 'outcome', checks: [{ fixture: '', aspect: 'network', expected: 'yes', got: 'yes', signal: 0.91, outcome: 'act', correct: true }] },
};

describe('deleting old decisions', () => {
  const cleanup: (() => void)[] = [];
  afterEach(() => { for (const step of cleanup.splice(0)) step(); });

  test('keeps the newer and the marked ones whole, and goes on where it was left', () => {
    const dir = mkdtempSync(join(tmpdir(), 'old-decisions-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    using log = new SqliteDecisionLog(join(dir, 'decisions.db'));

    const record = (entry: NewDecisionEntry, ...notes: readonly DecisionNote[]) => {
      const id = log.record(entry);
      for (const note of notes) log.attach(id, note);
      return id;
    };
    const old = Array.from({ length: 60 }, (_, index) => record(answered(OLD, index % 2 ? 'Shared?' : 'Only asked long ago?'), action('allow')));
    const kept = [
      record(answered(OLD, 'Shared?'), action('allow'), truth),
      record(answered(OLD, 'Allowed by the user?'), action('ask'), action(OWNER_ANSWERS.approved)),
      record(answered(OLD, 'Refused by the user?'), action('ask'), action(OWNER_ANSWERS.denied)),
      record(answered(NEW, 'Shared?'), action('allow')),
    ];
    const asBefore = kept.map((id) => log.get(id));
    const there = (): number => old.filter((id) => log.get(id) !== undefined).length;

    log.forget(LIMIT).next();
    const afterFirst = there();
    expect(afterFirst).toBeGreaterThan(0);
    expect(afterFirst).toBeLessThan(old.length);

    for (const _ of log.forget(LIMIT)) { /* to its end */ }
    expect(there()).toBe(0);
    expect(kept.map((id) => log.get(id))).toEqual(asBefore);
  });
});
