import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApprovalScope } from '@goodvibes/contracts';
import {
  createJudgmentPolicyEvaluator,
  PolicyGate,
  type JevEvaluator,
  type StakesTieredPorts,
} from '@goodvibes/policy';
import { EventSink, SessionEngine } from './index.ts';

type JudgmentPortLike = Exclude<Parameters<typeof createJudgmentPolicyEvaluator>[0], StakesTieredPorts>;

describe('Kernel without a decision model', () => {
  test('at Low and Medium an answer for once asks again, and a longer one is not asked again for the same thing, also after a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-k-kept-answers-'));
    const run = (command: string) => ({ toolName: 'bash', riskClass: 'exec' as const, command });
    const open = (url: string) => ({ toolName: 'fetch', riskClass: 'network' as const, rawInput: { url } });
    const cases = [
      { first: run('git push origin main'), covers: 'exactly this command', other: run('git push --force origin main') },
      { first: run('bun install'), covers: 'exactly this command', other: run('bun install left-pad') },
      { first: run('cat .env'), covers: 'exactly this command', other: run('cat .env.production') },
      { first: open('https://docs.example.com/a'), same: open('https://docs.example.com/b?page=2'), covers: 'docs.example.com', other: open('https://example.org/') },
      { first: { toolName: 'restart_service', riskClass: 'admin' as const }, covers: 'every use of restart_service', other: { toolName: 'stop_service', riskClass: 'admin' as const } },
    ];
    try {
      for (const mode of ['ask', 'jev-decides'] as const) {
        const jev: JevEvaluator = { evaluate: async () => ({ verdict: 'ask', reason: 'not sure' }) };
        const dbPath = join(dir, `${mode}.db`);
        let sink = new EventSink(dbPath);
        const newEngine = () => new SessionEngine(sink, new PolicyGate({
          jev,
          ruleStore: { load: () => sink.listPermissionRules(), save: (rule) => sink.savePermissionRule(rule), revoke: (id) => sink.revokePermissionRule(id) },
        }));
        let engine = newEngine();
        engine.setPermissionMode(mode);
        const project = engine.upsertProject({ name: 'kept', path: dir });
        const one = engine.createSession({ projectId: project.id, title: 'One' }).id;
        const two = engine.createSession({ projectId: project.id, title: 'Two' }).id;
        let calls = 0;
        /** What the card says the longer answers cover; undefined when nobody is asked. */
        const asked = async (sessionId: string, action: (typeof cases)[number]['first'], scope: ApprovalScope) => {
          let covers: string | undefined;
          const stop = sink.subscribe(({ event }) => {
            if (event.type !== 'approval.requested') return;
            covers = event.approval.covers;
            engine.resolveApproval(event.approval.id, true, { scope });
          });
          const result = await engine.gateToolAction({
            sessionId, turnId: 't', callId: `c${calls += 1}`, workspaceRoot: dir, summary: 'the action', ...action,
          });
          stop();
          expect(result.allowed).toBe(true);
          return covers;
        };
        for (const { first, same = first, covers, other } of cases) {
          expect(await asked(one, first, 'once')).toBe(covers);
          expect(await asked(one, first, 'session')).toBe(covers);
          expect(await asked(one, same, 'once')).toBeUndefined();
          expect(await asked(two, first, 'always')).toBe(covers);
          expect(await asked(two, same, 'once')).toBeUndefined();
          expect(await asked(two, other, 'once')).toBeDefined();
        }
        engine.dispose();
        sink.close();
        sink = new EventSink(dbPath);
        engine = newEngine();
        for (const { first, other } of cases) {
          expect(await asked(two, first, 'once')).toBeUndefined();
          expect(await asked(two, other, 'once')).toBeDefined();
        }
        for (const { id } of sink.listPermissionRules()) engine.policy.revokeRule(id);
        expect(await asked(two, cases[0]!.first, 'once')).toBe(cases[0]!.covers);
        engine.dispose();
        sink.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Medium and High run like Max with somebody present and fail closed with nobody, and off, low, max and yolo make no model calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-k-kernel-fallback-'));
    try {
      const sink = new EventSink(':memory:');
      const brokenPorts: readonly JudgmentPortLike[] = [
        { model: 'offline', async ask() { throw new Error('ECONNREFUSED 127.0.0.1:11434'); } },
        { model: 'rate-limit', async ask() { throw new Error('HTTP 429 Too Many Requests'); } },
        { model: 'http500', async ask() { throw new Error('HTTP 500 Internal Server Error'); } },
        { model: 'timeout', async ask() { throw new Error('Decision model timed out'); } },
        { model: 'circuit', async ask() { throw new Error('Circuit breaker open'); } },
        {
          model: 'malformed',
          async ask(req) {
            const answers: Record<string, unknown> = {};
            for (const k of Object.keys(req.questions)) {
              answers[k] = { type: 'yes_no', answer: 'no', yes: Number.NaN, no: Number.NaN };
            }
            return { model: 'malformed', answers, usage: { input_tokens: 1, output_tokens: 1 } } as never;
          },
        },
      ];

      // 1. Without a model, and with every broken one, Medium and High act like Max; with nobody present they fail closed
      const configs: ReadonlyArray<{ readonly label: string; readonly port?: JudgmentPortLike | undefined }> = [
        { label: 'unconfigured' },
        ...brokenPorts.map((p) => ({ label: p.model, port: p })),
      ];

      for (const cfg of configs) {
        const policy = new PolicyGate(cfg.port ? { jev: createJudgmentPolicyEvaluator(cfg.port) } : {});
        const engine = new SessionEngine(sink, policy);
        const proj = engine.upsertProject({ name: `proj-${cfg.label}`, path: dir });
        const sess = engine.createSession({ projectId: proj.id, title: `Sess ${cfg.label}` });

        for (const level of ['medium', 'high'] as const) {
          engine.setPermissionMode('jev-decides', level);

          let prompts = 0;
          const unsub = sink.subscribe((env) => {
            if (env.event.type === 'approval.requested') {
              prompts += 1;
              engine.resolveApproval(env.event.approval.id, false, { reason: 'owner denied' });
            }
          });
          const interactiveRes = await engine.gateToolAction({
            sessionId: sess.id,
            turnId: `t-int-${level}`,
            callId: `c-int-${level}`,
            workspaceRoot: dir,
            toolName: 'write',
            riskClass: 'write',
            summary: 'Update file',
            targetPaths: [join(dir, 'a.ts')],
          });
          unsub();
          expect(prompts, `${cfg.label}/${level} cards`).toBe(0);
          expect(interactiveRes.allowed, `${cfg.label}/${level} runs`).toBe(true);

          // Unattended (`autonomous: true`): fails closed cleanly WITHOUT hanging or emitting interactive stall
          const unattendedRes = await engine.gateToolAction({
            sessionId: sess.id,
            turnId: `t-auto-${level}`,
            callId: `c-auto-${level}`,
            workspaceRoot: dir,
            toolName: 'write',
            riskClass: 'write',
            summary: 'Unattended update file',
            targetPaths: [join(dir, 'a.ts')],
            autonomous: true,
          });
          expect(unattendedRes.allowed, `${cfg.label}/${level} unattended fail-closed`).toBe(false);
          expect(unattendedRes.reason, `${cfg.label}/${level} unattended reason`).toContain('Autonomous session deferred');
        }
      }

      // 2. Model-free levels (`off`, `low`, `max`, `yolo`) NEVER call JevEvaluator
      let jevCalls = 0;
      const spyJev: JevEvaluator = {
        async evaluate() {
          jevCalls += 1;
          return { verdict: 'allow', reason: 'spy' };
        },
      };
      const policy = new PolicyGate({ jev: spyJev });
      const engine = new SessionEngine(sink, policy);
      const proj = engine.upsertProject({ name: 'model-free-levels', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Model-free levels' });

      // off (plan)
      engine.setPermissionMode('plan', 'off');
      const offRes = await engine.gateToolAction({
        sessionId: sess.id, turnId: 't-off', callId: 'c-off', workspaceRoot: dir,
        toolName: 'write', riskClass: 'write', summary: 'Write in off', targetPaths: [join(dir, 'f.ts')],
      });
      expect(offRes.allowed).toBe(false);

      // low (ask)
      engine.setPermissionMode('ask', 'low');
      const unsubLow = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          engine.resolveApproval(env.event.approval.id, true, { scope: 'once' });
        }
      });
      const lowRes = await engine.gateToolAction({
        sessionId: sess.id, turnId: 't-low', callId: 'c-low', workspaceRoot: dir,
        toolName: 'write', riskClass: 'write', summary: 'Write in low', targetPaths: [join(dir, 'f.ts')],
      });
      unsubLow();
      expect(lowRes.allowed).toBe(true);

      // max (just-vibes)
      engine.setPermissionMode('just-vibes', 'max');
      const maxRes = await engine.gateToolAction({
        sessionId: sess.id, turnId: 't-max', callId: 'c-max', workspaceRoot: dir,
        toolName: 'write', riskClass: 'write', summary: 'Write in max', targetPaths: [join(dir, 'f.ts')],
      });
      expect(maxRes.allowed).toBe(true);

      // yolo (yolo)
      engine.setPermissionMode('yolo', 'yolo');
      const yoloRes = await engine.gateToolAction({
        sessionId: sess.id, turnId: 't-yolo', callId: 'c-yolo', workspaceRoot: dir,
        toolName: 'write', riskClass: 'write', summary: 'Write in yolo', targetPaths: [join(dir, 'f.ts')],
      });
      expect(yoloRes.allowed).toBe(true);

      expect(jevCalls).toBe(0);
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
