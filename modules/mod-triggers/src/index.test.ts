import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  test('redacts custom getExtraSecrets values across rules, observations, firings, stream watchers, and granted command output', async () => {
    const db = new Database(':memory:');
    const customSecret = ['corp', 'opaque', 'trigger', 'secret', ['98765', '43210'].join('')].join('_');
    try {
      const eng = new TriggerEngine(db, {
        getExtraSecrets: () => [customSecret],
        useBubblewrap: false,
        boundary: 'host-allowed',
      });

      const grant = eng.registerGrant({
        id: 'grant_echo_secret',
        description: `Echo check ${customSecret}`,
        command: '/bin/sh',
        args: ['-c', `printf 'out=${customSecret}'; printf 'err=${customSecret}' >&2`],
        confirmedBy: `owner-${customSecret}`,
      });
      expect(grant.description).not.toContain(customSecret);
      expect(grant.confirmedBy).not.toContain(customSecret);
      const listedGrant = eng.listGrants().find((g) => g.id === grant.id);
      expect(listedGrant?.args.join(' ')).not.toContain(customSecret);

      const rule = eng.create({
        name: `Alert ${customSecret}`,
        eventType: 'webhook.alert',
        contains: 'trigger-now',
        actionPrompt: `Investigate ${customSecret}`,
        grantId: grant.id,
        grantDigest: grant.digest,
      });
      expect(rule.name).not.toContain(customSecret);
      expect(rule.actionPrompt).not.toContain(customSecret);
      expect(rule.grantApprovedAction?.args.join(' ')).not.toContain(customSecret);

      const outcomes = await eng.evaluateAndExecute(
        'webhook.alert',
        JSON.stringify({ msg: `trigger-now ${customSecret}` }),
        10_000,
      );
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]!.observation.text).not.toContain(customSecret);
      expect(outcomes[0]!.grantResult?.stdout).not.toContain(customSecret);
      expect(outcomes[0]!.grantResult?.stderr).not.toContain(customSecret);
      expect(outcomes[0]!.grantResult?.stdout).toContain('[REDACTED]');

      const firings = eng.listFirings(rule.id);
      expect(firings[0]?.observationSample).not.toContain(customSecret);

      // Stream watcher also redacts custom vault secrets before emitting
      const sw = eng.createStreamWatcher({ id: 'sw_secret', eventType: 'stream.log' });
      const pushed = eng.pushStreamChunk(sw.id, `line with ${customSecret}\n`, 20_000);
      expect(pushed.events).toHaveLength(1);
      expect(pushed.events[0]!.line).not.toContain(customSecret);
      expect(pushed.events[0]!.line).toContain('[REDACTED]');
    } finally {
      db.close();
    }
  });

  test('resolves dynamic defaultCwd callback on grant execution instead of freezing at engine instantiation', async () => {
    const db = new Database(':memory:');
    const dirA = realpathSync(mkdtempSync(join(tmpdir(), 'gv-trig-cwd-a-')));
    const dirB = realpathSync(mkdtempSync(join(tmpdir(), 'gv-trig-cwd-b-')));
    try {
      let currentWorkspace = dirA;
      const eng = new TriggerEngine(db, {
        defaultCwd: () => currentWorkspace,
        useBubblewrap: false,
        boundary: 'host-allowed',
      });
      const grant = eng.registerGrant({
        id: 'grant_pwd_dynamic',
        description: 'Print current working directory',
        command: '/bin/sh',
        args: ['-c', 'pwd -P'],
        confirmedBy: 'owner',
      });
      const rule = eng.create({
        name: 'Check cwd',
        eventType: 'cwd.check',
        contains: 'go',
        actionPrompt: 'print cwd',
        grantId: grant.id,
        grantDigest: grant.digest,
        cooldownMs: 0,
      });

      const first = await eng.evaluateAndExecute('cwd.check', 'go', 1_000);
      expect(first).toHaveLength(1);
      expect(first[0]!.grantResult?.ok).toBe(true);
      expect(first[0]!.grantResult?.stdout.trim()).toBe(dirA);

      // Update workspace dynamically after instantiation
      currentWorkspace = dirB;
      const second = await eng.evaluateAndExecute('cwd.check', 'go', 2_000);
      expect(second).toHaveLength(1);
      expect(second[0]!.rule.id).toBe(rule.id);
      expect(second[0]!.grantResult?.ok).toBe(true);
      expect(second[0]!.grantResult?.stdout.trim()).toBe(dirB);
    } finally {
      db.close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});
