import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTriggersModule,
  extractValue,
  MAX_TRIGGER_PAYLOAD_CHARS,
  StreamLineProcessor,
  TriggerEngine,
  validateExtractorSpec,
  verifyActionGrant,
  type TriggerApprovedAction,
  type TriggerEvaluationOutcome,
} from './index.ts';

describe('mod-triggers grants, extractors, stateful operators, and stream watchers', () => {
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

    // Remainder of oversized line before next newline MUST be discarded, not treated as a new line
    expect(proc.push('ERROR remainder-of-oversized-line', t0 + 200)).toHaveLength(0);
    // Finish flushes trailing line after newline terminates the oversized line
    proc.push('\nERROR tail', t0 + 300);
    const fin = proc.finish(t0 + 400);
    expect(fin.length).toBe(1);
    expect(fin[0]!.line).toBe('ERROR tail');

    const stats = proc.stats();
    expect(stats.deduped).toBe(1);
    expect(stats.truncatedTotal).toBe(1);
    expect(stats.emitted).toBe(4);
  });

  test('enforces exec riskClass on grant-capable RPCs, redacts stored secrets, prevents maxPerHour race, bounds JSONPath, splits quoted jq pipes, and dispatches stream prompts', async () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-trig-reg-'));
    try {
      // 1. RPC riskClass audit + stream prompt dispatch
      const rpcs = new Map<string, { riskClass: string; handler: (input: unknown) => Promise<unknown> }>();
      const promptDispatches: TriggerEvaluationOutcome[] = [];
      const mod = createTriggersModule(db, undefined, {
        onPromptTrigger: (outcome) => { promptDispatches.push(outcome); },
      });
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, {
            riskClass: def.riskClass,
            handler: def.handler as (input: unknown) => Promise<unknown>,
          });
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      expect(rpcs.get('triggers.evaluate')?.riskClass).toBe('exec');
      expect(rpcs.get('triggers.stream.push')?.riskClass).toBe('exec');
      expect(rpcs.get('triggers.stream.flush')?.riskClass).toBe('exec');

      // Prompt-based rule dispatched via triggers.stream.push and triggers.stream.flush
      await rpcs.get('triggers.create')!.handler({
        name: 'Stream prompt rule',
        eventType: 'stream.alert',
        operator: 'contains',
        targetValue: 'PANIC',
        actionPrompt: 'Investigate stream panic',
      });
      await rpcs.get('triggers.stream.create')!.handler({
        id: 'sw_prompt',
        eventType: 'stream.alert',
        dedupTtlMs: 0,
      });
      await rpcs.get('triggers.stream.push')!.handler({
        id: 'sw_prompt',
        chunk: 'PANIC db down\nPANIC trailing',
        executeGrants: true,
      });
      expect(promptDispatches).toHaveLength(1);
      await rpcs.get('triggers.stream.flush')!.handler({
        id: 'sw_prompt',
        finish: true,
        executeGrants: true,
      });
      expect(promptDispatches).toHaveLength(2);

      // 2. Redaction of observation_sample, last_observation_json, and firing detail in SQLite
      const engine = new TriggerEngine(db);
      const fakePass = ['super', 'secret', 'pass', '999'].join('_');
      const secretRule = engine.create({
        name: 'Secret obs check',
        eventType: 'auth.log',
        operator: 'contains',
        targetValue: 'login',
        actionPrompt: 'Check auth',
      });
      engine.evaluate('auth.log', `login failed password=${fakePass}`);
      const rawRuleRow = db.query<{ last_observation_json: string | null }, [string]>(
        'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
      ).get(secretRule.id);
      const rawFiringRow = db.query<{ observation_sample: string; detail: string | null }, [string]>(
        'SELECT observation_sample, detail FROM mod_trigger_firings WHERE trigger_id = ? LIMIT 1',
      ).get(secretRule.id);
      expect(rawRuleRow?.last_observation_json).not.toContain(fakePass);
      expect(rawFiringRow?.observation_sample).not.toContain(fakePass);

      // 3. Concurrent maxPerHour=1 rate-limit race protection
      const grant = engine.registerGrant({
        id: 'rate-capped-grant',
        description: 'Echo once per hour',
        command: 'echo',
        args: ['once-only'],
        cwd: ws,
        confirmedBy: 'owner',
      });
      const rateRule = engine.create({
        name: 'Rate capped rule',
        eventType: 'burst.ev',
        operator: 'equals',
        targetValue: 'go',
        actionPrompt: 'Run once',
        grantId: grant.id,
        grantDigest: grant.digest,
        cooldownMs: 0,
        maxPerHour: 1,
      });
      const [o1, o2, o3] = await Promise.all([
        engine.evaluateAndExecute('burst.ev', 'go'),
        engine.evaluateAndExecute('burst.ev', 'go'),
        engine.evaluateAndExecute('burst.ev', 'go'),
      ]);
      const allOutcomes = [...o1, ...o2, ...o3];
      expect(allOutcomes).toHaveLength(1);
      expect(allOutcomes[0]!.grantResult?.ok).toBe(true);
      expect(engine.listFirings(rateRule.id, 10)).toHaveLength(1);

      // 4. JSONPath wildcard fan-out cap blocks exponential blowup
      const nested = Array.from({ length: 10 }, () =>
        Array.from({ length: 10 }, () =>
          Array.from({ length: 10 }, () =>
            Array.from({ length: 10 }, () => 1),
          ),
        ),
      );
      expect(() =>
        extractValue(JSON.stringify(nested), { kind: 'jsonpath', path: '$.*.*.*.*' }),
      ).toThrow(/exceeded limit/i);

      // 5. jq pipeline splitting respects quoted pipes
      expect(
        extractValue(JSON.stringify(['x', 'y', 'z']), { kind: 'jq', expr: '. | join("|")' }),
      ).toBe('x|y|z');
      expect(
        extractValue(
          JSON.stringify([{ msg: 'a|b', n: 1 }, { msg: 'other', n: 2 }]),
          { kind: 'jq', expr: '. | select(.msg == "a|b") | length' },
        ),
      ).toBe(1);

      mod.dispose?.();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('Round-2 audit regressions: executeGrant exception marks firing grant_failed and continues batch; real firingId preserved on prompt triggers across evaluate/stream push/flush', async () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-trig-r2-'));
    try {
      // 1. Subclass TriggerEngine to simulate unexpected executeGrant throw on first grant while second succeeds
      class FlakyGrantEngine extends TriggerEngine {
        override async executeGrant(
          grantId: string,
          expectedDigest: string,
          timeoutMs?: number,
          pinnedAction?: TriggerApprovedAction,
        ) {
          if (grantId === 'crash-grant') {
            throw new Error('Simulated spawn crash');
          }
          return super.executeGrant(grantId, expectedDigest, timeoutMs, pinnedAction);
        }
      }
      const engine = new FlakyGrantEngine(db);
      const crashGrant = engine.registerGrant({
        id: 'crash-grant',
        description: 'Throws during execution',
        command: 'echo',
        args: ['boom'],
        cwd: ws,
        confirmedBy: 'owner',
      });
      const okGrant = engine.registerGrant({
        id: 'ok-grant',
        description: 'Succeeds cleanly',
        command: 'echo',
        args: ['still-runs'],
        cwd: ws,
        confirmedBy: 'owner',
      });
      const rCrash = engine.create({
        name: 'Crash rule',
        eventType: 'batch.ev',
        operator: 'contains',
        targetValue: 'GO',
        actionPrompt: 'Crash grant',
        grantId: crashGrant.id,
        grantDigest: crashGrant.digest,
      });
      const rOk = engine.create({
        name: 'Healthy rule',
        eventType: 'batch.ev',
        operator: 'contains',
        targetValue: 'GO',
        actionPrompt: 'Healthy grant',
        grantId: okGrant.id,
        grantDigest: okGrant.digest,
      });

      const outcomes = await engine.evaluateAndExecute('batch.ev', 'GO now');
      expect(outcomes).toHaveLength(2);
      const crashOut = outcomes.find((o) => o.rule.id === rCrash.id)!;
      const okOut = outcomes.find((o) => o.rule.id === rOk.id)!;
      expect(crashOut.grantResult?.ok).toBe(false);
      expect(crashOut.grantResult?.error).toContain('Simulated spawn crash');
      expect(okOut.grantResult?.ok).toBe(true);

      // Persisted firing row must be updated from 'pending' -> 'grant_failed' (never orphaned 'pending')
      const crashFiring = engine.listFirings(rCrash.id, 5)[0]!;
      expect(crashFiring.status).toBe('grant_failed');
      expect(crashFiring.detail).toContain('Simulated spawn crash');
      const okFiring = engine.listFirings(rOk.id, 5)[0]!;
      expect(okFiring.status).toBe('grant_executed');

      // 2. Real persisted firingId preserved on prompt triggers across triggers.evaluate (executeGrants: false),
      //    triggers.stream.push (executeGrants: false), and triggers.stream.flush (executeGrants: false)
      const received: Array<{ firingId: string; ruleId: string }> = [];
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createTriggersModule(db, undefined, {
        onPromptTrigger: (outcome) => {
          received.push({ firingId: outcome.firingId, ruleId: outcome.rule.id });
        },
      });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const promptRule = await rpcs.get('triggers.create')!({
        name: 'Prompt alert',
        eventType: 'prompt.ev',
        operator: 'contains',
        targetValue: 'ALERT',
        actionPrompt: 'Investigate alert',
        cooldownMs: 0,
      }) as { id: string };

      // a) triggers.evaluate without executeGrants
      await rpcs.get('triggers.evaluate')!({
        eventType: 'prompt.ev',
        payloadText: 'ALERT via evaluate',
        executeGrants: false,
      });
      // b) triggers.stream.push + flush without executeGrants
      await rpcs.get('triggers.stream.create')!({
        id: 'sw_r2',
        eventType: 'prompt.ev',
        dedupTtlMs: 0,
      });
      await rpcs.get('triggers.stream.push')!({
        id: 'sw_r2',
        chunk: 'ALERT line one\nALERT trailing',
      });
      await rpcs.get('triggers.stream.flush')!({
        id: 'sw_r2',
        finish: true,
      });

      expect(received).toHaveLength(3);
      const persistedFirings = new Set(engine.listFirings(promptRule.id, 10).map((f) => f.id));
      for (const item of received) {
        expect(item.ruleId).toBe(promptRule.id);
        expect(item.firingId).toMatch(/^fire_/);
        expect(persistedFirings.has(item.firingId)).toBe(true);
      }
      mod.dispose?.();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('regressions: redactObservationForStorage redacts before 512-char truncation while preserving exact hash, and evaluateAndExecute redacts stderr before 200-char slice', async () => {
    const db = new Database(':memory:');
    const ws = mkdtempSync(join(tmpdir(), 'gv-trig-a5r6-'));
    try {
      const syntheticPat1 = ['ghp', '_', 'R'.repeat(36)].join('');
      const syntheticPat2 = ['ghp', '_', 'S'.repeat(36)].join('');
      const pat1Prefix = syntheticPat1.slice(0, 10);
      const pat2Prefix = syntheticPat2.slice(0, 10);

      // 1. Finding 1 [P1]: secret straddling 512-char OBSERVATION_SAMPLE_CHARS boundary is redacted BEFORE slicing
      //    while observationHash(obs) preserves exact original hash for changed/transition semantics
      const engine = new TriggerEngine(db);
      const containsRule = engine.create({
        name: 'Boundary secret contains',
        eventType: 'secret.ev',
        operator: 'contains',
        targetValue: 'BOUNDARY',
        actionPrompt: 'Inspect boundary event',
        cooldownMs: 0,
      });
      const changedRule = engine.create({
        name: 'Boundary secret changed',
        eventType: 'secret.ev',
        operator: 'changed',
        actionPrompt: 'Detect change',
        cooldownMs: 0,
      });

      // Secret starts at index 485 (10 + 474 + 1) and spans 485..524, crossing 512!
      // After redaction, [REDACTED_GITHUB_TOKEN] (23 chars) sits at 485..507, cleanly inside 512.
      const payload1 = `BOUNDARY: ${'a'.repeat(474)} ${syntheticPat1} trailing-after-512`;
      const payload2 = `BOUNDARY: ${'a'.repeat(474)} ${syntheticPat2} trailing-after-512`;

      const out1 = engine.evaluateDetailed('secret.ev', payload1, 10_000);
      expect(out1.map((o) => o.rule.id)).toContain(containsRule.id);
      const containsOut1 = out1.find((o) => o.rule.id === containsRule.id)!;
      expect(containsOut1.observation.text).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(containsOut1.observation.text).not.toContain(syntheticPat1);
      expect(containsOut1.observation.text).not.toContain(pat1Prefix);

      // Verify raw persisted SQLite rows in both mod_triggers and mod_trigger_firings have zero leaked prefix
      const rawObsRow = db.query<{ last_observation_json: string }, [string]>(
        'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
      ).get(containsRule.id)!;
      expect(rawObsRow.last_observation_json).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(rawObsRow.last_observation_json).not.toContain(syntheticPat1);
      expect(rawObsRow.last_observation_json).not.toContain(pat1Prefix);

      const firing1 = engine.listFirings(containsRule.id, 5)[0]!;
      expect(firing1.observationSample).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(firing1.observationSample).not.toContain(syntheticPat1);
      expect(firing1.observationSample).not.toContain(pat1Prefix);

      // Exact hash preservation: identical payload1 must NOT fire `changed` rule
      const outSame = engine.evaluateDetailed('secret.ev', payload1, 20_000);
      expect(outSame.map((o) => o.rule.id)).not.toContain(changedRule.id);

      // Different secret payload2 produces IDENTICAL redacted text, so `changed` MUST NOT fire
      // (never persist or compare hashes of unredacted secrets!).
      const outDiffSecretOnly = engine.evaluateDetailed('secret.ev', payload2, 30_000);
      expect(outDiffSecretOnly.map((o) => o.rule.id)).not.toContain(changedRule.id);

      // Non-secret change after char 512 MUST still fire `changed` because full redacted text hash differs!
      const payload3 = `BOUNDARY: ${'a'.repeat(474)} ${syntheticPat2} trailing-after-512-changed`;
      const outDiff = engine.evaluateDetailed('secret.ev', payload3, 35_000);
      expect(outDiff.map((o) => o.rule.id)).toContain(changedRule.id);
      const changedOut = outDiff.find((o) => o.rule.id === changedRule.id)!;
      expect(changedOut.observation.text).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(changedOut.observation.text).not.toContain(syntheticPat2);
      expect(changedOut.observation.text).not.toContain(pat2Prefix);

      // Structured JSON observation with parent-context secret key + >512 chars must redact value & text before truncation
      const jsonRule = engine.create({
        name: 'JSON card redaction',
        eventType: 'json.ev',
        operator: 'contains',
        targetValue: 'card',
        actionPrompt: 'Inspect json',
        cooldownMs: 0,
      });
      const jsonPayload = JSON.stringify({
        card: { expiry: '12/29' },
        pad: 'z'.repeat(495),
        token: syntheticPat1,
      });
      const jsonOut = engine.evaluateDetailed('json.ev', jsonPayload, 40_000);
      expect(jsonOut.map((o) => o.rule.id)).toContain(jsonRule.id);
      const jsonDbRow = db.query<{ last_observation_json: string }, [string]>(
        'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
      ).get(jsonRule.id)!;
      expect(jsonDbRow.last_observation_json).not.toContain('12/29');
      expect(jsonDbRow.last_observation_json).not.toContain(syntheticPat1);
      expect(jsonDbRow.last_observation_json).not.toContain(pat1Prefix);

      // 2. Finding 2 [P2]: evaluateAndExecute redacts res.stderr BEFORE slicing to 200 chars
      //    Stderr has secret starting at offset 175 (spanning 175..214, crossing 200!)
      const boundaryStderr = `${'e'.repeat(174)} ${syntheticPat1} stderr-tail`;
      class FailingStderrGrantEngine extends TriggerEngine {
        override async executeGrant() {
          return {
            ok: false,
            refused: false,
            exitCode: 2,
            stdout: '',
            stderr: boundaryStderr,
          };
        }
      }
      const stderrEngine = new FailingStderrGrantEngine(db);
      const grant = stderrEngine.registerGrant({
        id: 'stderr-boundary-grant',
        description: 'Fails with secret crossing stderr char 200',
        command: 'echo',
        args: ['fail'],
        cwd: ws,
        confirmedBy: 'owner',
      });
      const grantRule = stderrEngine.create({
        name: 'Stderr boundary rule',
        eventType: 'stderr.ev',
        operator: 'contains',
        targetValue: 'RUN',
        actionPrompt: 'Run grant',
        grantId: grant.id,
        grantDigest: grant.digest,
        cooldownMs: 0,
      });

      const execOutcomes = await stderrEngine.evaluateAndExecute('stderr.ev', 'RUN now', 50_000);
      expect(execOutcomes).toHaveLength(1);
      const persisted = stderrEngine.listFirings(grantRule.id, 5)[0]!;
      expect(persisted.status).toBe('grant_failed');
      expect(persisted.detail).toBeDefined();
      expect(persisted.detail!).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(persisted.detail!).not.toContain(syntheticPat1);
      expect(persisted.detail!).not.toContain(pat1Prefix);
      expect(persisted.detail!.length).toBeLessThanOrEqual('exit=2: '.length + 200);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      db.close();
    }
  });

  test('regressions: StreamLineProcessor redacts before slicing and TriggerEngine pre-redacts before extraction & JSON-string storage', () => {
    const db = new Database(':memory:');
    try {
      const syntheticPat = ['ghp', '_', 'Z'.repeat(36)].join('');
      const patPrefix = syntheticPat.slice(0, 10);
      const shortSecret1 = ['short', 'secret', '999'].join('-');
      const shortSecret2 = ['short', 'secret', 'value'].join('-');
      const bearerSecret = ['super', 'secret', 'token', '987654'].join('_');

      // 1. Finding 1 [P1]: StreamLineProcessor redacts BEFORE slicing in both processCompleteLine and oversized carry push
      const proc = new StreamLineProcessor({
        id: 'sw_r7',
        eventType: 'stream.sec',
        maxLineChars: 64,
        dedupTtlMs: 0,
      });

      // 1a. Complete line with secret crossing maxLineChars=64 boundary (starts at offset 50, spans 50..89)
      const completeEvents = proc.push(`ALERT ${'a'.repeat(43)} ${syntheticPat} trailing\n`, 1_000);
      expect(completeEvents).toHaveLength(1);
      expect(completeEvents[0]!.truncated).toBe(true);
      expect(completeEvents[0]!.line.length).toBeLessThanOrEqual(64);
      expect(completeEvents[0]!.line).toContain('[REDACTED');
      expect(completeEvents[0]!.line).not.toContain(syntheticPat);
      expect(completeEvents[0]!.line).not.toContain(patPrefix);

      // 1b. Oversized newline-less carry (> maxLineChars * 2 = 128) with secret crossing maxLineChars=64 boundary
      const oversizedCarry = `ALERT ${'b'.repeat(43)} ${syntheticPat} ${'c'.repeat(80)}`;
      expect(oversizedCarry.length).toBeGreaterThan(128);
      const carryEvents = proc.push(oversizedCarry, 2_000);
      expect(carryEvents).toHaveLength(1);
      expect(carryEvents[0]!.truncated).toBe(true);
      expect(carryEvents[0]!.line.length).toBeLessThanOrEqual(64);
      expect(carryEvents[0]!.line).toContain('[REDACTED');
      expect(carryEvents[0]!.line).not.toContain(syntheticPat);
      expect(carryEvents[0]!.line).not.toContain(patPrefix);

      // 1c. Short line containing an inline secret is also redacted before emission via pushStreamChunk
      const engine = new TriggerEngine(db);
      engine.createStreamWatcher({
        id: 'sw_r7_short',
        eventType: 'stream.short',
        maxLineChars: 64,
        dedupTtlMs: 0,
      });
      const pushRes = engine.pushStreamChunk('sw_r7_short', `INFO api_key=${shortSecret1}\n`, 3_000);
      expect(pushRes.events).toHaveLength(1);
      expect(pushRes.events[0]!.line).toContain('[REDACTED]');
      expect(pushRes.events[0]!.line).not.toContain(shortSecret1);

      // 2. Finding 2 [P1]: Structural JSON-string redaction & pre-extraction redaction across all 4 audit reproductions
      // 2a. Sibling key/value JSON string with regex '.*' (obs.value is a JSON string, not an object) AND jsonpath $.value
      const rSiblingRegex = engine.create({
        name: 'Sibling JSON regex',
        eventType: 'r7.sibling',
        operator: 'contains',
        targetValue: 'api_key',
        extractor: { kind: 'regex', pattern: '.*' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rSiblingPath = engine.create({
        name: 'Sibling JSON path',
        eventType: 'r7.sibling',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jsonpath', path: '$.value' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const siblingPayload = JSON.stringify({ key: 'api_key', value: shortSecret1 });
      const siblingOut = engine.evaluateDetailed('r7.sibling', siblingPayload, 10_000);
      expect(siblingOut).toHaveLength(2);
      for (const ruleId of [rSiblingRegex.id, rSiblingPath.id]) {
        const out = siblingOut.find((o) => o.rule.id === ruleId)!;
        expect(JSON.stringify(out.observation.value)).not.toContain(shortSecret1);
        expect(out.observation.text).not.toContain(shortSecret1);
        expect(out.observation.text).toContain('[REDACTED]');
        const firing = engine.listFirings(ruleId, 5)[0]!;
        expect(firing.observationSample).not.toContain(shortSecret1);
        const row = db.query<{ last_observation_json: string }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json).not.toContain(shortSecret1);
      }

      // 2b. Authorization: Bearer <secret> with regex group 1 stripping the 'Bearer ' prefix
      const rBearer = engine.create({
        name: 'Bearer group 1',
        eventType: 'r7.bearer',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'regex', pattern: 'Bearer (\\S+)', group: 1 },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const bearerOut = engine.evaluateDetailed('r7.bearer', `Authorization: Bearer ${bearerSecret}`, 20_000);
      expect(bearerOut).toHaveLength(1);
      expect(JSON.stringify(bearerOut[0]!.observation.value)).not.toContain(bearerSecret);
      expect(bearerOut[0]!.observation.text).not.toContain(bearerSecret);
      expect(engine.listFirings(rBearer.id, 5)[0]!.observationSample).not.toContain(bearerSecret);
      const bearerRow = db.query<{ last_observation_json: string }, [string]>(
        'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
      ).get(rBearer.id)!;
      expect(bearerRow.last_observation_json).not.toContain(bearerSecret);

      // 2c. $.api_key jsonpath (and .api_key jq) stripping the credential key name from {"api_key":"short-secret-value"}
      const rJsonPathKey = engine.create({
        name: 'JSONPath api_key',
        eventType: 'r7.apikey',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jsonpath', path: '$.api_key' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rJqKey = engine.create({
        name: 'jq api_key',
        eventType: 'r7.apikey',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jq', expr: '.api_key' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const apiKeyOut = engine.evaluateDetailed('r7.apikey', JSON.stringify({ api_key: shortSecret2 }), 30_000);
      expect(apiKeyOut).toHaveLength(2);
      for (const ruleId of [rJsonPathKey.id, rJqKey.id]) {
        const out = apiKeyOut.find((o) => o.rule.id === ruleId)!;
        expect(out.observation.value).toBe('[REDACTED]');
        expect(out.observation.text).toBe('[REDACTED]');
        expect(JSON.stringify(out.observation)).not.toContain(shortSecret2);
        expect(engine.listFirings(ruleId, 5)[0]!.observationSample).toBe('[REDACTED]');
        const row = db.query<{ last_observation_json: string }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json).not.toContain(shortSecret2);
      }

      // 2d. 50,000-char SafeRegex boundary: ghp_... straddling offset 50,000 must be redacted BEFORE SafeRegex slices
      const rBoundary50k = engine.create({
        name: '50k regex boundary',
        eventType: 'r7.50k',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'regex', pattern: 'MARKER (\\S+)', group: 1 },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      // Place MARKER at 49,975 so syntheticPat starts at 49,982 and crosses 50,000
      const payload50k = `${'x'.repeat(49_975)}MARKER ${syntheticPat} tail`;
      const out50k = engine.evaluateDetailed('r7.50k', payload50k, 40_000);
      expect(out50k).toHaveLength(1);
      expect(JSON.stringify(out50k[0]!.observation.value)).not.toContain(syntheticPat);
      expect(JSON.stringify(out50k[0]!.observation.value)).not.toContain(patPrefix);
      expect(out50k[0]!.observation.text).not.toContain(syntheticPat);
      expect(out50k[0]!.observation.text).not.toContain(patPrefix);
      expect(out50k[0]!.observation.text).toContain('[REDACTED');
      const firing50k = engine.listFirings(rBoundary50k.id, 5)[0]!;
      expect(firing50k.observationSample).not.toContain(patPrefix);
      const row50k = db.query<{ last_observation_json: string }, [string]>(
        'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
      ).get(rBoundary50k.id)!;
      expect(row50k.last_observation_json).not.toContain(patPrefix);
    } finally {
      db.close();
    }
  });

  test('regression: redactObservationForStorage redacts numeric PAN and cvv2/cvc2 in value/numeric/text/DB while preserving ordinary numbers', () => {
    const db = new Database(':memory:');
    try {
      const engine = new TriggerEngine(db);
      // Dynamically assemble Luhn-valid Visa PAN so credential-literals:check stays 0
      const panStr = ['4111', '1111', '1111', '1111'].join('');
      const panNum = Number(panStr);
      expect(String(panNum)).toBe(panStr);

      const rPanPath = engine.create({
        name: 'numeric PAN jsonpath',
        eventType: 'r8.pan',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jsonpath', path: '$.acct' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rPanRaw = engine.create({
        name: 'numeric PAN raw',
        eventType: 'r8.pan',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rPanBare = engine.create({
        name: 'bare numeric PAN',
        eventType: 'r8.pan.bare',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });

      const panPayload = JSON.stringify({ acct: panNum });
      const panOutcomes = engine.evaluateDetailed('r8.pan', panPayload, 10_000);
      expect(panOutcomes).toHaveLength(2);
      for (const ruleId of [rPanPath.id, rPanRaw.id]) {
        const out = panOutcomes.find((o) => o.rule.id === ruleId)!;
        expect(out.observation.numeric).toBeNull();
        expect(JSON.stringify(out.observation.value)).not.toContain(panStr);
        expect(out.observation.text).not.toContain(panStr);
        expect(out.observation.text).toContain('[REDACTED_CARD]');
        const firing = engine.listFirings(ruleId, 5)[0]!;
        expect(firing.observationSample).not.toContain(panStr);
        expect(firing.observationSample).toContain('[REDACTED_CARD]');
        const row = db.query<{ last_observation_json: string }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json).not.toContain(panStr);
        expect(row.last_observation_json).toContain('[REDACTED_CARD]');
      }

      const bareOut = engine.evaluateDetailed('r8.pan.bare', panStr, 15_000);
      expect(bareOut).toHaveLength(1);
      expect(bareOut[0]!.observation.value).toBe('[REDACTED_CARD]');
      expect(bareOut[0]!.observation.numeric).toBeNull();
      expect(bareOut[0]!.observation.text).toBe('[REDACTED_CARD]');
      expect(engine.listFirings(rPanBare.id, 5)[0]!.observationSample).not.toContain(panStr);

      // cvv2 and cvc2 numeric fields must NEVER leak via raw OR jsonpath extraction
      const rCvv2Raw = engine.create({
        name: 'cvv2 raw',
        eventType: 'r8.cvv2',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rCvv2Path = engine.create({
        name: 'cvv2 jsonpath',
        eventType: 'r8.cvv2',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jsonpath', path: '$.cvv2' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rCvc2Raw = engine.create({
        name: 'cvc2 raw',
        eventType: 'r8.cvc2',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rCvc2Path = engine.create({
        name: 'cvc2 jsonpath',
        eventType: 'r8.cvc2',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jsonpath', path: '$.cvc2' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });

      const cvv2Out = engine.evaluateDetailed('r8.cvv2', JSON.stringify({ cvv2: 123 }), 20_000);
      expect(cvv2Out).toHaveLength(2);
      for (const ruleId of [rCvv2Raw.id, rCvv2Path.id]) {
        const out = cvv2Out.find((o) => o.rule.id === ruleId)!;
        expect(out.observation.numeric).toBeNull();
        expect(JSON.stringify(out.observation.value)).not.toContain('123');
        expect(out.observation.text).not.toContain('123');
        expect(out.observation.text).toContain('[REDACTED');
        expect(engine.listFirings(ruleId, 5)[0]!.observationSample).not.toContain('123');
        const row = db.query<{ last_observation_json: string }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json).not.toContain('123');
      }

      const cvc2Out = engine.evaluateDetailed('r8.cvc2', JSON.stringify({ cvc2: 456 }), 25_000);
      expect(cvc2Out).toHaveLength(2);
      for (const ruleId of [rCvc2Raw.id, rCvc2Path.id]) {
        const out = cvc2Out.find((o) => o.rule.id === ruleId)!;
        expect(out.observation.numeric).toBeNull();
        expect(JSON.stringify(out.observation.value)).not.toContain('456');
        expect(out.observation.text).not.toContain('456');
        expect(out.observation.text).toContain('[REDACTED');
        expect(engine.listFirings(ruleId, 5)[0]!.observationSample).not.toContain('456');
        const row = db.query<{ last_observation_json: string }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json).not.toContain('456');
      }

      // Ordinary numeric values must preserve value and numeric faithfully
      const rTemp = engine.create({
        name: 'temp gauge',
        eventType: 'r8.temp',
        operator: 'gt',
        targetValue: '40',
        extractor: { kind: 'jsonpath', path: '$.temp' },
        actionPrompt: 'Alert high temp',
        cooldownMs: 0,
      });
      const tempOut = engine.evaluateDetailed('r8.temp', JSON.stringify({ temp: 42.5 }), 30_000);
      expect(tempOut).toHaveLength(1);
      expect(tempOut[0]!.observation.value).toBe(42.5);
      expect(tempOut[0]!.observation.numeric).toBe(42.5);
      expect(tempOut[0]!.observation.text).toBe('42.5');
      const tempRow = db.query<{ last_observation_json: string }, [string]>(
        'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
      ).get(rTemp.id)!;
      const parsedTempObs = JSON.parse(tempRow.last_observation_json) as { value: unknown; numeric: unknown };
      expect(parsedTempObs.value).toBe(42.5);
      expect(parsedTempObs.numeric).toBe(42.5);
    } finally {
      db.close();
    }
  });

  test('regression: redactJsonScalars redacts array-nested JSON strings (numeric PAN, card_code, cvv2) and depth-8 numeric PANs before container cutoff', () => {
    const db = new Database(':memory:');
    try {
      const engine = new TriggerEngine(db);
      // Dynamically assemble Luhn-valid Visa PAN so credential-literals:check stays 0
      const panStr = ['4111', '1111', '1111', '1111'].join('');
      const panNum = Number(panStr);
      expect(String(panNum)).toBe(panStr);

      // 1. Array-nested JSON string containing a numeric PAN
      const rArrPanRaw = engine.create({
        name: 'arr JSON string numeric PAN raw',
        eventType: 'r9.arr.pan',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rArrPanPath = engine.create({
        name: 'arr JSON string numeric PAN path',
        eventType: 'r9.arr.pan',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jsonpath', path: '$[0]' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const arrPanPayload = JSON.stringify([JSON.stringify({ acct: panNum })]);
      const arrPanOut = engine.evaluateDetailed('r9.arr.pan', arrPanPayload, 10_000);
      expect(arrPanOut).toHaveLength(2);
      for (const ruleId of [rArrPanRaw.id, rArrPanPath.id]) {
        const out = arrPanOut.find((o) => o.rule.id === ruleId)!;
        expect(JSON.stringify(out.observation.value)).not.toContain(panStr);
        expect(out.observation.text).not.toContain(panStr);
        expect(out.observation.text).toContain('[REDACTED_CARD]');
        expect(engine.listFirings(ruleId, 5)[0]!.observationSample).not.toContain(panStr);
        const row = db.query<{ last_observation_json: string }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json).not.toContain(panStr);
      }

      // 2. Array-nested JSON string containing card_code: 123 and cvv2: 789
      const rArrCardRaw = engine.create({
        name: 'arr JSON string card_code raw',
        eventType: 'r9.arr.card',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rArrCardPath = engine.create({
        name: 'arr JSON string card_code path',
        eventType: 'r9.arr.card',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jsonpath', path: '$[0]' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const arrCardPayload = JSON.stringify([JSON.stringify({ card_code: 123, cvv2: 789 })]);
      const arrCardOut = engine.evaluateDetailed('r9.arr.card', arrCardPayload, 20_000);
      expect(arrCardOut).toHaveLength(2);
      for (const ruleId of [rArrCardRaw.id, rArrCardPath.id]) {
        const out = arrCardOut.find((o) => o.rule.id === ruleId)!;
        expect(JSON.stringify(out.observation.value)).not.toContain('123');
        expect(JSON.stringify(out.observation.value)).not.toContain('789');
        expect(out.observation.text).not.toContain('123');
        expect(out.observation.text).not.toContain('789');
        expect(out.observation.text).toContain('[REDACTED');
        expect(engine.listFirings(ruleId, 5)[0]!.observationSample).not.toContain('123');
        expect(engine.listFirings(ruleId, 5)[0]!.observationSample).not.toContain('789');
        const row = db.query<{ last_observation_json: string }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json).not.toContain('123');
        expect(row.last_observation_json).not.toContain('789');
      }

      // 3. Depth-8 numeric PAN [[[[[[[[PAN]]]]]]]] (leaf number sits at depth === 8)
      const rDepth8Raw = engine.create({
        name: 'depth-8 numeric PAN raw',
        eventType: 'r9.depth8.pan',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rDepth8Path = engine.create({
        name: 'depth-8 numeric PAN path',
        eventType: 'r9.depth8.pan',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jsonpath', path: '$[0][0][0][0][0][0][0][0]' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const depth8PanPayload = JSON.stringify([[[[[[[[panNum]]]]]]]]);
      const depth8PanOut = engine.evaluateDetailed('r9.depth8.pan', depth8PanPayload, 30_000);
      expect(depth8PanOut).toHaveLength(2);
      for (const ruleId of [rDepth8Raw.id, rDepth8Path.id]) {
        const out = depth8PanOut.find((o) => o.rule.id === ruleId)!;
        if (ruleId === rDepth8Path.id) {
          expect(out.observation.numeric).toBeNull();
        } else {
          expect(out.observation.numeric).not.toBe(panNum);
        }
        expect(JSON.stringify(out.observation.value)).not.toContain(panStr);
        expect(out.observation.text).not.toContain(panStr);
        expect(out.observation.text).toContain('[REDACTED_CARD]');
        expect(engine.listFirings(ruleId, 5)[0]!.observationSample).not.toContain(panStr);
        const row = db.query<{ last_observation_json: string }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json).not.toContain(panStr);
      }

      // 4. Depth-9 container cutoff replaces nested container with '[...]' rather than leaking unredacted subtree
      const rDepth9Raw = engine.create({
        name: 'depth-9 container cutoff',
        eventType: 'r9.depth9.pan',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const depth9Payload = JSON.stringify([[[[[[[[[{ acct: panNum }]]]]]]]]]);
      const depth9Out = engine.evaluateDetailed('r9.depth9.pan', depth9Payload, 40_000);
      expect(depth9Out).toHaveLength(1);
      expect(depth9Out[0]!.observation.text).not.toContain(panStr);
      expect(depth9Out[0]!.observation.text).toContain('[...]');
      expect(engine.listFirings(rDepth9Raw.id, 5)[0]!.observationSample).not.toContain(panStr);

      // 5. Ordinary depth-8 numeric scalar is preserved without corruption
      const rDepth8Ok = engine.create({
        name: 'depth-8 ordinary number',
        eventType: 'r9.depth8.ok',
        operator: 'gt',
        targetValue: '40',
        extractor: { kind: 'jsonpath', path: '$[0][0][0][0][0][0][0][0]' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const depth8OkOut = engine.evaluateDetailed('r9.depth8.ok', JSON.stringify([[[[[[[[42.5]]]]]]]]), 50_000);
      expect(depth8OkOut).toHaveLength(1);
      expect(depth8OkOut[0]!.rule.id).toBe(rDepth8Ok.id);
      expect(depth8OkOut[0]!.observation.value).toBe(42.5);
      expect(depth8OkOut[0]!.observation.numeric).toBe(42.5);
    } finally {
      db.close();
    }
  });

  test('regressions: double-encoded JSON strings unwrap and redact before regex extraction, and same-ms listFirings tie-breaks by rowid DESC', () => {
    const db = new Database(':memory:');
    try {
      const engine = new TriggerEngine(db);
      const secretPw = ['SuperSecret', 'Password99'].join('');

      // 1a. Top-level double-encoded JSON string: JSON.stringify(JSON.stringify({ password: secretPw }))
      const rTopRegex = engine.create({
        name: 'double-encoded top regex',
        eventType: 'r10.double.top',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'regex', pattern: '(SuperSecretPassword99)', group: 1 },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rTopRaw = engine.create({
        name: 'double-encoded top raw',
        eventType: 'r10.double.top',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const topPayload = JSON.stringify(JSON.stringify({ password: secretPw }));
      const topOut = engine.evaluateDetailed('r10.double.top', topPayload, 10_000);
      expect(topOut).toHaveLength(2);
      for (const ruleId of [rTopRegex.id, rTopRaw.id]) {
        const out = topOut.find((o) => o.rule.id === ruleId)!;
        expect(JSON.stringify(out.observation.value)).not.toContain(secretPw);
        expect(out.observation.text).not.toContain(secretPw);
        expect(engine.listFirings(ruleId, 5)[0]!.observationSample).not.toContain(secretPw);
        const row = db.query<{ last_observation_json: string }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json).not.toContain(secretPw);
      }
      expect(topOut.find((o) => o.rule.id === rTopRaw.id)!.observation.text).toContain('[REDACTED');

      // 1b. Object-nested double-encoded JSON string: { inner: JSON.stringify(JSON.stringify({ password: secretPw })) }
      const rNestedRegex = engine.create({
        name: 'double-encoded nested regex',
        eventType: 'r10.double.nested',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'regex', pattern: '(SuperSecretPassword99)', group: 1 },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rNestedPath = engine.create({
        name: 'double-encoded nested jsonpath',
        eventType: 'r10.double.nested',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jsonpath', path: '$.inner' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const nestedPayload = JSON.stringify({ inner: JSON.stringify(JSON.stringify({ password: secretPw })) });
      const nestedOut = engine.evaluateDetailed('r10.double.nested', nestedPayload, 20_000);
      expect(nestedOut).toHaveLength(2);
      for (const ruleId of [rNestedRegex.id, rNestedPath.id]) {
        const out = nestedOut.find((o) => o.rule.id === ruleId)!;
        expect(JSON.stringify(out.observation.value)).not.toContain(secretPw);
        expect(out.observation.text).not.toContain(secretPw);
        expect(engine.listFirings(ruleId, 5)[0]!.observationSample).not.toContain(secretPw);
        const row = db.query<{ last_observation_json: string }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json).not.toContain(secretPw);
      }
      expect(nestedOut.find((o) => o.rule.id === rNestedPath.id)!.observation.text).toContain('[REDACTED');

      // 1c. Invalid quoted string falls back cleanly to redactLocalText without throwing or leaking
      const rFallback = engine.create({
        name: 'invalid quoted fallback',
        eventType: 'r10.double.invalid',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const invalidQuoted = `"not valid json" password=${secretPw} "`;
      const fallbackOut = engine.evaluateDetailed('r10.double.invalid', invalidQuoted, 30_000);
      expect(fallbackOut).toHaveLength(1);
      expect(fallbackOut[0]!.observation.text).not.toContain(secretPw);
      expect(engine.listFirings(rFallback.id, 5)[0]!.observationSample).not.toContain(secretPw);

      // 2. Same-millisecond listFirings tie-breaker returns newest rowid first
      const rTie = engine.create({
        name: 'same-ms firings',
        eventType: 'r10.tie',
        operator: 'contains',
        targetValue: 'hit',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const first = engine.evaluateDetailed('r10.tie', 'hit-first', 50_000);
      const second = engine.evaluateDetailed('r10.tie', 'hit-second', 50_000);
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
      const byRule = engine.listFirings(rTie.id, 10);
      expect(byRule[0]!.id).toBe(second[0]!.firingId);
      expect(byRule[1]!.id).toBe(first[0]!.firingId);
      const allFirings = engine.listFirings(undefined, 10);
      expect(allFirings[0]!.id).toBe(second[0]!.firingId);
    } finally {
      db.close();
    }
  });

  test('regression: 5-level-deep webhook envelope with embedded JSON key/value secret redacts to [REDACTED]', () => {
    const db = new Database(':memory:');
    try {
      const engine = new TriggerEngine(db);
      const secretVal = ['s3cr3t', 'val', 'r11', '991'].join('-');
      const rule = engine.create({
        name: 'deep webhook payload',
        eventType: 'webhook.r11',
        operator: 'contains',
        targetValue: 'password',
        extractor: { kind: 'jsonpath', path: '$.event.data.object.metadata.payload' },
        actionPrompt: 'Inspect webhook',
        cooldownMs: 0,
      });

      const deepEnvelope = JSON.stringify({
        event: {
          data: {
            object: {
              metadata: {
                payload: JSON.stringify({ key: 'password', value: secretVal }),
              },
            },
          },
        },
      });

      const outcomes = engine.evaluateDetailed('webhook.r11', deepEnvelope, 60_000);
      expect(outcomes).toHaveLength(1);
      const obsText = outcomes[0]!.observation.text;
      expect(obsText).not.toContain(secretVal);
      expect(obsText).toContain('[REDACTED]');

      const firing = engine.listFirings(rule.id, 5)[0]!;
      expect(firing.observationSample).not.toContain(secretVal);
      expect(firing.observationSample).toContain('[REDACTED]');

      const row = db.query<{ last_observation_json: string }, [string]>(
        'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
      ).get(rule.id)!;
      expect(row.last_observation_json).not.toContain(secretVal);
      expect(row.last_observation_json).toContain('[REDACTED]');
    } finally {
      db.close();
    }
  });

  test('regression: oversized (>512 KB) JSON payloads fail closed without leaking sibling-key secrets and triggers.evaluate RPC enforces MAX_TRIGGER_PAYLOAD_CHARS', async () => {
    const db = new Database(':memory:');
    try {
      expect(MAX_TRIGGER_PAYLOAD_CHARS).toBe(512_000);
      const engine = new TriggerEngine(db);
      const secretVal = ['r12', 'sibling', 'secret', '88421'].join('_');

      // 1. Oversized (>512 KB) JSON payload with sibling-key secret cannot be parsed or leaked via any extractor
      const oversizedJson = JSON.stringify({
        key: 'api_key',
        value: secretVal,
        pad: 'x'.repeat(MAX_TRIGGER_PAYLOAD_CHARS + 4_096),
      });
      expect(oversizedJson.length).toBeGreaterThan(MAX_TRIGGER_PAYLOAD_CHARS);
      expect(extractValue(oversizedJson, { kind: 'jsonpath', path: '$.value' })).toBeNull();
      expect(extractValue(oversizedJson, { kind: 'jq', expr: '.value' })).toBeNull();

      const rRaw = engine.create({
        name: 'Oversized raw',
        eventType: 'r12.oversized',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rPath = engine.create({
        name: 'Oversized jsonpath',
        eventType: 'r12.oversized',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'jsonpath', path: '$.value' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const rRegex = engine.create({
        name: 'Oversized regex',
        eventType: 'r12.oversized',
        operator: 'contains',
        targetValue: '',
        extractor: { kind: 'regex', pattern: '.*' },
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });

      const outcomes = engine.evaluateDetailed('r12.oversized', oversizedJson, 10_000);
      expect(outcomes.length).toBeGreaterThanOrEqual(1);
      for (const ruleId of [rRaw.id, rPath.id, rRegex.id]) {
        const matched = outcomes.find((o) => o.rule.id === ruleId);
        if (matched) {
          expect(JSON.stringify(matched.observation)).not.toContain(secretVal);
        }
        const row = db.query<{ last_observation_json: string | null }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json ?? '').not.toContain(secretVal);
        const firings = engine.listFirings(ruleId, 5);
        for (const f of firings) {
          expect(f.observationSample).not.toContain(secretVal);
        }
      }
      const rawOut = outcomes.find((o) => o.rule.id === rRaw.id)!;
      expect(rawOut.observation.text).toBe('[OVERSIZED_JSON_REDACTED]');

      // 2. Oversized non-JSON text payload is safely bounded and redacted before storage
      const rText = engine.create({
        name: 'Oversized text',
        eventType: 'r12.text',
        operator: 'contains',
        targetValue: 'ALERT',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const oversizedText = `ALERT api_key=${secretVal} ${'y'.repeat(MAX_TRIGGER_PAYLOAD_CHARS + 2_048)}`;
      const textOut = engine.evaluateDetailed('r12.text', oversizedText, 20_000);
      expect(textOut).toHaveLength(1);
      expect(textOut[0]!.observation.text).not.toContain(secretVal);
      expect(textOut[0]!.observation.text).toContain('[REDACTED]');
      expect(engine.listFirings(rText.id, 5)[0]!.observationSample).not.toContain(secretVal);

      // 3. StreamLineProcessor never leaks sibling-key secrets from oversized or truncated JSON lines
      const proc = new StreamLineProcessor({
        id: 'sw_r12',
        eventType: 'r12.stream',
        maxLineChars: 256,
        dedupTtlMs: 0,
      });
      const oversizedStreamEvs = proc.push(`${oversizedJson}\n`, 30_000);
      expect(oversizedStreamEvs).toHaveLength(1);
      expect(oversizedStreamEvs[0]!.line).toBe('[OVERSIZED_JSON_REDACTED]');
      expect(oversizedStreamEvs[0]!.line).not.toContain(secretVal);

      const truncatedJsonLine = JSON.stringify({ key: 'api_key', value: secretVal, pad: 'z'.repeat(1_024) });
      const truncatedStreamEvs = proc.push(`${truncatedJsonLine}\n`, 31_000);
      expect(truncatedStreamEvs).toHaveLength(1);
      expect(truncatedStreamEvs[0]!.line).not.toContain(secretVal);
      expect(truncatedStreamEvs[0]!.line).toContain('[REDACTED]');

      // 4. triggers.evaluate RPC inputSchema rejects payloads exceeding MAX_TRIGGER_PAYLOAD_CHARS
      const schemas = new Map<string, { safeParse: (v: unknown) => { success: boolean } }>();
      const mod = createTriggersModule(db);
      mod.setup({
        registerRpc: (def) => {
          if (def.inputSchema) schemas.set(def.method, def.inputSchema);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const evalSchema = schemas.get('triggers.evaluate')!;
      expect(evalSchema.safeParse({
        eventType: 'r12.rpc',
        payloadText: 'a'.repeat(MAX_TRIGGER_PAYLOAD_CHARS),
      }).success).toBe(true);
      expect(evalSchema.safeParse({
        eventType: 'r12.rpc',
        payloadText: 'a'.repeat(MAX_TRIGGER_PAYLOAD_CHARS + 1),
      }).success).toBe(false);
      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regressions: stream watcher applies recursive fail-closed JSON redaction before slicing and unclosed quoted JSON fails closed', () => {
    const db = new Database(':memory:');
    try {
      const engine = new TriggerEngine(db);
      const secNested65k = ['r13', 'nested65k', 'secret', '111'].join('_');
      const secDeep5 = ['r13', 'deep5', 'secret', '222'].join('_');
      const secMulti3 = ['r13', 'multi3', 'secret', '333'].join('_');
      const secCarryQuoted = ['r13', 'carryquoted', 'secret', '444'].join('_');
      const secEvalQuoted = ['r13', 'evalquoted', 'secret', '555'].join('_');

      const assertNoLeak = (ruleId: string, secret: string, emittedLine?: string): void => {
        if (emittedLine !== undefined) {
          expect(emittedLine).not.toContain(secret);
        }
        const firings = engine.listFirings(ruleId, 10);
        expect(firings.length).toBeGreaterThanOrEqual(1);
        for (const f of firings) {
          expect(f.observationSample).not.toContain(secret);
        }
        const row = db.query<{ last_observation_json: string | null }, [string]>(
          'SELECT last_observation_json FROM mod_triggers WHERE id = ?',
        ).get(ruleId)!;
        expect(row.last_observation_json ?? '').not.toContain(secret);
      };

      // 1. Nested JSON string >65 KB inside a stream line (exceeds redactValue's 65_536 unwrap cap)
      const rNested65k = engine.create({
        name: 'R13 stream nested >65KB',
        eventType: 'r13.nested65k',
        operator: 'contains',
        targetValue: 'api_key',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      engine.createStreamWatcher({
        id: 'sw_r13_nested65k',
        eventType: 'r13.nested65k',
        maxLineChars: 256,
        dedupTtlMs: 0,
      });
      const nested65kLine = `${JSON.stringify({
        outer: JSON.stringify({ key: 'api_key', value: secNested65k, pad: 'p'.repeat(70_000) }),
      })}\n`;
      const nested65kRes = engine.pushStreamChunk('sw_r13_nested65k', nested65kLine, 10_000);
      expect(nested65kRes.events).toHaveLength(1);
      expect(nested65kRes.events[0]!.truncated).toBe(true);
      expect(nested65kRes.events[0]!.line).toContain('[REDACTED]');
      expect(nested65kRes.outcomes.map((o) => o.rule.id)).toContain(rNested65k.id);
      assertNoLeak(rNested65k.id, secNested65k, nested65kRes.events[0]!.line);

      // 2. 5-level deep envelope inside a stream line (exceeds redactValue's depth >= 4 unwrap cap)
      const rDeep5 = engine.create({
        name: 'R13 stream 5-level envelope',
        eventType: 'r13.deep5',
        operator: 'contains',
        targetValue: 'password',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      engine.createStreamWatcher({
        id: 'sw_r13_deep5',
        eventType: 'r13.deep5',
        maxLineChars: 256,
        dedupTtlMs: 0,
      });
      const deep5Line = `${JSON.stringify({
        event: {
          data: {
            object: {
              metadata: {
                payload: JSON.stringify({ key: 'password', value: secDeep5 }),
                pad: 'q'.repeat(512),
              },
            },
          },
        },
      })}\n`;
      const deep5Res = engine.pushStreamChunk('sw_r13_deep5', deep5Line, 20_000);
      expect(deep5Res.events).toHaveLength(1);
      expect(deep5Res.events[0]!.truncated).toBe(true);
      expect(deep5Res.events[0]!.line).toContain('[REDACTED]');
      expect(deep5Res.outcomes.map((o) => o.rule.id)).toContain(rDeep5.id);
      assertNoLeak(rDeep5.id, secDeep5, deep5Res.events[0]!.line);

      // 3. 3-layer multi-encoded JSON string inside a stream line
      const rMulti3 = engine.create({
        name: 'R13 stream 3-layer multi-encoded',
        eventType: 'r13.multi3',
        operator: 'contains',
        targetValue: 'api_key',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      engine.createStreamWatcher({
        id: 'sw_r13_multi3',
        eventType: 'r13.multi3',
        maxLineChars: 256,
        dedupTtlMs: 0,
      });
      const multi3Line = `${JSON.stringify(
        JSON.stringify(
          JSON.stringify({ key: 'api_key', value: secMulti3, pad: 'r'.repeat(512) }),
        ),
      )}\n`;
      const multi3Res = engine.pushStreamChunk('sw_r13_multi3', multi3Line, 30_000);
      expect(multi3Res.events).toHaveLength(1);
      expect(multi3Res.events[0]!.truncated).toBe(true);
      expect(multi3Res.events[0]!.line).toContain('[REDACTED]');
      expect(multi3Res.outcomes.map((o) => o.rule.id)).toContain(rMulti3.id);
      assertNoLeak(rMulti3.id, secMulti3, multi3Res.events[0]!.line);

      // 4. Unclosed oversized quoted JSON carry in pushStreamChunk fails closed to [OVERSIZED_JSON_REDACTED]
      const rCarryQuoted = engine.create({
        name: 'R13 stream unclosed quoted carry',
        eventType: 'r13.carry.quoted',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      engine.createStreamWatcher({
        id: 'sw_r13_carry_quoted',
        eventType: 'r13.carry.quoted',
        maxLineChars: 256,
        dedupTtlMs: 0,
      });
      // Unclosed quoted JSON string (no trailing quote, no newline), length > maxLineChars * 2 (512)
      const unclosedQuotedCarry = JSON.stringify(
        JSON.stringify({ key: 'api_key', value: secCarryQuoted, pad: 's'.repeat(600) }),
      ).slice(0, -5);
      expect(unclosedQuotedCarry.startsWith('"')).toBe(true);
      expect(unclosedQuotedCarry.endsWith('"')).toBe(false);
      expect(unclosedQuotedCarry.length).toBeGreaterThan(512);
      const carryRes = engine.pushStreamChunk('sw_r13_carry_quoted', unclosedQuotedCarry, 40_000);
      expect(carryRes.events).toHaveLength(1);
      expect(carryRes.events[0]!.truncated).toBe(true);
      expect(carryRes.events[0]!.line).toBe('[OVERSIZED_JSON_REDACTED]');
      expect(carryRes.outcomes.map((o) => o.rule.id)).toContain(rCarryQuoted.id);
      assertNoLeak(rCarryQuoted.id, secCarryQuoted, carryRes.events[0]!.line);

      // 5. Oversized (>512 KB) unclosed quoted JSON string in TriggerEngine.evaluateDetailed fails closed
      const rEvalQuoted = engine.create({
        name: 'R13 evaluate oversized unclosed quoted JSON',
        eventType: 'r13.eval.quoted',
        operator: 'contains',
        targetValue: '',
        actionPrompt: 'Inspect',
        cooldownMs: 0,
      });
      const oversizedUnclosedQuoted = JSON.stringify(
        JSON.stringify({ key: 'api_key', value: secEvalQuoted, pad: 't'.repeat(MAX_TRIGGER_PAYLOAD_CHARS + 2_048) }),
      ).slice(0, -5);
      expect(oversizedUnclosedQuoted.startsWith('"')).toBe(true);
      expect(oversizedUnclosedQuoted.endsWith('"')).toBe(false);
      expect(oversizedUnclosedQuoted.length).toBeGreaterThan(MAX_TRIGGER_PAYLOAD_CHARS);
      const evalQuotedOut = engine.evaluateDetailed('r13.eval.quoted', oversizedUnclosedQuoted, 50_000);
      expect(evalQuotedOut).toHaveLength(1);
      expect(evalQuotedOut[0]!.observation.text).toBe('[OVERSIZED_JSON_REDACTED]');
      assertNoLeak(rEvalQuoted.id, secEvalQuoted);
    } finally {
      db.close();
    }
  });

  test('regression: dispose() suppresses post-dispose onPromptTrigger, halts sequential grant loop, and blocks post-dispose DB writes', async () => {
    // 1. Sequential grant loop halts on dispose() and does not touch closed DB or execute second grant
    const db1 = new Database(':memory:');
    try {
      const calls: string[] = [];
      let enteredGrant1!: () => void;
      const grant1Started = new Promise<void>((r) => { enteredGrant1 = r; });
      let releaseGrant1!: () => void;
      const grant1Gate = new Promise<void>((r) => { releaseGrant1 = r; });

      class DeferredGrantEngine extends TriggerEngine {
        override async executeGrant(grantId: string) {
          calls.push(grantId);
          if (calls.length === 1) {
            enteredGrant1();
            await grant1Gate;
          }
          return { ok: true, refused: false, exitCode: 0, stdout: 'ok', stderr: '' };
        }
      }

      const engine = new DeferredGrantEngine(db1);
      const g1 = engine.registerGrant({ id: 'g_r15_1', description: 'First', command: 'echo', args: ['1'], confirmedBy: 'owner' });
      const g2 = engine.registerGrant({ id: 'g_r15_2', description: 'Second', command: 'echo', args: ['2'], confirmedBy: 'owner' });
      engine.create({
        name: 'Rule 1',
        eventType: 'r15.ev',
        contains: 'boom',
        actionPrompt: 'A',
        grantId: g1.id,
        grantDigest: g1.digest,
      });
      engine.create({
        name: 'Rule 2',
        eventType: 'r15.ev',
        contains: 'boom',
        actionPrompt: 'B',
        grantId: g2.id,
        grantDigest: g2.digest,
      });

      const evalPromise = engine.evaluateAndExecute('r15.ev', 'boom');
      await grant1Started;
      // Check firing rows while open: both start as 'pending'
      const beforeStatuses = db1.query<{ grant_id: string; status: string }, []>(
        'SELECT grant_id, status FROM mod_trigger_firings ORDER BY rowid ASC',
      ).all();
      expect(beforeStatuses.every((r) => r.status === 'pending')).toBe(true);

      engine.dispose();
      // dispose() immediately finalizes pending firings to 'grant_failed' so they never orphan
      const disposedStatuses = db1.query<{ grant_id: string; status: string; detail: string | null }, []>(
        'SELECT grant_id, status, detail FROM mod_trigger_firings ORDER BY rowid ASC',
      ).all();
      expect(disposedStatuses.every((r) => r.status === 'grant_failed')).toBe(true);
      expect(disposedStatuses.every((r) => r.detail === 'TriggerEngine disposed while action grant was pending')).toBe(true);

      releaseGrant1();
      const outcomes = await evalPromise;
      expect(calls).toEqual(['g_r15_2']);
      expect(outcomes).toEqual([]);
      // Post-dispose grant completion MUST NOT overwrite 'grant_failed' with 'grant_executed'
      const afterStatuses = db1.query<{ grant_id: string; status: string; detail: string | null }, []>(
        'SELECT grant_id, status, detail FROM mod_trigger_firings ORDER BY rowid ASC',
      ).all();
      expect(afterStatuses).toEqual(disposedStatuses);

      // Post-dispose evaluateAndExecute returns [] without running grants
      expect(await engine.evaluateAndExecute('r15.ev', 'boom')).toEqual([]);
      expect(calls).toEqual(['g_r15_2']);
    } finally {
      db1.close();
    }

    // 2. Closed DB during in-flight grant execution does not throw after dispose()
    const dbClosed = new Database(':memory:');
    try {
      let entered!: () => void;
      const started = new Promise<void>((r) => { entered = r; });
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      class ClosedDbGrantEngine extends TriggerEngine {
        override async executeGrant() {
          entered();
          await gate;
          return { ok: true, refused: false, exitCode: 0, stdout: '', stderr: '' };
        }
      }
      const engine = new ClosedDbGrantEngine(dbClosed);
      const g = engine.registerGrant({ id: 'g_r15_closed', description: 'Closed', command: 'echo', args: ['x'], confirmedBy: 'owner' });
      engine.create({
        name: 'Rule Closed',
        eventType: 'r15.closed',
        contains: 'go',
        actionPrompt: 'Run',
        grantId: g.id,
        grantDigest: g.digest,
      });
      const p = engine.evaluateAndExecute('r15.closed', 'go');
      await started;
      engine.dispose();
      dbClosed.close();
      release();
      expect(await p).toEqual([]);
    } finally {
      try { dbClosed.close(); } catch { /* already closed */ }
    }

    // 3. createTriggersModule: dispose() suppresses queued/subsequent onPromptTrigger callbacks
    const dbMod = new Database(':memory:');
    try {
      const promptHits: string[] = [];
      let enteredFirstPrompt!: () => void;
      const firstPromptStarted = new Promise<void>((r) => { enteredFirstPrompt = r; });
      let releaseFirstPrompt!: () => void;
      const firstPromptGate = new Promise<void>((r) => { releaseFirstPrompt = r; });

      const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>();
      let liveEngine: TriggerEngine | null = null;
      const mod = createTriggersModule(
        dbMod,
        (eng) => { liveEngine = eng; },
        {
          onPromptTrigger: async (outcome) => {
            promptHits.push(outcome.rule.name);
            if (promptHits.length === 1) {
              enteredFirstPrompt();
              await firstPromptGate;
            }
          },
        },
      );
      mod.setup({
        registerRpc: (def) => {
          rpcHandlers.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      await rpcHandlers.get('triggers.create')!({
        name: 'Prompt 1',
        eventType: 'r15.prompt',
        contains: 'alert',
        actionPrompt: 'Handle 1',
      });
      await rpcHandlers.get('triggers.create')!({
        name: 'Prompt 2',
        eventType: 'r15.prompt',
        contains: 'alert',
        actionPrompt: 'Handle 2',
      });

      const evalRpcPromise = rpcHandlers.get('triggers.evaluate')!({
        eventType: 'r15.prompt',
        payloadText: 'alert now',
      });
      await firstPromptStarted;
      mod.dispose?.();
      expect(liveEngine).toBeNull();
      releaseFirstPrompt();
      await evalRpcPromise;

      // Second prompt rule MUST NOT fire after dispose()!
      expect(promptHits).toHaveLength(1);

      // 4. In-flight executeGrants RPC disposed before completion never dispatches onPromptTrigger afterward
      promptHits.length = 0;
      mod.setup({
        registerRpc: (def) => {
          rpcHandlers.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      expect(liveEngine).not.toBeNull();
      let enteredGrantRpc!: () => void;
      const grantRpcStarted = new Promise<void>((r) => { enteredGrantRpc = r; });
      let releaseGrantRpc!: () => void;
      const grantRpcGate = new Promise<void>((r) => { releaseGrantRpc = r; });
      const activeEng = liveEngine!;
      activeEng.executeGrant = async () => {
        enteredGrantRpc();
        await grantRpcGate;
        return { ok: true, refused: false, exitCode: 0, stdout: 'ok', stderr: '' };
      };
      const gRpc = activeEng.registerGrant({
        id: 'g_r15_rpc',
        description: 'RPC grant',
        command: 'echo',
        args: ['ok'],
        confirmedBy: 'owner',
      });
      activeEng.create({
        name: 'Grant Rule RPC',
        eventType: 'r15.mixed',
        contains: 'go',
        actionPrompt: 'Grant',
        grantId: gRpc.id,
        grantDigest: gRpc.digest,
      });
      activeEng.create({
        name: 'Prompt Rule RPC',
        eventType: 'r15.mixed',
        contains: 'go',
        actionPrompt: 'Prompt',
      });

      const mixedPromise = rpcHandlers.get('triggers.evaluate')!({
        eventType: 'r15.mixed',
        payloadText: 'go',
        executeGrants: true,
      });
      await grantRpcStarted;
      mod.dispose?.();
      releaseGrantRpc();
      await mixedPromise;
      expect(promptHits).toEqual([]);
    } finally {
      dbMod.close();
    }
  });

  test('regression: post-dispose sync evaluate/createStreamWatcher guards and grant description/confirmedBy redaction', () => {
    const db = new Database(':memory:');
    try {
      const engine = new TriggerEngine(db);

      // 1. Grant description & confirmedBy are redacted while command/args/digest stay intact
      const fakeTok = ['ghp', '_', 'abcdef1234567890abcdef1234567890abcd'].join('');
      const grant = engine.registerGrant({
        id: 'grant_r16_redact',
        description: `Run hook with token ${fakeTok}`,
        command: 'echo',
        args: ['hello-world'],
        confirmedBy: `owner-${fakeTok}`,
      });
      expect(grant.description).not.toContain(fakeTok);
      expect(grant.confirmedBy).not.toContain(fakeTok);
      expect(grant.command).toBe('echo');
      expect(grant.args).toEqual(['hello-world']);
      expect(verifyActionGrant(grant, grant.digest).ok).toBe(true);

      const loaded = engine.getGrant('grant_r16_redact');
      expect(loaded).toBeDefined();
      expect(loaded!.description).not.toContain(fakeTok);
      expect(loaded!.confirmedBy).not.toContain(fakeTok);
      expect(verifyActionGrant(loaded, loaded!.digest).ok).toBe(true);

      // 2. Post-dispose sync evaluate() / evaluateDetailed() return [] and createStreamWatcher() throws
      engine.create({
        name: 'R16 Sync Guard Rule',
        eventType: 'r16.evt',
        contains: 'match',
        actionPrompt: 'Notify',
      });
      engine.dispose();
      expect(engine.evaluate('r16.evt', 'match payload')).toEqual([]);
      expect(engine.evaluateDetailed('r16.evt', 'match payload')).toEqual([]);
      expect(engine.listFirings()).toHaveLength(0);
      expect(() => engine.createStreamWatcher({ eventType: 'r16.stream' })).toThrow(/disposed/i);
    } finally {
      db.close();
    }
  });

  test('regression: upfront validateExtractorSpec rejects malformed jsonpath and jq extractors in TriggerEngine.create()', () => {
    const db = new Database(':memory:');
    try {
      const engine = new TriggerEngine(db);

      // Valid specs pass
      expect(() => validateExtractorSpec({ kind: 'raw' })).not.toThrow();
      expect(() => validateExtractorSpec({ kind: 'jsonpath', path: '$.items[*].status' })).not.toThrow();
      expect(() => validateExtractorSpec({ kind: 'jq', expr: '.items | select(.ok == false) | length' })).not.toThrow();
      expect(() => validateExtractorSpec({ kind: 'jq', expr: '.tags | join(", ")' })).not.toThrow();

      // Invalid jsonpath specs throw upfront in TriggerEngine.create()
      for (const badPath of ['', 'items.status', '$.items[0', 'not_a_path']) {
        expect(() => engine.create({
          name: 'Bad jsonpath',
          eventType: 'ev',
          extractor: { kind: 'jsonpath', path: badPath },
          actionPrompt: 'noop',
        })).toThrow();
      }

      // Invalid jq specs throw upfront in TriggerEngine.create()
      for (const badExpr of [
        '',
        '   ',
        '|',
        '.items | ',
        '.items | | length',
        '.items | unsupported_stage',
        '.items | select(bad_no_dot == 1)',
        '.items | select(.ok == )',
        '.items | select(.ok == true',
        '.items | join("unterminated)',
      ]) {
        expect(() => engine.create({
          name: 'Bad jq',
          eventType: 'ev',
          extractor: { kind: 'jq', expr: badExpr },
          actionPrompt: 'noop',
        })).toThrow();
      }

      // Zero rules persisted from rejected create() calls
      expect(engine.list()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test('regressions: post-dispose guards across TriggerEngine & its RPCs, startup pending firing recovery, and 1-hour window preservation during firing prune', async () => {
    // 1. Finding 5: Startup orphan recovery transitions leftover 'pending' firings to 'grant_failed'
    const dbOrphan = new Database(':memory:');
    try {
      const e1 = new TriggerEngine(dbOrphan);
      e1.dispose();
      // Insert simulated crash-orphaned 'pending' rows AFTER e1.dispose() (as on an ungraceful process crash)
      dbOrphan.query(`
        INSERT INTO mod_trigger_firings
        (id, trigger_id, event_type, observation_hash, observation_sample, grant_id, status, detail, fired_at)
        VALUES
          ('fire_orphan_null', 'trig_1', 'ev', 'h1', 'sample', 'g1', 'pending', NULL, 1000),
          ('fire_orphan_detail', 'trig_1', 'ev', 'h2', 'sample', 'g1', 'pending', 'existing detail', 1001),
          ('fire_done', 'trig_1', 'ev', 'h3', 'sample', 'g1', 'grant_executed', 'exit=0', 1002)
      `).run();

      const e2 = new TriggerEngine(dbOrphan);
      const firings = e2.listFirings('trig_1', 10);
      const byId = new Map(firings.map((f) => [f.id, f]));
      expect(byId.get('fire_orphan_null')?.status).toBe('grant_failed');
      expect(byId.get('fire_orphan_null')?.detail).toBe('Daemon restarted while action grant was pending');
      expect(byId.get('fire_orphan_detail')?.status).toBe('grant_failed');
      expect(byId.get('fire_orphan_detail')?.detail).toBe('existing detail');
      expect(byId.get('fire_done')?.status).toBe('grant_executed');
      e2.dispose();
    } finally {
      dbOrphan.close();
    }

    // 2. Finding 6: Global 2000-row prune preserves active 1-hour rate-limit window while pruning older rows
    const dbPrune = new Database(':memory:');
    try {
      const engine = new TriggerEngine(dbPrune);
      const baseNow = 1_700_000_000_000;
      const guarded = engine.create({
        name: 'Rate-limited trigger',
        eventType: 'guarded.ev',
        contains: 'go',
        actionPrompt: 'Notify',
        maxPerHour: 1,
      });
      const noisy = engine.create({
        name: 'Noisy trigger',
        eventType: 'noisy.ev',
        contains: 'spam',
        actionPrompt: 'Spam',
      });

      // Fire guarded trigger once at baseNow
      expect(engine.evaluateDetailed('guarded.ev', 'go', baseNow)).toHaveLength(1);

      // Seed 2005 rows for noisy trigger inside the same 1-hour window + 5 old rows (> 1 hour old)
      const insertFiring = dbPrune.query(`
        INSERT INTO mod_trigger_firings
        (id, trigger_id, event_type, observation_hash, observation_sample, grant_id, status, detail, fired_at)
        VALUES (?, ?, ?, 'h', 'spam', NULL, 'fired', NULL, ?)
      `);
      dbPrune.transaction(() => {
        for (let i = 0; i < 5; i += 1) {
          insertFiring.run(`fire_old_${i}`, noisy.id, 'noisy.ev', baseNow - 4_000_000 + i);
        }
        for (let i = 0; i < 2_005; i += 1) {
          insertFiring.run(`fire_noisy_${i}`, noisy.id, 'noisy.ev', baseNow + 1_000 + i);
        }
      })();

      // Trigger one more firing to execute recordFiring's prune SQL
      expect(engine.evaluateDetailed('noisy.ev', 'spam', baseNow + 5_000)).toHaveLength(1);

      // Old >1h rows were pruned, while guarded's in-window firing survived and maxPerHour still blocks re-firing
      const oldRemaining = dbPrune.query<{ c: number }, [number]>(
        'SELECT COUNT(*) AS c FROM mod_trigger_firings WHERE fired_at < ?',
      ).get(baseNow - 3_600_000)!.c;
      expect(oldRemaining).toBe(0);
      expect(engine.listFirings(guarded.id, 10)).toHaveLength(1);
      expect(engine.evaluateDetailed('guarded.ev', 'go', baseNow + 6_000)).toHaveLength(0);
      engine.dispose();
    } finally {
      dbPrune.close();
    }

    // 3. Finding 2: TriggerEngine post-dispose guards + all 12 createTriggersModule RPCs reject post-dispose
    const dbDisp = new Database(':memory:');
    try {
      let engRef: TriggerEngine | null = null;
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createTriggersModule(dbDisp, (e) => { engRef = e; });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const eng = engRef!;
      const grant = eng.registerGrant({
        id: 'grant_r18',
        description: 'Print ok',
        command: process.execPath,
        args: ['-e', 'console.log("ran")'],
        confirmedBy: 'owner',
      });
      const rule = eng.create({
        name: 'Rule before dispose',
        eventType: 'ev',
        contains: 'x',
        actionPrompt: 'Act',
      });
      const watcher = eng.createStreamWatcher({ eventType: 'ev' });

      mod.dispose?.();

      // Direct TriggerEngine post-dispose guards
      expect(() => eng.create({ name: 'Late', eventType: 'ev', actionPrompt: 'No' })).toThrow(/disposed/i);
      expect(() => eng.delete(rule.id)).toThrow(/disposed/i);
      expect(() => eng.registerGrant({
        id: 'grant_late',
        description: 'Late',
        command: process.execPath,
        args: ['-v'],
        confirmedBy: 'owner',
      })).toThrow(/disposed/i);
      expect(() => eng.revokeGrant(grant.id)).toThrow(/disposed/i);
      const grantRes = await eng.executeGrant(grant.id, grant.digest, undefined, grant.approvedAction);
      expect(grantRes.ok).toBe(false);
      expect(grantRes.refused).toBe(true);
      expect(grantRes.stderr).toContain('disposed');
      expect(eng.list()).toEqual([]);
      expect(eng.listGrants()).toEqual([]);
      expect(eng.listFirings()).toEqual([]);
      expect(eng.pushStreamChunk(watcher.id, 'x\n').events).toEqual([]);
      expect((await eng.pushStreamChunkAndExecute(watcher.id, 'x\n')).events).toEqual([]);
      expect(eng.flushStreamWatcher(watcher.id, true).events).toEqual([]);
      expect((await eng.flushStreamWatcherAndExecute(watcher.id, true)).events).toEqual([]);
      expect(eng.removeStreamWatcher(watcher.id)).toBe(false);

      // Every RPC rejects cleanly after dispose
      const rpcCalls: Array<[string, unknown]> = [
        ['triggers.create', { name: 'A', eventType: 'ev', actionPrompt: 'B' }],
        ['triggers.list', {}],
        ['triggers.evaluate', { eventType: 'ev', payloadText: 'x' }],
        ['triggers.setGrant', { id: rule.id, grantId: grant.id }],
        ['triggers.delete', { id: rule.id }],
        ['triggers.firings', {}],
        ['triggers.grants.register', { id: 'g2', description: 'd', command: 'echo', confirmedBy: 'owner' }],
        ['triggers.grants.list', {}],
        ['triggers.grants.revoke', { id: grant.id }],
        ['triggers.stream.create', { eventType: 'ev' }],
        ['triggers.stream.push', { id: watcher.id, chunk: 'x\n' }],
        ['triggers.stream.flush', { id: watcher.id }],
        ['triggers.stream.remove', { id: watcher.id }],
      ];
      expect(rpcCalls.map(([method]) => method).sort()).toEqual([...rpcs.keys()].sort());
      for (const [method, input] of rpcCalls) {
        await expect(rpcs.get(method)!(input)).rejects.toThrow(/disposed/i);
      }
    } finally {
      dbDisp.close();
    }
  });

  test('persistent mod_trigger_origin_sessions loop-breaker survives restart with TTL pruning and global maxConcurrentTriggerRuns storm cap', async () => {
    const db = new Database(':memory:');
    try {
      const baseNow = Date.now() - 10_000;
      const eng1 = new TriggerEngine(db, { originSessionTtlMs: 60_000, maxConcurrentTriggerRuns: 2 });
      expect(eng1.getMaxConcurrentTriggerRuns()).toBe(2);

      const rule = eng1.create({
        name: 'Build failure alert',
        eventType: 'build.failed',
        contains: 'error',
        actionPrompt: 'Investigate build error',
      });

      // 1. Mark trigger origin session & propagate to child session; verify persistence across restart
      eng1.markTriggerOriginSession('sess_trig_root', { triggerId: rule.id, now: baseNow });
      expect(eng1.propagateTriggerOriginSession('sess_trig_root', 'sess_trig_child', { now: baseNow + 1_000 })).toBe(true);
      expect(eng1.propagateTriggerOriginSession('sess_non_trigger', 'sess_other', { now: baseNow + 1_000 })).toBe(false);

      // Re-instantiate TriggerEngine against same SQLite DB (simulating daemon restart)
      const eng2 = new TriggerEngine(db, { originSessionTtlMs: 60_000, maxConcurrentTriggerRuns: 2 });
      expect(eng2.isTriggerOriginSession('sess_trig_root', baseNow + 5_000)).toBe(true);
      expect(eng2.isTriggerOriginSession('sess_trig_child', baseNow + 5_000)).toBe(true);
      expect(eng2.isTriggerOriginSession('sess_normal_user', baseNow + 5_000)).toBe(false);

      // Events originating from a trigger origin session (or its child) MUST NOT re-fire triggers!
      expect(eng2.evaluateDetailed('build.failed', 'fatal error', baseNow + 6_000, 'sess_trig_root')).toEqual([]);
      expect(eng2.evaluateDetailed('build.failed', 'fatal error', baseNow + 6_000, 'sess_trig_child')).toEqual([]);
      // Normal user session fires normally
      expect(eng2.evaluateDetailed('build.failed', 'fatal error', baseNow + 6_000, 'sess_normal_user')).toHaveLength(1);

      // TTL expiration + pruning
      expect(eng2.isTriggerOriginSession('sess_trig_root', baseNow + 61_000)).toBe(false);
      expect(eng2.pruneExpiredOriginSessions(baseNow + 61_000)).toBe(2);
      expect(eng2.listTriggerOriginSessions(baseNow + 61_000)).toEqual([]);

      // 2. Global maxConcurrentTriggerRuns storm cap bounds concurrent prompt trigger runs
      let activeEngine: TriggerEngine | null = null;
      const gates: Array<() => void> = [];
      const startedPrompts: string[] = [];
      const stormCapped: string[] = [];
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createTriggersModule(
        db,
        (e) => { activeEngine = e; },
        {
          maxConcurrentTriggerRuns: 2,
          onPromptTrigger: async (outcome) => {
            startedPrompts.push(outcome.firingId);
            await new Promise<void>((r) => { gates.push(r); });
          },
          onStormCapped: (outcome) => {
            stormCapped.push(outcome.firingId);
          },
        },
      );
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      // Launch 3 concurrent trigger evaluations while maxConcurrentTriggerRuns === 2
      const p1 = rpcs.get('triggers.evaluate')!({ eventType: 'build.failed', payloadText: 'error 1' });
      const p2 = rpcs.get('triggers.evaluate')!({ eventType: 'build.failed', payloadText: 'error 2' });
      const p3 = rpcs.get('triggers.evaluate')!({ eventType: 'build.failed', payloadText: 'error 3' });

      await Promise.resolve();
      await Promise.resolve();
      expect(activeEngine!.getActiveTriggerRunCount()).toBe(2);
      expect(startedPrompts).toHaveLength(2);
      expect(stormCapped).toHaveLength(1);

      // Also verify grant execution refuses when all slots are saturated
      const grant = activeEngine!.registerGrant({
        id: 'grant_storm_test',
        description: 'Echo test',
        command: 'echo',
        args: ['hi'],
        confirmedBy: 'owner',
      });
      activeEngine!.create({
        name: 'Grant storm rule',
        eventType: 'grant.storm',
        contains: 'go',
        actionPrompt: 'Run echo',
        grantId: grant.id,
        grantDigest: grant.digest,
      });
      const grantStorm = await activeEngine!.evaluateAndExecute('grant.storm', 'go');
      expect(grantStorm).toHaveLength(1);
      expect(grantStorm[0]!.grantResult?.ok).toBe(false);
      expect(grantStorm[0]!.grantResult?.refused).toBe(true);
      expect(grantStorm[0]!.grantResult?.error).toMatch(/storm cap/i);

      // Release slots -> count returns to 0
      while (gates.length > 0) gates.shift()!();
      await Promise.all([p1, p2, p3]);
      expect(activeEngine!.getActiveTriggerRunCount()).toBe(0);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('onPromptTrigger acquires exactly one slot (working at maxConcurrentTriggerRuns === 1) and supports transferSlotOwnership + idempotent releaseSlot', async () => {
    const db = new Database(':memory:');
    try {
      let activeEngine: TriggerEngine | null = null;
      const dispatched: Array<{ readonly firingId: string; readonly releaseSlot: () => void }> = [];
      const capped: string[] = [];
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createTriggersModule(
        db,
        (e) => { activeEngine = e; },
        {
          maxConcurrentTriggerRuns: 1,
          onPromptTrigger: (outcome, ctx) => {
            expect(ctx.slotAcquired).toBe(true);
            // Slot 1/1 is held by mod-triggers; no second acquisition needed
            expect(activeEngine!.getActiveTriggerRunCount()).toBe(1);
            ctx.transferSlotOwnership();
            dispatched.push({ firingId: outcome.firingId, releaseSlot: ctx.releaseSlot });
          },
          onStormCapped: (outcome) => {
            capped.push(outcome.firingId);
          },
        },
      );
      mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      await rpcs.get('triggers.create')!({
        name: 'Single slot trigger',
        eventType: 'deploy.alert',
        operator: 'contains',
        targetValue: 'FAIL',
        actionPrompt: 'Investigate failure',
        cooldownMs: 0,
      });

      // 1. First trigger acquires the single slot and transfers ownership to the detached turn
      await rpcs.get('triggers.evaluate')!({ eventType: 'deploy.alert', payloadText: 'FAIL #1' });
      expect(dispatched).toHaveLength(1);
      expect(capped).toHaveLength(0);
      expect(activeEngine!.getActiveTriggerRunCount()).toBe(1);

      // 2. While the detached turn still owns slot 1/1, a second trigger is storm-capped
      await rpcs.get('triggers.evaluate')!({ eventType: 'deploy.alert', payloadText: 'FAIL #2' });
      expect(dispatched).toHaveLength(1);
      expect(capped).toHaveLength(1);
      expect(activeEngine!.getActiveTriggerRunCount()).toBe(1);

      // 3. Releasing via releaseSlot() (including duplicate calls) returns active count to 0
      dispatched[0]!.releaseSlot();
      dispatched[0]!.releaseSlot();
      expect(activeEngine!.getActiveTriggerRunCount()).toBe(0);

      // 4. Subsequent trigger now fires cleanly
      await rpcs.get('triggers.evaluate')!({ eventType: 'deploy.alert', payloadText: 'FAIL #3' });
      expect(dispatched).toHaveLength(2);
      expect(activeEngine!.getActiveTriggerRunCount()).toBe(1);
      dispatched[1]!.releaseSlot();
      expect(activeEngine!.getActiveTriggerRunCount()).toBe(0);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
