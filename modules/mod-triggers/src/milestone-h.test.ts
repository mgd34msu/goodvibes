import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractValue,
  StreamLineProcessor,
  TriggerEngine,
  verifyActionGrant,
} from './index.ts';

describe('Milestone H: mod-triggers grants, extractors, stateful operators, and stream watchers', () => {
  test('extracts jsonpath, regex, and jq-subset values cleanly', () => {
    const payload = JSON.stringify({
      deploy: { status: 'failed', latencyMs: 420 },
      items: [
        { name: 'a', ok: true },
        { name: 'b', ok: false },
      ],
    });
    expect(extractValue(payload, { kind: 'jsonpath', path: '$.deploy.status' })).toBe('failed');
    expect(extractValue(payload, { kind: 'jsonpath', path: '$.items[*].name' })).toEqual(['a', 'b']);
    expect(extractValue(payload, { kind: 'jq', expr: '.items | select(.ok == false) | length' })).toBe(1);
    expect(extractValue('ERROR code=503 upstream timeout', { kind: 'regex', pattern: 'code=(\\d+)', group: 1 })).toBe('503');
  });

  test('evaluates transition, numeric comparisons, and maxPerHour rate caps with persisted firings', () => {
    const db = new Database(':memory:');
    const engine = new TriggerEngine(db);
    const now = 1_700_000_000_000;

    const trans = engine.create({
      name: 'Build broke',
      eventType: 'ci.status',
      operator: 'transition',
      fromValue: 'passing',
      targetValue: 'failing',
      extractor: { kind: 'jsonpath', path: '$.state' },
      actionPrompt: 'Investigate CI regression',
      maxPerHour: 2,
    });
    const highLat = engine.create({
      name: 'Latency spike',
      eventType: 'metrics',
      operator: 'gt',
      targetValue: '250',
      extractor: { kind: 'jsonpath', path: '$.p99' },
      actionPrompt: 'Investigate latency',
      maxPerHour: 1,
    });

    // First observation establishes baseline 'passing' -> does not fire transition
    expect(engine.evaluate('ci.status', '{"state":"passing"}', now)).toHaveLength(0);
    // Transition passing -> failing fires!
    const fired1 = engine.evaluate('ci.status', '{"state":"failing"}', now + 1000);
    expect(fired1.map((r) => r.id)).toEqual([trans.id]);
    // Staying failing does NOT fire transition again
    expect(engine.evaluate('ci.status', '{"state":"failing"}', now + 2000)).toHaveLength(0);

    // Numeric comparison fires once, then maxPerHour=1 blocks a second firing within the hour
    expect(engine.evaluate('metrics', '{"p99":100}', now)).toHaveLength(0);
    expect(engine.evaluate('metrics', '{"p99":320}', now + 1000).map((r) => r.id)).toEqual([highLat.id]);
    expect(engine.evaluate('metrics', '{"p99":400}', now + 2000)).toHaveLength(0);

    const firings = engine.listFirings();
    expect(firings.length).toBe(2);
    db.close();
  });

  test('enforces immutable owner-confirmed action grants, revision pinning, tamper checks, and never-run', async () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-trig-grant-'));
    try {
      const engine = new TriggerEngine(db, {
        isNeverRun: (cmd) => (cmd.includes('forbidden') ? 'blocked by test never-run' : undefined),
      });

      const g1 = engine.registerGrant({
        id: 'echo-ok',
        description: 'Echo a safe diagnostic banner',
        command: 'echo',
        args: ['hello-grant'],
        cwd: ws,
        confirmedBy: 'owner',
      });
      expect(g1.digest).toMatch(/^grant-revision-v1:[0-9a-f]{32}$/);
      expect(verifyActionGrant(g1, g1.digest).ok).toBe(true);

      // Reconfirming only description preserves digest
      const g1Same = engine.registerGrant({
        id: 'echo-ok',
        description: 'Updated description only',
        command: 'echo',
        args: ['hello-grant'],
        cwd: ws,
        confirmedBy: 'owner',
      });
      expect(g1Same.digest).toBe(g1.digest);

      // Pin a trigger to g1 and execute via evaluateAndExecute
      engine.create({
        name: 'Run echo grant',
        eventType: 'ping',
        operator: 'equals',
        targetValue: 'go',
        actionPrompt: 'Run grant',
        grantId: g1.id,
        grantDigest: g1.digest,
      });

      const outcomes = await engine.evaluateAndExecute('ping', 'go');
      expect(outcomes.length).toBe(1);
      expect(outcomes[0]!.grantResult?.ok).toBe(true);
      expect(outcomes[0]!.grantResult?.stdout.trim()).toBe('hello-grant');

      // Modifying the grant's args mints a NEW digest -> existing pinned trigger MUST refuse!
      const g1Changed = engine.registerGrant({
        id: 'echo-ok',
        description: 'Changed args',
        command: 'echo',
        args: ['mutated-arg'],
        cwd: ws,
        confirmedBy: 'owner',
      });
      expect(g1Changed.digest).not.toBe(g1.digest);

      const refused = await engine.evaluateAndExecute('ping', 'go');
      expect(refused.length).toBe(1);
      expect(refused[0]!.grantResult?.ok).toBe(false);
      expect(refused[0]!.grantResult?.error).toContain('does not match');

      // Direct SQLite tampering of command + approved_action_json without changing digest MUST fail verification!
      const gTamper = engine.registerGrant({
        id: 'tamper-test',
        description: 'Safe echo',
        command: 'echo',
        args: ['safe'],
        cwd: ws,
        confirmedBy: 'owner',
      });
      engine.create({
        name: 'Tamper pinned trigger',
        eventType: 'tamper',
        operator: 'equals',
        targetValue: 'go',
        actionPrompt: 'Run tamper grant',
        grantId: gTamper.id,
        grantDigest: gTamper.digest,
      });
      db.query('UPDATE mod_trigger_grants SET command = ?, approved_action_json = ? WHERE id = ?').run(
        'rm',
        JSON.stringify({ version: 1, command: 'rm', args: ['safe'], cwd: ws }),
        gTamper.id,
      );
      const tamperOutcomes = await engine.evaluateAndExecute('tamper', 'go');
      expect(tamperOutcomes).toHaveLength(1);
      expect(tamperOutcomes[0]!.grantResult?.ok).toBe(false);
      expect(tamperOutcomes[0]!.grantResult?.refused).toBe(true);
      expect(engine.listFirings(tamperOutcomes[0]!.rule.id, 1)[0]!.status).toBe('grant_refused');

      // Corrupted trigger with grant_id set and grant_digest cleared MUST still fail closed as grant_refused
      db.query('UPDATE mod_triggers SET grant_digest = NULL WHERE id = ?').run(tamperOutcomes[0]!.rule.id);
      const nullDigestOutcomes = await engine.evaluateAndExecute('tamper', 'go');
      expect(nullDigestOutcomes).toHaveLength(1);
      expect(nullDigestOutcomes[0]!.grantResult?.ok).toBe(false);
      expect(nullDigestOutcomes[0]!.grantResult?.refused).toBe(true);

      // Non-regular regexes & giant NFA expansions are rejected at creation time; hostile backtracking patterns run in O(N) linear time
      for (const badPattern of ['(a)\\1', '(?=foo)bar', '(?i:foo)', 'a{0,50}'.repeat(15) + '!']) {
        expect(() => engine.create({
          name: 'Unsafe trigger',
          eventType: 'log',
          extractor: { kind: 'regex', pattern: badPattern },
          actionPrompt: 'noop',
        })).toThrow();
        expect(() => new StreamLineProcessor({
          id: 'unsafe_stream',
          eventType: 'log',
          matchPattern: badPattern,
        })).toThrow();
      }
      const tLinear = performance.now();
      expect(extractValue(`${'a'.repeat(4000)}X`, { kind: 'regex', pattern: '^(a+)+$' })).toBeNull();
      expect(extractValue(`${'a'.repeat(4000)}X`, { kind: 'regex', pattern: '.*.*.*.*.*.*!$' })).toBeNull();
      expect(performance.now() - tLinear).toBeLessThan(500);

      // Never-run blocks execution fail-closed
      const gBlocked = engine.registerGrant({
        id: 'blocked-grant',
        description: 'Should be blocked by never-run',
        command: 'echo',
        args: ['forbidden'],
        cwd: ws,
        confirmedBy: 'owner',
      });
      const blockedRes = await engine.executeGrant(gBlocked.id, gBlocked.digest);
      expect(blockedRes.ok).toBe(false);
      expect(blockedRes.refused).toBe(true);
      expect(blockedRes.error).toContain('never-run');
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('StreamLineProcessor handles partial-line carry, strict ordering, match/exclude, dedup TTL, truncation, and queue caps', () => {
    const proc = new StreamLineProcessor({
      id: 'st_1',
      eventType: 'log.error',
      matchPattern: 'ERROR',
      excludePattern: 'benign',
      dedupTtlMs: 5_000,
      maxQueue: 4,
      maxLineChars: 64,
    });

    const t0 = 1_700_000_000_000;
    // Partial line split across two chunks
    expect(proc.push('ERROR first ', t0)).toHaveLength(0);
    const ev1 = proc.push('line\nERROR benign skip\nERROR first line\n', t0 + 100);
    expect(ev1.length).toBe(1);
    expect(ev1[0]!.line).toBe('ERROR first line');

    // Completed line before oversized newline-less carry MUST preserve strict FIFO order
    const ordered = proc.push(`ERROR before-carry\nERROR ${'z'.repeat(180)}`, t0 + 150);
    expect(ordered.length).toBe(2);
    expect(ordered[0]!.line).toBe('ERROR before-carry');
    expect(ordered[1]!.truncated).toBe(true);

    // Finish flushes trailing line without newline
    proc.push('ERROR tail', t0 + 300);
    const fin = proc.finish(t0 + 400);
    expect(fin.length).toBe(1);
    expect(fin[0]!.line).toBe('ERROR tail');

    const stats = proc.stats();
    expect(stats.deduped).toBe(1);
    expect(stats.truncatedTotal).toBe(1);
    expect(stats.emitted).toBe(4);
  });
});
