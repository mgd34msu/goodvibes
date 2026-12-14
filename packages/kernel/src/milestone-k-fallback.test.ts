import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createJudgmentPolicyEvaluator,
  PolicyGate,
  type AutonomyResolutionOptions,
  type JevEvaluator,
} from '@goodvibes/policy';
import { EventSink, SessionEngine } from './index.ts';

type JudgmentPortLike = NonNullable<AutonomyResolutionOptions['port']>;

describe('Milestone K Kernel (A7-R17-4 + Graceful Model-Free Autonomy Fallback)', () => {
  test('A7-R17-4: SessionEngine.resolveApproval clamps admin riskClass approvals to once so admin actions are never remembered as allow rules', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-k-admin-clamp-'));
    try {
      const sink = new EventSink(':memory:');
      const policy = new PolicyGate();
      const engine = new SessionEngine(sink, policy);
      const proj = engine.upsertProject({ name: 'admin-clamp', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Admin Session' });
      engine.setPermissionMode('ask');

      let approvalPrompts = 0;
      const unsub = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          approvalPrompts += 1;
          engine.resolveApproval(env.event.approval.id, true, { scope: 'always' });
        }
      });

      const first = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't1',
        callId: 'c1',
        workspaceRoot: dir,
        toolName: 'system_admin_tool',
        riskClass: 'admin',
        summary: 'Change system admin setting',
      });
      expect(first.allowed).toBe(true);
      expect(first.scope).toBe('once');
      expect(policy.listRules()).toHaveLength(0);

      // Second identical admin call MUST prompt again (never auto-allowed)
      const second = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't2',
        callId: 'c2',
        workspaceRoot: dir,
        toolName: 'system_admin_tool',
        riskClass: 'admin',
        summary: 'Change system admin setting again',
      });
      unsub();
      expect(second.allowed).toBe(true);
      expect(second.scope).toBe('once');
      expect(approvalPrompts).toBe(2);
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Graceful model-free fallback in SessionEngine across medium & high (interactive HITL + unattended fail-closed) and zero model calls in off/low/max/yolo', async () => {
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

      // 1. Medium & High with unconfigured (undefined) model AND every broken port fall back cleanly to HITL prompt (interactive) and fail-closed (unattended)
      const configs: ReadonlyArray<{ readonly label: string; readonly port?: JudgmentPortLike | undefined; readonly throwingProvider?: boolean }> = [
        { label: 'unconfigured' },
        { label: 'throwing-provider', throwingProvider: true },
        ...brokenPorts.map((p) => ({ label: p.model, port: p })),
      ];

      for (const cfg of configs) {
        const policy = new PolicyGate(cfg.port ? { jev: createJudgmentPolicyEvaluator(cfg.port) } : {});
        const engine = new SessionEngine(sink, policy);
        if (cfg.throwingProvider) {
          engine.setJudgmentPortProvider(() => { throw new Error('secret store locked'); });
        } else {
          engine.setJudgmentPortProvider(() => cfg.port);
        }
        const proj = engine.upsertProject({ name: `proj-${cfg.label}`, path: dir });
        const sess = engine.createSession({ projectId: proj.id, title: `Sess ${cfg.label}` });

        for (const level of ['medium', 'high'] as const) {
          engine.setPermissionMode('jev-decides', level);

          // Interactive: prompts owner cleanly (never crashes, never fails open)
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
          expect(prompts, `${cfg.label}/${level} interactive prompt`).toBe(1);
          expect(interactiveRes.allowed, `${cfg.label}/${level} interactive denied`).toBe(false);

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

      // 2. Model-free levels (`off`, `low`, `max`, `yolo`) NEVER call JevEvaluator or judgmentPortProvider
      let jevCalls = 0;
      let providerCalls = 0;
      const spyJev: JevEvaluator = {
        async evaluate() {
          jevCalls += 1;
          return { verdict: 'allow', reason: 'spy' };
        },
      };
      const policy = new PolicyGate({ jev: spyJev });
      const engine = new SessionEngine(sink, policy);
      engine.setJudgmentPortProvider(() => {
        providerCalls += 1;
        return undefined;
      });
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
      expect(providerCalls).toBe(0);
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
